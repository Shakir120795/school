// TOTP two-factor authentication (Phase 82, 11 Dec 2026).
// RFC 6238 with node:crypto only — no new dependency. Used by the
// platform owner and school admin/principal logins: password first,
// then a 6-digit authenticator-app code (Google Authenticator etc.).
// Backup codes (single-use) cover a lost phone.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { hashToken } from "../utils/security.js";

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function base32Encode(buf) {
  let bits = 0, value = 0, out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(str) {
  const clean = String(str || "").toUpperCase().replace(/[^A-Z2-7]/g, "");
  let bits = 0, value = 0;
  const bytes = [];
  for (const ch of clean) {
    value = (value << 5) | B32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateTotpSecret() {
  return base32Encode(randomBytes(20)); // 160-bit secret, 32 base32 chars
}

export function totpCode(secretBase32, timeMs = Date.now()) {
  const counter = Math.floor(timeMs / 30_000);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const hmac = createHmac("sha1", base32Decode(secretBase32)).update(msg).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(binary % 1_000_000).padStart(6, "0");
}

export function verifyTotp(secretBase32, code, timeMs = Date.now()) {
  const given = String(code || "").replace(/\D/g, "");
  if (given.length !== 6) return false;
  // Accept the neighbouring 30s steps too — phone/server clock skew.
  for (const drift of [-30_000, 0, 30_000]) {
    const expected = totpCode(secretBase32, timeMs + drift);
    if (timingSafeEqual(Buffer.from(expected), Buffer.from(given))) return true;
  }
  return false;
}

export function otpauthUrl(secretBase32, accountLabel) {
  const issuer = encodeURIComponent("Smart School");
  const label = encodeURIComponent(`Smart School:${accountLabel}`);
  return `otpauth://totp/${label}?secret=${secretBase32}&issuer=${issuer}&digits=6&period=30`;
}

// Backup codes: shown once at enrollment, stored only as hashes,
// each usable a single time (consumed on use).
export function generateBackupCodes(count = 10) {
  const codes = [];
  for (let i = 0; i < count; i++) {
    const raw = base32Encode(randomBytes(5)); // 8 chars
    codes.push(`${raw.slice(0, 4)}-${raw.slice(4, 8)}`);
  }
  return codes;
}

export function hashBackupCode(code) {
  return hashToken(String(code || "").toUpperCase().replace(/[^A-Z2-7]/g, ""));
}
