// Phase 114: Web Push (PWA notification) chalu karna.
// Server par chalao: node scripts/setup-webpush.mjs
// VAPID chabi bana kar .env me jod deta hai (agar pehle se hai to
// kuch nahi karta). Chabi screen par NAHI dikhayi jati.
import { readFileSync, appendFileSync, existsSync } from "node:fs";
import webpush from "web-push";

const envPath = new URL("../.env", import.meta.url).pathname;
const current = existsSync(envPath) ? readFileSync(envPath, "utf8") : "";
if (current.includes("VAPID_PUBLIC_KEY=")) {
  console.log("Web Push pehle se set hai (.env me VAPID keys hain). Kuch nahi kiya.");
  process.exit(0);
}
const keys = webpush.generateVAPIDKeys();
appendFileSync(
  envPath,
  `\nVAPID_PUBLIC_KEY=${keys.publicKey}\nVAPID_PRIVATE_KEY=${keys.privateKey}\nVAPID_SUBJECT=mailto:owner@thedigitalwork.in\n`
);
console.log("Done. VAPID keys .env me jod di gayi hain.");
console.log("Ab chalao: pm2 restart school-api school-worker");
