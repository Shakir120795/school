// Parent OTP login service (Phase 9).
//
// Whitelist model: a parent can log in with a mobile number ONLY if that
// number is saved on a Guardian record (the school adds it when enrolling
// the student — no separate parent-ID creation work for the school).
// The parent proves ownership of the number with a 6-digit OTP. Login
// then auto-creates/links their account and PARENT memberships, and all
// parent data endpoints scope by guardian -> student links, so a parent
// only ever sees their own children.
//
// OTP delivery providers (OTP_PROVIDER env):
//   log  (default) — code is written to the server log only. For pilots
//                    where the operator reads it, and local dev.
//   demo           — ALSO returns the code in the API response. Only for
//                    a closed pilot (OTP_DEMO_MODE=1); never in real
//                    production, it defeats the ownership check.
//   test           — keeps the last code in memory for the test suite.
// Real SMS (MSG91/Twilio) plugs in at sendOtp() when the owner adds an
// SMS provider account.
import { randomInt } from "node:crypto";
import { prisma } from "../db.js";
import { hashToken } from "../utils/security.js";

export const OTP_TTL_MS = 5 * 60_000;
export const OTP_MAX_ATTEMPTS = 5;
export const OTP_MAX_PER_HOUR = 5;

export const testCodes = new Map(); // phone -> code (test provider only)

export function normalizePhone(raw) {
  const digits = String(raw || "").replace(/\D/g, "");
  return digits.length > 10 ? digits.slice(-10) : digits;
}

export function provider() {
  return process.env.OTP_PROVIDER || "log";
}

// Phase 83 (11 Dec 2026): asal SMS provider MSG91. Endpoints tabhi
// khulte hain jab provider msg91 ho AUR keys env me hon — keys
// daalne se pehle OTP login saaf 503 deta hai, aadha-adhoora nahi
// chalta. Env: OTP_PROVIDER=msg91, MSG91_AUTH_KEY,
// MSG91_OTP_TEMPLATE_ID (DLT-approved template), MSG91_SENDER_ID,
// MSG91_OTP_VAR (template variable ka naam, default "OTP").
export function otpProviderReady() {
  if (provider() !== "msg91") return false;
  return !!(process.env.MSG91_AUTH_KEY && process.env.MSG91_OTP_TEMPLATE_ID);
}

export async function sendOtp(phone, code) {
  const p = provider();
  if (p === "test") {
    testCodes.set(phone, code);
    // The API runs in its own process under the test harness, so also
    // drop the code in a file the suite can read.
    try {
      const { writeFileSync } = await import("node:fs");
      writeFileSync(process.env.OTP_TEST_FILE || "/tmp/otp-test-codes.json", JSON.stringify({ phone, code }));
    } catch { /* ignore */ }
    return { ok: true };
  }
  if (p === "demo") return { ok: true }; // response carries the code (closed pilot only)
  if (p === "msg91") {
    if (!otpProviderReady()) return { error: "SMS_NOT_CONFIGURED" };
    try {
      const varName = process.env.MSG91_OTP_VAR || "OTP";
      const res = await fetch("https://control.msg91.com/api/v5/flow/", {
        method: "POST",
        headers: {
          authkey: process.env.MSG91_AUTH_KEY,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          template_id: process.env.MSG91_OTP_TEMPLATE_ID,
          sender: process.env.MSG91_SENDER_ID || undefined,
          short_url: "0",
          mobiles: `91${phone}`,
          [varName]: code,
        }),
        signal: AbortSignal.timeout(10_000),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data.type === "error") {
        console.error(`[otp] MSG91 send failed (${res.status}): ${JSON.stringify(data).slice(0, 200)}`);
        return { error: "SMS_FAILED" };
      }
      return { ok: true };
    } catch (e) {
      console.error(`[otp] MSG91 send error: ${e?.message || e}`);
      return { error: "SMS_FAILED" };
    }
  }
  // log provider + fallback: never crash the request flow.
  console.log(`[otp] login code for ${phone}: ${code} (provider=${p})`);
  return { ok: true };
}

export async function guardiansForPhone(phone) {
  // Guardian.phone is stored as entered by the school; match on the
  // normalized last-10 digits via endsWith.
  const all = await prisma.guardian.findMany({
    where: { phone: { endsWith: phone }, status: "ACTIVE" },
    include: { school: { select: { id: true, name: true } } },
  });
  return all.filter((g) => normalizePhone(g.phone) === phone);
}

// Shared challenge machinery (parent + teacher OTP). `key` is the
// challenge-table identity: parent = phone, teacher = "T:"+phone,
// taaki ek hi number dono jagah ho to challenges takrayen nahi.
// SMS hamesha asal 10-digit number par jata hai.
export async function issueChallenge(key, phone) {
  const recent = await prisma.otpLoginChallenge.count({
    where: { phone: key, createdAt: { gte: new Date(Date.now() - 3600_000) } },
  });
  if (recent >= OTP_MAX_PER_HOUR) return { error: "OTP_RATE_LIMITED" };
  // Demo mode (owner's decision, 26 Oct 2026): the code is fixed to
  // 123456 until a real SMS provider is connected.
  const code = provider() === "demo" ? "123456" : String(randomInt(100000, 1000000));
  const challenge = await prisma.otpLoginChallenge.create({
    data: { phone: key, codeHash: hashToken(code), expiresAt: new Date(Date.now() + OTP_TTL_MS) },
  });
  const sent = await sendOtp(phone, code);
  if (sent.error) {
    // SMS gaya hi nahi to challenge bhi hata do — warna user ka
    // ghante wala quota bina wajah kharch hota rahega.
    await prisma.otpLoginChallenge.delete({ where: { id: challenge.id } }).catch(() => {});
    return { error: sent.error };
  }
  return { ok: true, code: provider() === "demo" ? code : undefined };
}

export async function checkChallenge(key, code) {
  const challenge = await prisma.otpLoginChallenge.findFirst({
    where: { phone: key, consumedAt: null, expiresAt: { gt: new Date() } },
    orderBy: { createdAt: "desc" },
  });
  if (!challenge) return { error: "OTP_EXPIRED_OR_MISSING" };
  if (challenge.attempts >= OTP_MAX_ATTEMPTS) return { error: "OTP_TOO_MANY_ATTEMPTS" };
  if (hashToken(String(code || "")) !== challenge.codeHash) {
    await prisma.otpLoginChallenge.update({
      where: { id: challenge.id },
      data: { attempts: { increment: 1 } },
    });
    return { error: "OTP_INVALID" };
  }
  await prisma.otpLoginChallenge.update({ where: { id: challenge.id }, data: { consumedAt: new Date() } });
  return { ok: true };
}

export async function requestOtp(rawPhone) {
  const phone = normalizePhone(rawPhone);
  if (phone.length !== 10) return { error: "INVALID_PHONE" };
  const guardians = await guardiansForPhone(phone);
  // Generic outcome either way (no whitelist enumeration), but only
  // whitelisted numbers get a challenge.
  if (!guardians.length) return { ok: true, whitelisted: false };
  const r = await issueChallenge(phone, phone);
  if (r.error) return { error: r.error };
  return { ok: true, whitelisted: true, code: r.code };
}

export async function verifyOtp(rawPhone, code) {
  const phone = normalizePhone(rawPhone);
  const r = await checkChallenge(phone, code);
  if (r.error) return { error: r.error };
  const guardians = await guardiansForPhone(phone);
  if (!guardians.length) return { error: "NOT_WHITELISTED" };
  return { ok: true, guardians };
}
