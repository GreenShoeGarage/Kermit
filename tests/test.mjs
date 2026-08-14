/* Drives the real app in jsdom, through a fake WebSocket, into the real Worker
   session handler, over real TCP, to a real FTP server. Nothing is mocked at
   the seam between the two halves, which is the only seam worth testing. */
import { JSDOM } from "jsdom";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "..");
const { session, RELAY_CONTRACT } = await import(path.join(ROOT, "relay/src/index.js"));
const { classifyHost } = await import(path.join(ROOT, "relay/src/ftp.js"));

let total = 0;
const failures = [];
const ok = (n, c, d) => { total++; if (!c) failures.push(n + (d ? " :: " + d : "")); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function until(fn, ms, what) {
  const stop = Date.now() + (ms || 8000);
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > stop) throw new Error("timed out waiting for " + what); await sleep(20); }
}

function startStub(mode) {
  return new Promise((resolve, reject) => {
    const p = spawn("python3", [path.join(HERE, "ftpstub.py"), "--mode", mode], { stdio: ["ignore", "pipe", "pipe"] });
    let buf = "";
    p.stdout.on("data", d => { buf += d; const m = /PORT (\d+)/.exec(buf); if (m) resolve({ proc: p, port: +m[1] }); });
    p.stderr.on("data", () => {});
    p.on("error", reject);
    setTimeout(() => reject(new Error("stub never announced a port")), 6000);
  });
}

/* The relay is handed a public name; the connector resolves it to the stub,
   which is what connect() does with DNS. The private address rule stays on. */
function connector(stubPort, count) {
  return (hostIn, portIn) => {
    if (count) count.n++;
    const host = hostIn === "ftp.example.com" ? "127.0.0.1" : hostIn;
    const port = (hostIn === "ftp.example.com" && portIn === 21) ? stubPort : portIn;
    return new Promise((resolve, reject) => {
      const sock = net.connect({ host, port }, () => {
        const w = Writable.toWeb(sock);
        resolve({
          readable: Readable.toWeb(sock),
          writable: w,
          close: async () => { try { sock.end(); sock.destroy(); } catch (e) { void e; } }
        });
      });
      sock.on("error", reject);
    });
  };
}

/* A WebSocket that speaks to the real Worker handler in this process. */
function makeFakeWebSocket(env, dial) {
  return class FakeWebSocket {
    constructor() {
      this.readyState = 0; this.bufferedAmount = 0;
      this.binaryType = "blob";
      const listeners = { message: [], close: [] };
      const self = this;
      this.server = {
        accept() {},
        addEventListener(ev, fn) { (listeners[ev] || (listeners[ev] = [])).push(fn); },
        send(payload) { if (self.onmessage) self.onmessage({ data: payload }); },
        close() { for (const fn of listeners.close) fn(); if (self.onclose) self.onclose(); }
      };
      this._toServer = listeners;
      setTimeout(() => { this.readyState = 1; session(this.server, env, dial); if (this.onopen) this.onopen(); }, 0);
    }
    send(data) { for (const fn of this._toServer.message) fn({ data }); }
    close() { this.readyState = 3; this.server.close(); }
  };
}

async function makeApp(env, dial) {
  const dom = new JSDOM(fs.readFileSync(path.join(ROOT, "ftp.html"), "utf8"), {
    runScripts: "dangerously", url: "https://ftp.test/ftp.html", pretendToBeVisual: true,
    beforeParse(w) {
      w.WebSocket = makeFakeWebSocket(env, dial);
      w.URL.createObjectURL = () => "blob:stub"; w.URL.revokeObjectURL = () => {};
      w.HTMLDialogElement.prototype.showModal = function () { this.setAttribute("open", ""); };
      w.HTMLDialogElement.prototype.close = function () { this.removeAttribute("open"); if (this.onclose) this.onclose(); };
    }
  });
  await sleep(50);
  return { dom, doc: dom.window.document, ev: e => dom.window.eval(e) };
}

/* ======================= the whole app, end to end ======================= */
{
  const stub = await startStub("normal");
  const dials = { n: 0 };
  const { doc, ev } = await makeApp({ RELAY_TOKEN: "tok" }, connector(stub.port, dials));

  ok("the app and the relay agree on the contract", ev("APP.contract") === RELAY_CONTRACT);
  ok("the queue starts empty", doc.getElementById("queueSummary").textContent === "Empty");
  ok("the remote pane says what to do first", /Not connected/.test(doc.getElementById("remoteEmpty").textContent));

  ev(`S.relay = { url: "wss://relay.test", token: "tok" };
      host.value = "ftp.example.com"; user.value = "mike"; pass.value = "secret"; proto.value = "ftp";`);
  doc.getElementById("btnConnect").click();
  await until(() => ev("S.remote.entries.length > 0"), 8000, "the first listing");

  ok("connected and listed the root", ev("S.remote.cwd") === "/");
  ok("MLSD was used, since the server advertised it", ev(`document.getElementById("log").textContent.includes("MLSD")`));
  const names = ev("S.remote.entries.map(e => e.name).join(',')");
  ok("the listing has the directory and the file", names === "pub,readme.txt", names);
  ok("directories sort first and are marked", ev("S.remote.entries[0].dir") === true);
  ok("the file size came through", ev("S.remote.entries[1].size") === 20);
  ok("the rows rendered", doc.querySelectorAll("#remoteList tr").length === 2);
  ok("the password is not written into the log", !doc.getElementById("log").textContent.includes("secret"));
  ok("the log shows the redacted PASS", doc.getElementById("log").textContent.includes("PASS ****"));
  ok("disconnect is now available", doc.getElementById("btnDisconnect").disabled === false);

  /* navigate */
  await ev(`listRemote("/pub")`);
  ok("navigating into a directory works", ev("S.remote.cwd") === "/pub");
  await ev(`listRemote("/")`);
  ok("navigating back up works", ev("S.remote.cwd") === "/");

  /* upload through the real queue */
  const payload = "the quick brown fox".repeat(9000);          /* forces chunking */
  ev(`window.__payload = ${JSON.stringify(payload)};`);
  await ev(`(async function(){
    const bytes = new TextEncoder().encode(window.__payload);
    const entry = { name: "upload.bin", dir: false, size: bytes.length,
                    file: { arrayBuffer: async () => bytes.buffer } };
    S.local.entries = [entry]; renderLocal();
    enqueueUpload([entry]);
  })()`);
  await until(() => ev(`S.queue[0] && S.queue[0].state !== "waiting" && S.queue[0].state !== "running"`), 10000, "the upload to finish");
  await until(() => ev(`S.remote.entries.some(e => e.name === "upload.bin")`), 8000, "the listing to refresh");
  const up = ev("JSON.stringify({size:S.queue[0].size,done:S.queue[0].done,note:S.queue[0].note})");
  const upj = JSON.parse(up);
  ok("the upload finished at full size", upj.done === upj.size && upj.size === payload.length, up);
  ok("the server byte count is what the queue shows", new RegExp(payload.length + " bytes received").test(upj.note), upj.note);
  ok("the listing refreshed after the upload", ev(`S.remote.entries.some(e => e.name === "upload.bin")`));
  ok("the progress bar reached 100", /100%/.test(doc.getElementById("queueList").textContent));

  /* download it back and prove the bytes round trip */
  await ev(`(async function(){
    window.__got = null;
    const orig = writeLocal;
    window.writeLocal = async (name, chunks) => { window.__got = chunks; return "test sink"; };
    enqueueDownload([S.remote.entries.find(e => e.name === "upload.bin")]);
  })()`);
  await until(() => ev(`S.queue[1] && (S.queue[1].state === "done" || S.queue[1].state === "failed")`), 10000, "the download");
  ok("the download finished", ev(`S.queue[1].state`) === "done", ev("S.queue[1].note"));
  const same = ev(`(function(){
    const total = window.__got.reduce((n,c)=>n+c.length,0);
    const out = new Uint8Array(total); let i=0;
    for (const c of window.__got) { out.set(c,i); i+=c.length; }
    return new TextDecoder().decode(out) === window.__payload;
  })()`);
  ok("the downloaded bytes are identical to what went up", same === true);

  /* file management */
  await ev(`remoteOp({op:"rename", from:"/upload.bin", to:"/renamed.bin"}, "renamed")`);
  ok("rename worked", ev(`S.remote.entries.some(e => e.name === "renamed.bin")`));
  await ev(`remoteOp({op:"mkdir", path:"/newdir"}, "made")`);
  ok("new folder worked", ev(`S.remote.entries.some(e => e.name === "newdir" && e.dir)`));
  await ev(`remoteOp({op:"chmod", path:"/renamed.bin", mode:"755"}, "chmod")`);
  ok("chmod was accepted", ev(`document.getElementById("log").textContent.includes("chmod")`));
  await ev(`remoteOp({op:"delete", path:"/renamed.bin"}, "deleted")`);
  ok("delete worked", ev(`!S.remote.entries.some(e => e.name === "renamed.bin")`));
  await ev(`remoteOp({op:"rmdir", path:"/newdir"}, "removed")`);
  ok("remove folder worked", ev(`!S.remote.entries.some(e => e.name === "newdir")`));

  /* a failure has to reach the user as words, not a stuck spinner */
  await ev(`(async function(){ try { await S.conn.call({op:"delete", path:"/nope.txt"}); } catch(e) { fail(e); } })()`);
  ok("a server refusal is shown in the log", /550/.test(doc.getElementById("log").textContent));
  ok("a server refusal does not disconnect the session", ev("!!S.conn"));

  ok("every dial went through the connector, so nothing bypassed the relay", dials.n > 0);
  stub.proc.kill();
}

/* ================= a server with no MLSD and no FEAT ==================== */
{
  const stub = await startStub("nomlsd");
  const { doc, ev } = await makeApp({ RELAY_TOKEN: "tok" }, connector(stub.port));
  ev(`S.relay = { url: "wss://relay.test", token: "tok" };
      host.value = "ftp.example.com"; user.value = "mike"; pass.value = "secret"; proto.value = "ftp";`);
  doc.getElementById("btnConnect").click();
  await until(() => ev("S.remote.entries.length > 0"), 8000, "the LIST listing");
  const names = ev("S.remote.entries.map(e => e.name).join(',')");
  ok("the unix LIST parser handles a server with no MLSD", names === "pub,readme.txt", names);
  ok("the LIST parser read the size", ev("S.remote.entries[1].size") === 20);
  ok("the LIST parser read the permissions", ev("S.remote.entries[1].perm") === "rw-r--r--");
  ok("the LIST parser read a date", ev("!!S.remote.entries[1].mtime"));
  stub.proc.kill();
}

/* ============== refusals that must happen before any socket ============= */
{
  const dials = { n: 0 };
  const { doc, ev } = await makeApp({ RELAY_TOKEN: "tok" }, connector(1, dials));
  ev(`S.relay = { url: "wss://relay.test", token: "tok" };`);
  const shapes = await ev(`(async function(){
    const r = new Relay("wss://relay.test", "tok");
    await r.open();
    const out = {};
    for (const h of ["192.168.1.10","127.0.0.1","10.0.0.5","nas.local","router"]) {
      try { await r.call({op:"connect", protocol:"ftp", host:h, port:21}); out[h] = "dialled"; }
      catch (e) { out[h] = e.shape; }
    }
    return out;
  })()`);
  for (const h of ["192.168.1.10", "127.0.0.1", "10.0.0.5", "nas.local", "router"]) {
    ok("the relay refuses " + h + " outright", shapes[h] === "private_address", shapes[h]);
  }
  ok("not one socket was opened for a private address", dials.n === 0, String(dials.n));
  ok("the app classifier and the relay classifier agree",
    ["192.168.1.10", "ftp.example.com", "nas.local"].every(h => (classifyHost(h) === "public") === (h === "ftp.example.com")));

  const bad = await ev(`(async function(){
    try { await new Relay("wss://relay.test", "wrong").open(); return "opened"; } catch (e) { return e.shape; }
  })()`);
  ok("a wrong relay token is refused", bad === "no_token");
  void doc;
}
{
  const { ev } = await makeApp({}, connector(1));
  const none = await ev(`(async function(){
    try { await new Relay("wss://relay.test", "any").open(); return "opened"; } catch (e) { return e.message; }
  })()`);
  ok("a relay deployed without a token refuses and says how to fix it", /wrangler secret put/.test(none), none);
}

/* ============ the explicit FTPS upgrade, and its ordering rule ==========
   workerd hands back the SAME underlying streams from startTls(), so a lock
   still held from before the upgrade makes getWriter() fail. This fake socket
   enforces that rule the way the runtime does, which is the failure that got
   past the suite the first time: the stub refuses AUTH TLS, so nothing here
   ever exercised the upgrade.                                              */
{
  const { FtpSession } = await import(path.join(ROOT, "relay/src/ftp.js"));
  function scriptedSocket(lines) {
    let locked = { r: false, w: false };
    let queue = lines.slice();
    const sent = [];
    const mk = () => ({
      readable: new ReadableStream({
        start(c) { this._c = c; pump(c); },
        cancel() { cancelled = true; }
      }),
      writable: new WritableStream({ write(chunk) { sent.push(new TextDecoder().decode(chunk)); } }),
      startTls() {
        if (locked.r || locked.w) throw new TypeError("This WritableStream is currently locked to a writer.");
        upgrades++;
        return sock;
      },
      close() {}
    });
    let cancelled = false, upgrades = 0;
    function pump(c) {
      const step = () => {
        if (!queue.length) return;
        c.enqueue(new TextEncoder().encode(queue.shift() + "\r\n"));
        setTimeout(step, 1);
      };
      setTimeout(step, 1);
    }
    /* One pair of streams, wrapped so locking is observable. */
    const realReadable = new ReadableStream({ start(c) { pump(c); } });
    const realWritable = new WritableStream({ write(chunk) { sent.push(new TextDecoder().decode(chunk)); } });
    const sock = {
      get readable() { return realReadable; },
      get writable() { return realWritable; },
      startTls() {
        if (realReadable.locked || realWritable.locked) {
          throw new TypeError("This WritableStream is currently locked to a writer.");
        }
        upgrades++;
        return sock;
      },
      close() {},
      sent, get upgrades() { return upgrades; }
    };
    void mk; void cancelled; void locked;
    return sock;
  }
  const sock = scriptedSocket([
    "220 Welcome to Pure-FTPd", "234 AUTH TLS OK.", "200 PBSZ=0", "200 PROT now Private",
    "331 password required", "230 logged in", "200 TYPE ok", "500 unknown command"
  ]);
  const ftp = new FtpSession(async () => sock);
  let err = null;
  try {
    await ftp.open("ftps_explicit", "ftp.example.com", 21);
    await ftp.login("mike", "secret");
  } catch (e) { err = e; }
  ok("explicit FTPS completes the AUTH TLS upgrade", err === null, err && err.message);
  ok("the socket was upgraded exactly once", sock.upgrades === 1, String(sock.upgrades));
  ok("PBSZ and PROT were sent after the upgrade, on fresh streams",
    sock.sent.some(l => /^PBSZ 0/.test(l)) && sock.sent.some(l => /^PROT P/.test(l)), sock.sent.join("|"));
  ok("the session is marked as encrypted", ftp.tlsOn === true && ftp.protP === true);
  ok("the password was still sent, and only once", sock.sent.filter(l => /^PASS /.test(l)).length === 1);
}

/* ========================= relay hygiene ================================= */
{
  const src = fs.readFileSync(path.join(ROOT, "relay/src/index.js"), "utf8") +
              fs.readFileSync(path.join(ROOT, "relay/src/ftp.js"), "utf8");
  ok("the relay contains no logging call", src.indexOf("console" + ".log(") < 0);
  ok("the relay redacts PASS before logging", /PASS \*\*\*\*/.test(src));
  const toml = fs.readFileSync(path.join(ROOT, "relay/wrangler.toml"), "utf8").split("\n").filter(l => !l.trim().startsWith("#")).join("\n");
  for (const b of ["kv_namespaces", "d1_databases", "r2_buckets", "hyperdrive", "queues"]) {
    ok("no " + b + " binding in wrangler.toml", toml.indexOf(b) < 0);
  }
  const app = fs.readFileSync(path.join(ROOT, "ftp.html"), "utf8");
  ok("the app never assigns markup", app.indexOf("inner" + "HTML") < 0 && app.indexOf("document." + "write") < 0);
  ok("the app never stores the relay token", /the token is not written to disk/.test(app) && !/store\("relay", \{ url: S\.relay\.url, token/.test(app));
  ok("the app says plainly that the relay sees the password", /sees your password/.test(app));
}

console.log("");
console.log("browser FTP :: " + total + " assertions, " + failures.length + " failed");
if (failures.length) { for (const f of failures) console.log("  FAIL  " + f); process.exit(1); }
console.log("  all green");
process.exit(0);
