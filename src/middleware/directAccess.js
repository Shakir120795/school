// Security (10 Dec 2026): port 8081 must stay open to the internet
// because attendance machines at every school POST to
// http://<server>:8081/iclock/... (ADMS, plain HTTP, serial-number
// auth). But the FULL API also answered on that port over plain
// HTTP, bypassing HTTPS. This guard closes that: a request that did
// NOT arrive via nginx (loopback) may only touch /iclock paths;
// everything else direct gets a bare 404.
//
// Why socket address, not req.ip: trust proxy=1 makes req.ip read
// X-Forwarded-For, which a direct caller can spoof. The raw socket
// peer cannot be faked — nginx-proxied traffic always comes from
// 127.0.0.1, direct internet traffic never does. Local scripts on
// the server (seeds, health checks) are loopback too, so they keep
// working. The machine path (/iclock/*) is untouched, so a device
// at any school connects exactly as before.
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

export function shouldBlockDirect(remoteAddress, path) {
  if (!remoteAddress || LOOPBACK.has(remoteAddress)) return false;
  return !(path === "/iclock" || path.startsWith("/iclock/"));
}

export function directAccessGuard(req, res, next) {
  if (shouldBlockDirect(req.socket?.remoteAddress, req.path)) {
    return res.status(404).type("text/plain").send("Not found");
  }
  return next();
}
