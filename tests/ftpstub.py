#!/usr/bin/env python3
"""A small real FTP server for the integration test.

It is a real socket server speaking real reply codes, so the relay is exercised
against something that can disagree with it. Modes:

  normal  supports FEAT/MLSD and the whole file management command set
  nomlsd  no FEAT and no MLSD, so the LIST parser path is exercised
  reuse   refuses the data channel the way require_ssl_reuse=YES does
"""
import argparse, socket, sys, threading, time

class FS:
    def __init__(self):
        self.files = {"/readme.txt": b"hello from the stub\n"}
        self.dirs = {"/", "/pub"}
        self.times = {"/readme.txt": time.time()}
    def norm(self, cwd, p):
        if not p: return cwd
        p = p.strip()
        if not p.startswith("/"): p = (cwd.rstrip("/") + "/" + p)
        parts = []
        for seg in p.split("/"):
            if seg in ("", "."): continue
            if seg == "..":
                if parts: parts.pop()
            else: parts.append(seg)
        return "/" + "/".join(parts)
    def children(self, d):
        d = d.rstrip("/") or "/"
        pre = d if d.endswith("/") else d + "/"
        out = []
        for k in sorted(self.dirs):
            if k != "/" and k.startswith(pre) and "/" not in k[len(pre):]:
                out.append((k[len(pre):], True, 0, 0))
        for k in sorted(self.files):
            if k.startswith(pre) and "/" not in k[len(pre):]:
                out.append((k[len(pre):], False, len(self.files[k]), self.times.get(k, 0)))
        return out

class Stub:
    def __init__(self, mode):
        self.mode = mode
        self.fs = FS()
        self.lock = threading.Lock()

    def serve(self, port=0):
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        srv.bind(("127.0.0.1", port)); srv.listen(8)
        print("PORT %d" % srv.getsockname()[1], flush=True)
        while True:
            conn, _ = srv.accept()
            threading.Thread(target=self.session, args=(conn,), daemon=True).start()

    def session(self, conn):
        f = conn.makefile("rwb")
        say = lambda t: (f.write((t + "\r\n").encode("latin1")), f.flush())
        say("220 ftpstub ready")
        listener = None
        cwd = "/"
        rnfr = None
        try:
            for raw in f:
                line = raw.decode("latin1").rstrip("\r\n")
                if not line: continue
                cmd, _, arg = line.partition(" ")
                cmd = cmd.upper()

                if cmd == "USER": say("331 password required")
                elif cmd == "PASS": say("230 logged in" if arg else "530 no password")
                elif cmd in ("TYPE", "MODE", "STRU", "OPTS", "NOOP"): say("200 ok")
                elif cmd == "AUTH": say("534 this stub speaks plain FTP only")
                elif cmd == "EPSV": say("502 use PASV")
                elif cmd == "FEAT":
                    if self.mode == "nomlsd": say("500 unknown command")
                    else:
                        f.write(b"211-Extensions supported:\r\n MLSD\r\n SIZE\r\n REST STREAM\r\n211 end\r\n"); f.flush()
                elif cmd == "PWD": say('257 "%s" is the current directory' % cwd)
                elif cmd == "CWD":
                    p = self.fs.norm(cwd, arg)
                    if p in self.fs.dirs: cwd = p; say("250 ok")
                    else: say("550 no such directory")
                elif cmd == "CDUP":
                    cwd = self.fs.norm(cwd, ".."); say("250 ok")
                elif cmd == "PASV":
                    if listener: listener.close()
                    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
                    listener.bind(("127.0.0.1", 0)); listener.listen(1)
                    p = listener.getsockname()[1]
                    say("227 entering passive mode (127,0,0,1,%d,%d)" % (p // 256, p % 256))
                elif cmd in ("LIST", "MLSD"):
                    if cmd == "MLSD" and self.mode == "nomlsd": say("500 unknown command"); continue
                    if not listener: say("425 use PASV first"); continue
                    say("150 here it comes")
                    dc, _ = listener.accept()
                    body = ""
                    for name, isdir, size, mt in self.fs.children(cwd):
                        if cmd == "MLSD":
                            body += "type=%s;size=%d;modify=%s;UNIX.mode=0644; %s\r\n" % (
                                "dir" if isdir else "file", size, time.strftime("%Y%m%d%H%M%S", time.gmtime(mt)), name)
                        else:
                            body += "%s   1 stub stub %8d %s %s\r\n" % (
                                "drwxr-xr-x" if isdir else "-rw-r--r--", size,
                                time.strftime("%b %d %H:%M", time.localtime(mt or time.time())), name)
                    dc.sendall(body.encode("latin1")); dc.close()
                    listener.close(); listener = None
                    say("226 listing sent")
                elif cmd == "STOR":
                    if self.mode == "reuse":
                        say("522 SSL/TLS required on the data channel: session reuse required"); continue
                    if not listener: say("425 use PASV first"); continue
                    say("150 opening data connection")
                    dc, _ = listener.accept()
                    parts = []
                    while True:
                        b = dc.recv(65536)
                        if not b: break
                        parts.append(b)
                    dc.close(); listener.close(); listener = None
                    body = b"".join(parts)
                    with self.lock:
                        self.fs.files[self.fs.norm(cwd, arg)] = body
                        self.fs.times[self.fs.norm(cwd, arg)] = time.time()
                    say("226 transfer complete, %d bytes received" % len(body))
                elif cmd == "RETR":
                    p = self.fs.norm(cwd, arg)
                    with self.lock: body = self.fs.files.get(p)
                    if body is None: say("550 no such file"); continue
                    if not listener: say("425 use PASV first"); continue
                    say("150 opening data connection")
                    dc, _ = listener.accept()
                    for i in range(0, len(body), 8192):
                        dc.sendall(body[i:i + 8192])
                    dc.close(); listener.close(); listener = None
                    say("226 transfer complete, %d bytes sent" % len(body))
                elif cmd == "SIZE":
                    with self.lock: b = self.fs.files.get(self.fs.norm(cwd, arg))
                    say("213 %d" % len(b)) if b is not None else say("550 no such file")
                elif cmd == "MKD":
                    self.fs.dirs.add(self.fs.norm(cwd, arg)); say('257 "%s" created' % arg)
                elif cmd == "RMD":
                    self.fs.dirs.discard(self.fs.norm(cwd, arg)); say("250 removed")
                elif cmd == "DELE":
                    p = self.fs.norm(cwd, arg)
                    if p in self.fs.files: del self.fs.files[p]; say("250 deleted")
                    else: say("550 no such file")
                elif cmd == "RNFR":
                    rnfr = self.fs.norm(cwd, arg); say("350 ready for RNTO")
                elif cmd == "RNTO":
                    p = self.fs.norm(cwd, arg)
                    if rnfr in self.fs.files:
                        self.fs.files[p] = self.fs.files.pop(rnfr); say("250 renamed")
                    elif rnfr in self.fs.dirs:
                        self.fs.dirs.discard(rnfr); self.fs.dirs.add(p); say("250 renamed")
                    else: say("550 no such file")
                    rnfr = None
                elif cmd == "SITE":
                    say("200 chmod ok" if arg.upper().startswith("CHMOD") else "500 unknown SITE command")
                elif cmd == "QUIT":
                    say("221 goodbye"); break
                else: say("500 unknown command")
        except Exception as e:
            sys.stderr.write("session ended: %s\n" % e)
        finally:
            if listener: listener.close()
            try: f.close(); conn.close()
            except Exception: pass

if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--mode", default="normal", choices=["normal", "nomlsd", "reuse"])
    a = ap.parse_args()
    Stub(a.mode).serve()
