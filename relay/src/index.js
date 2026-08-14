/* ============================================================================
   Browser FTP client :: Cloudflare Worker relay.

   A browser cannot open a TCP socket, so this carries FTP and FTPS on its
   behalf. It is a dumb pipe: it holds nothing, logs no credential, requires a
   token you set, and reports its own version so a stale relay is refused.

   DEPLOY YOUR OWN. This relay authenticates as you, so it sees your password.
   A published relay URL is a published open FTP proxy.
   ========================================================================= */
import { FtpSession, FtpError, classifyHost, UNREACHABLE, REASON } from "./ftp.js";

export const RELAY_VERSION = "2.0.0";
export const RELAY_CONTRACT = 2;
const PROTOCOLS = ["ftp", "ftps_explicit", "ftps_implicit"];

function cors(origin) {
  /* A page opened from a file has the origin "null", which a wildcard does
     not match, so it is named explicitly.                                  */
  return {
    "Access-Control-Allow-Origin": (!origin || origin === "null") ? "null" : origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type, upgrade, connection",
    "Vary": "Origin"
  };
}
async function connectTcp(host, port, opts) {
  /* Sockets are created inside a handler, never at module scope. */
  const { connect } = await import("cloudflare:sockets");
  return connect({ hostname: host, port }, opts);
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin");
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(origin) });
    if (url.pathname === "/version") {
      return new Response(JSON.stringify({ version: RELAY_VERSION, contract: RELAY_CONTRACT, protocols: PROTOCOLS }),
        { headers: Object.assign({ "content-type": "application/json" }, cors(origin)) });
    }
    if (request.headers.get("Upgrade") !== "websocket") {
      return new Response("FTP relay " + RELAY_VERSION + ". This endpoint speaks WebSocket.\n" +
        "If you did not deploy this yourself, do not use it: a relay sees the password it logs in with.\n",
        { status: 426, headers: Object.assign({ "content-type": "text/plain" }, cors(origin)) });
    }
    const pair = new WebSocketPair();
    pair[1].accept();
    session(pair[1], env).catch(e => {
      try { pair[1].send(JSON.stringify({ op: "error", shape: "transport", message: String((e && e.message) || e) })); } catch (x) { void x; }
    });
    return new Response(null, { status: 101, webSocket: pair[0], headers: cors(origin) });
  }
};

export async function session(ws, env, connectFn) {
  const dial = connectFn || connectTcp;
  let authed = false, ftp = null, upload = null;
  const send = o => ws.send(JSON.stringify(o));

  async function handle(msg) {
    if (msg.op === "hello") {
      const want = env && env.RELAY_TOKEN;
      if (!want) return send({ op: "error", shape: "no_token", message: "This relay was deployed without a token. Run: wrangler secret put RELAY_TOKEN" });
      if (msg.token !== want) return send({ op: "error", shape: "no_token", message: "That relay token is wrong." });
      authed = true;
      return send({ op: "hello", version: RELAY_VERSION, contract: RELAY_CONTRACT, protocols: PROTOCOLS });
    }
    if (!authed) return send({ op: "error", shape: "no_token", message: "Send a token first." });

    switch (msg.op) {
      case "connect": {
        if (PROTOCOLS.indexOf(msg.protocol) < 0) return send({ op: "error", shape: "command", message: msg.protocol + " is not carried by this relay." });
        const k = classifyHost(msg.host);
        if (UNREACHABLE.indexOf(k) >= 0) {
          return send({ op: "error", shape: "private_address",
            message: msg.host + " is " + REASON[k] + ", and a Cloudflare Worker cannot open a socket to it. Nothing was dialled." });
        }
        /* The control dialogue is mirrored to the browser so the message log
           shows the real conversation. PASS is redacted inside FtpSession
           before the line ever reaches this callback.                     */
        ftp = new FtpSession(dial, { onLog: l => send({ op: "log", dir: l.dir, text: l.text }) });
        const g = await ftp.open(msg.protocol, msg.host, msg.port);
        return send({ op: "connected", greeting: g.lines[0], tls: ftp.tlsOn });
      }
      case "login": {
        const r = await ftp.login(msg.user, msg.password);
        const cwd = await ftp.pwd();
        return send({ op: "loggedIn", features: r.features, cwd });
      }
      case "list": {
        if (msg.path) await ftp.cwd(msg.path);
        const cwd = await ftp.pwd();
        const l = await ftp.listing("");
        return send({ op: "listing", cwd, format: l.format, text: l.text });
      }
      case "retr": {
        const size = await ftp.size(msg.path);
        send({ op: "retrBegin", path: msg.path, size });
        const r = await ftp.retr(msg.path, async chunk => {
          ws.send(chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength));
        });
        return send({ op: "retrEnd", path: msg.path, bytes: r.bytes, reply: r.reply });
      }
      case "stor": {
        upload = await ftp.openStore(msg.path);
        upload.path = msg.path; upload.written = 0;
        return send({ op: "ready", path: msg.path });
      }
      case "storEnd": {
        if (!upload) return send({ op: "error", shape: "command", message: "No upload is open." });
        const u = upload; upload = null;
        const r = await ftp.closeStore(u);
        return send({ op: "stored", path: u.path, bytes: u.written, reply: r.reply });
      }
      case "mkdir":  await ftp.simple("MKD " + msg.path);  return send({ op: "done", what: "mkdir" });
      case "rmdir":  await ftp.simple("RMD " + msg.path);  return send({ op: "done", what: "rmdir" });
      case "delete": await ftp.simple("DELE " + msg.path); return send({ op: "done", what: "delete" });
      case "rename": await ftp.rename(msg.from, msg.to);   return send({ op: "done", what: "rename" });
      case "chmod":  await ftp.simple("SITE CHMOD " + msg.mode + " " + msg.path); return send({ op: "done", what: "chmod" });
      case "quit":   if (ftp) await ftp.quit(); ftp = null; return send({ op: "bye" });
      default:       return send({ op: "error", shape: "command", message: "Unknown operation: " + msg.op });
    }
  }

  /* Frames are handled strictly in order. Without this, the binary chunks of
     an upload land as concurrent writes on the same stream writer and the
     file arrives scrambled or the write throws.                           */
  let chain = Promise.resolve();
  ws.addEventListener("message", ev => {
    chain = chain.then(async () => {
      try {
        if (typeof ev.data !== "string") {
          if (!upload) return send({ op: "error", shape: "command", message: "File data arrived with no upload open." });
          const bytes = new Uint8Array(ev.data);
          await upload.writer.write(bytes);
          upload.written += bytes.length;
          return;
        }
        await handle(JSON.parse(ev.data));
      } catch (err) {
        upload = null;
        send({ op: "error", shape: err instanceof FtpError ? err.shape : "transport",
          message: String((err && err.message) || err), detail: (err && err.detail) || "" });
      }
    });
  });
  ws.addEventListener("close", () => { if (ftp) ftp.quit(); });
}
