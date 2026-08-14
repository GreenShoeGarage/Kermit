/* ============================================================================
   Browser FTP client :: relay FTP and FTPS logic.

   Kept apart from the Worker entry point so it can be driven by a test against
   a real FTP server. No credential is ever written to a log line: PASS is
   redacted before the line reaches the log callback.
   ========================================================================= */

export function classifyHost(hostRaw) {
  const host = String(hostRaw || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return "empty";
  if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host.endsWith(".localhost")) return "loopback";
  if (/\.local$/.test(host)) return "mdns";
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (m) {
    const p = [1, 2, 3, 4].map(i => parseInt(m[i], 10));
    if (p.some(v => v > 255)) return "invalid";
    if (p[0] === 127) return "loopback";
    if (p[0] === 10) return "private";
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return "private";
    if (p[0] === 192 && p[1] === 168) return "private";
    if (p[0] === 169 && p[1] === 254) return "linklocal";
    return "public";
  }
  if (/^f[cd][0-9a-f]{2}:/.test(host)) return "private";
  if (/^fe80:/.test(host)) return "linklocal";
  if (host.indexOf(".") < 0) return "bare";
  return "public";
}
export const UNREACHABLE = ["loopback", "private", "linklocal", "mdns", "bare", "empty", "invalid"];
export const REASON = {
  loopback: "a loopback address", private: "a private network range", linklocal: "a link local address",
  mdns: "a multicast DNS name", bare: "a bare name with no dot", empty: "empty", invalid: "not a valid address"
};

export class FtpError extends Error {
  constructor(shape, message, detail) { super(message); this.shape = shape; this.detail = detail || ""; }
}

const enc = new TextEncoder();
const dec = new TextDecoder("latin1");

function withTimeout(promise, ms, what) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new FtpError("transport", what + " after " + ms + " ms")), ms);
    promise.then(v => { clearTimeout(t); resolve(v); }, e => { clearTimeout(t); reject(e); });
  });
}

class Line {
  constructor(readable) { this.reader = readable.getReader(); this.buf = ""; this.done = false; }
  async line(ms) {
    for (;;) {
      const i = this.buf.indexOf("\n");
      if (i >= 0) { const l = this.buf.slice(0, i).replace(/\r$/, ""); this.buf = this.buf.slice(i + 1); return l; }
      if (this.done) { if (this.buf.length) { const l = this.buf; this.buf = ""; return l; } return null; }
      const r = await withTimeout(this.reader.read(), ms, "the control connection went quiet");
      if (r.done) { this.done = true; continue; }
      this.buf += dec.decode(r.value, { stream: true });
    }
  }
  async release() { try { await this.reader.cancel(); } catch (e) { void e; } try { this.reader.releaseLock(); } catch (e) { void e; } }
  /* Give the lock back WITHOUT cancelling. Cancelling a socket's readable
     tears the socket down, which is fatal if you are about to upgrade it. */
  detach() { try { this.reader.releaseLock(); } catch (e) { void e; } }
}

export class FtpSession {
  constructor(connectFn, opts) {
    this.connect = connectFn;
    this.opts = Object.assign({ timeout: 20000, onLog: null }, opts || {});
    this.socket = null; this.line = null; this.writer = null;
    this.host = ""; this.port = 21; this.tlsOn = false; this.protP = false;
    this.features = [];
  }
  log(dir, text) { if (this.opts.onLog) this.opts.onLog({ dir, text }); }

  async open(protocol, host, port) {
    const klass = classifyHost(host);
    if (UNREACHABLE.indexOf(klass) >= 0) {
      throw new FtpError("private_address",
        host + " is " + REASON[klass] + ", and a Cloudflare Worker cannot open a socket to it.",
        "Nothing was dialled. Run a local FTP client from inside that network instead.");
    }
    this.host = host; this.port = port;
    const implicit = protocol === "ftps_implicit";
    try {
      this.socket = await this.connect(host, port, {
        secureTransport: implicit ? "on" : (protocol === "ftps_explicit" ? "starttls" : "off"),
        allowHalfOpen: false
      });
    } catch (e) {
      const msg = String((e && e.message) || e);
      if (/proxy|loop|cloudflare/i.test(msg)) throw new FtpError("cf_loop", host + " looks like it is proxied by Cloudflare, and a Worker cannot connect back through Cloudflare.", msg);
      throw new FtpError("transport", "Could not reach " + host + ":" + port + ".", msg);
    }
    this.tlsOn = implicit;
    this._bind(this.socket);
    const greet = await this.reply();
    if (greet.code >= 400) throw new FtpError("transport", "The server refused the session.", greet.text);
    if (protocol === "ftps_explicit") await this.startTls();
    return greet;
  }
  _bind(sock) {
    this.line = new Line(sock.readable);
    this.writer = sock.writable.getWriter();
  }
  async startTls() {
    const r = await this.cmd("AUTH TLS");
    if (r.code >= 400) throw new FtpError("no_tls", "The server refused AUTH TLS, so it does not offer explicit FTPS.", r.text);
    if (typeof this.socket.startTls !== "function") throw new FtpError("transport", "This runtime cannot upgrade the socket to TLS.");
    /* startTls() may be called once, and the reader and writer on the original
       socket MUST be released before it is called, not after: the upgraded
       socket hands back the same underlying streams, and a lock still held
       from before the upgrade makes getWriter() fail with "This WritableStream
       is currently locked to a writer". Release, upgrade, then take fresh
       readers and writers from the socket startTls() returns.             */
    if (this.line) { this.line.detach(); this.line = null; }
    if (this.writer) { try { this.writer.releaseLock(); } catch (e) { void e; } this.writer = null; }
    const upgraded = this.socket.startTls();
    this.socket = upgraded;
    this._bind(this.socket);
    this.tlsOn = true;
    await this.cmd("PBSZ 0");
    const prot = await this.cmd("PROT P");
    this.protP = prot.code < 400;
    return prot;
  }
  async reply() {
    const first = await this.line.line(this.opts.timeout);
    if (first === null) throw new FtpError("transport", "The control connection closed while waiting for a reply.");
    this.log("in", first);
    const m = /^(\d{3})([ -])(.*)$/.exec(first);
    if (!m) return { code: 0, text: first, lines: [first] };
    const lines = [first];
    if (m[2] === "-") {
      for (;;) {
        const l = await this.line.line(this.opts.timeout);
        if (l === null) break;
        this.log("in", l);
        lines.push(l);
        if (new RegExp("^" + m[1] + " ").test(l)) break;
      }
    }
    return { code: parseInt(m[1], 10), text: lines.join("\n"), lines };
  }
  async cmd(command) {
    this.log("out", /^PASS /i.test(command) ? "PASS ****" : command);
    await this.writer.write(enc.encode(command + "\r\n"));
    return this.reply();
  }
  async login(user, password) {
    const u = await this.cmd("USER " + (user || "anonymous"));
    if (u.code !== 230) {
      if (u.code >= 400) throw new FtpError("auth", "The server rejected that account name.", u.text);
      const p = await this.cmd("PASS " + (password || ""));
      if (p.code >= 400) throw new FtpError("auth", "Wrong user name or password.", p.text);
    }
    await this.cmd("TYPE I");
    const f = await this.cmd("FEAT");
    this.features = f.lines.slice(1, -1).map(l => l.trim().toUpperCase());
    return { features: this.features };
  }
  has(feature) { return this.features.some(f => f.split(" ")[0] === feature); }

  async pasv() {
    let host = this.host, port = null;
    const e = await this.cmd("EPSV");
    if (e.code === 229) { const m = /\((.)\1\1(\d+)\1\)/.exec(e.text); if (m) port = parseInt(m[2], 10); }
    if (port === null) {
      const r = await this.cmd("PASV");
      if (r.code >= 400) throw new FtpError("transport", "The server refused passive mode.", r.text);
      const m = /(\d+),(\d+),(\d+),(\d+),(\d+),(\d+)/.exec(r.text);
      if (!m) throw new FtpError("transport", "Could not read the passive reply.", r.text);
      host = m[1] + "." + m[2] + "." + m[3] + "." + m[4];
      port = parseInt(m[5], 10) * 256 + parseInt(m[6], 10);
      /* A server behind NAT often advertises its own private address here. */
      if (UNREACHABLE.indexOf(classifyHost(host)) >= 0) host = this.host;
    }
    try {
      return await this.connect(host, port, { secureTransport: (this.tlsOn && this.protP) ? "on" : "off", allowHalfOpen: false });
    } catch (err) {
      const msg = String((err && err.message) || err);
      if (/reuse|session|SSL_R_|handshake/i.test(msg)) throw new FtpError("tls_reuse", TLS_REUSE, msg);
      throw new FtpError("transport", "The data connection would not open.", msg);
    }
  }
  _dataReplyError(r) {
    if (this.tlsOn && (r.code === 425 || r.code === 522 || /reuse|resum/i.test(r.text))) {
      return new FtpError("tls_reuse", TLS_REUSE, r.text);
    }
    return new FtpError("transport", r.lines[r.lines.length - 1], r.text);
  }

  async listing(path) {
    const useMlsd = this.has("MLSD");
    const data = await this.pasv();
    const r = await this.cmd((useMlsd ? "MLSD " : "LIST -a ") + (path || ""));
    if (r.code >= 400) {
      if (useMlsd) { try { await data.close(); } catch (e) { void e; } return this._listFallback(path); }
      throw this._dataReplyError(r);
    }
    const text = dec.decode(await readAll(data.readable, this.opts.timeout));
    try { await data.close(); } catch (e) { void e; }
    const done = await this.reply();
    if (done.code >= 400) throw this._dataReplyError(done);
    return { format: useMlsd ? "mlsd" : "list", text };
  }
  async _listFallback(path) {
    const data = await this.pasv();
    const r = await this.cmd("LIST -a " + (path || ""));
    if (r.code >= 400) throw this._dataReplyError(r);
    const text = dec.decode(await readAll(data.readable, this.opts.timeout));
    try { await data.close(); } catch (e) { void e; }
    await this.reply();
    return { format: "list", text };
  }
  async retr(path, onChunk, restart) {
    const data = await this.pasv();
    if (restart) await this.cmd("REST " + restart);
    const r = await this.cmd("RETR " + path);
    if (r.code >= 400) { try { await data.close(); } catch (e) { void e; } throw this._dataReplyError(r); }
    const reader = data.readable.getReader();
    let total = 0;
    for (;;) {
      const c = await withTimeout(reader.read(), this.opts.timeout, "The download stalled");
      if (c.done) break;
      total += c.value.length;
      await onChunk(c.value);
    }
    try { reader.releaseLock(); await data.close(); } catch (e) { void e; }
    const done = await this.reply();
    if (done.code >= 400) throw this._dataReplyError(done);
    return { bytes: total, reply: done.lines[done.lines.length - 1] };
  }
  /* Upload is opened, fed, and closed across separate frames, so the caller
     drives it: openStore, then write repeatedly, then closeStore.          */
  async openStore(path) {
    const data = await this.pasv();
    const r = await this.cmd("STOR " + path);
    if (r.code >= 400) { try { await data.close(); } catch (e) { void e; } throw this._dataReplyError(r); }
    return { data, writer: data.writable.getWriter() };
  }
  async closeStore(store) {
    await store.writer.close();
    const done = await this.reply();
    if (done.code >= 400) throw this._dataReplyError(done);
    return { reply: done.lines[done.lines.length - 1] };
  }
  async simple(command, okCodes) {
    const r = await this.cmd(command);
    const fine = okCodes ? okCodes.indexOf(r.code) >= 0 : r.code < 400;
    if (!fine) throw new FtpError("command", r.lines[r.lines.length - 1], r.text);
    return r;
  }
  async pwd() {
    const r = await this.cmd("PWD");
    const m = /"((?:[^"]|"")*)"/.exec(r.text);
    return m ? m[1].replace(/""/g, '"') : "/";
  }
  async cwd(path) { await this.simple("CWD " + path); return this.pwd(); }
  async size(path) { const r = await this.cmd("SIZE " + path); return r.code === 213 ? parseInt(r.text.slice(4), 10) : null; }
  async rename(from, to) { await this.simple("RNFR " + from, [350]); return this.simple("RNTO " + to); }
  async quit() {
    try { await this.cmd("QUIT"); } catch (e) { void e; }
    try { if (this.line) await this.line.release(); } catch (e) { void e; }
    try { if (this.writer) this.writer.releaseLock(); } catch (e) { void e; }
    try { if (this.socket && this.socket.close) await this.socket.close(); } catch (e) { void e; }
  }
}

const TLS_REUSE = "The server wants the data connection to resume the control connection's TLS session, which a Worker cannot do. On vsftpd, set require_ssl_reuse=NO.";

async function readAll(readable, ms) {
  const reader = readable.getReader();
  const parts = []; let total = 0;
  for (;;) {
    let r;
    try { r = await withTimeout(reader.read(), ms, "The data connection went quiet"); } catch (e) { break; }
    if (r.done) break;
    parts.push(r.value); total += r.value.length;
  }
  try { reader.releaseLock(); } catch (e) { void e; }
  const out = new Uint8Array(total); let i = 0;
  for (const p of parts) { out.set(p, i); i += p.length; }
  return out;
}
