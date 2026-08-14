# Browser FTP

A browser FTP client in the shape of FileZilla: message log, local pane, remote pane, transfer queue. One HTML file, no dependencies, no build step.

## The one thing that cannot be worked around

**A browser cannot open a TCP socket.** Not with a flag, not with a permission prompt. So a page cannot reach port 21 on its own, and this client needs a small Cloudflare Worker in the middle to carry the connection.

**The relay logs in as you, so it sees your password.** Deploy your own. Do not use anyone else's, and do not publish yours, because a published relay URL is a published open FTP proxy.

## Setup

```
cd relay
npx wrangler secret put RELAY_TOKEN      # any long random string
npx wrangler deploy
```

Open `ftp.html`, press **Relay**, paste the Worker URL and the token. Then fill in the quickconnect bar and press Connect.

## What it does

- FTP, explicit FTPS (`AUTH TLS`), implicit FTPS
- Browse both sides, navigate directories, type a remote path and press Enter
- Upload and download by double click, drag between panes, or drag from the desktop
- Rename, delete, new folder, permissions, on right click
- A transfer queue with progress, running one at a time because there is one control connection
- A message log showing the real FTP dialogue, with `PASS` redacted
- Saved sites, without passwords

Local folder browsing uses the File System Access API, so Chrome and Edge can open a real folder and write downloads straight into it. Firefox and Safari can still pick files to upload, and downloads go to the downloads folder.

## What the relay does not do

- **It holds nothing.** No KV, no D1, no R2, no cache, no queue bindings.
- **It logs no credential.** `PASS` is redacted before the line reaches any log, and there is no logging call in the relay source at all.
- **It refuses a session without your token,** including a relay you deployed without setting one.
- **It reports its own version,** so a stale relay is refused with a reason instead of failing strangely.

The token is kept in memory only. The relay URL and your saved sites are stored in the browser; passwords never are.

## Known limitations

- **The relay cannot reach private or loopback addresses.** Cloudflare disallows outbound sockets to `127.0.0.0/8`, `10/8`, `172.16/12`, `192.168/16`, link local, and bare or `.local` names. This is checked in the browser and again in the relay, before anything is dialled. Your NAS or router on your own LAN cannot be reached this way at all; use a normal FTP client from inside that network.
- **Passive mode only.** Active FTP needs the client to accept an inbound connection, and nothing in a Worker can.
- **FTPS data channel TLS session reuse is unavailable.** `startTls()` gives a TLS connection, not a handle on the session. A server with `require_ssl_reuse=YES` (the vsftpd default) will accept your login and then refuse the transfer. The error says so and names the setting.
- **A Cloudflare proxied host cannot be reached from a Worker.** The connection fails with a loop error.
- **Six sockets per invocation** is the Cloudflare ceiling.
- **Whole files are held in memory** during a transfer, so very large files will strain a tab.
- **No folder upload or download, no SFTP, no resume.** SFTP is a complete second protocol and would be its own piece of work.
- **Nothing here has been run against a real production FTP server** — only against `tests/ftpstub.py` over real sockets. Try it on something you can afford to break first.

## Tests

```
npm install jsdom --no-save
node tests/test.mjs
```

51 assertions. The real app runs in jsdom, through a fake WebSocket, into the **real** Worker handler, over **real** TCP, to a **real** FTP server. Neither half is tested against a mock of the other, which is how this caught the relay writing upload chunks concurrently and scrambling the file, and a list parser whose lazy date match was eating part of every filename.

## Files

```
ftp.html                 the client
relay/src/index.js       the Worker
relay/src/ftp.js         FTP and FTPS, factored out so tests can drive it
relay/wrangler.toml      no storage bindings
tests/test.mjs           end to end
tests/ftpstub.py         a small real FTP server
```
