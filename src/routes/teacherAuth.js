// Teacher mobile-OTP login (Phase 83, 11 Dec 2026). Mounted under /auth.
// Flow: POST /auth/teacher-otp/request { phone } -> generic 202.
//       POST /auth/teacher-otp/verify  { phone, code } -> session tokens.
// Whitelist: sirf wo number jis par kisi ACTIVE TEACHER membership
// wale user ka phone saved hai (school Team page se teacher banate
// waqt phone daalta hai). Password login bhi chalta rehta hai —
// OTP uske saath ek aasan dusra rasta hai, majboori nahi.
import { Router } from "express";
import { prisma } from "../db.js";
import { asyncRoute, requireFields } from "../utils/http.js";
import { rateLimit } from "../middleware/rateLimit.js";
import {
  normalizePhone, issueChallenge, checkChallenge, otpProviderReady,
} from "../services/otp.js";
import { finishLogin } from "./auth.js";

const router = Router();

const otpLimiter = rateLimit({
  name: "teacher-otp",
  limit: Number(process.env.RATE_LIMIT_OTP_PER_MIN || 10),
  windowMs: 60_000,
  keyFn: (req) => `${req.ip}:${String(req.body?.phone || "")}`,
});

function otpRouteEnabled(req, res, next) {
  if (!otpProviderReady()) {
    return res.status(503).json({ error: "OTP_NOT_AVAILABLE" });
  }
  return next();
}

// Phase 85: widget OTP route bhi yahi whitelist use karta hai.
export async function teacherForPhone(phone) {
  const candidates = await prisma.user.findMany({
    where: { phone: { endsWith: phone }, isActive: true },
    include: {
      memberships: { where: { role: "TEACHER", status: "ACTIVE" }, select: { id: true } },
    },
  });
  return candidates.find(
    (u) => normalizePhone(u.phone) === phone && u.memberships.length > 0
  ) || null;
}

router.post(
  "/teacher-otp/request",
  otpRouteEnabled,
  otpLimiter,
  asyncRoute(async (req, res) => {
    const missing = requireFields(req.body, ["phone"]);
    if (missing) return res.status(400).json({ error: "MISSING_FIELDS", missing });
    const phone = normalizePhone(req.body.phone);
    if (phone.length !== 10) return res.status(400).json({ error: "INVALID_PHONE" });
    const teacher = await teacherForPhone(phone);
    // Generic 202 either way (no whitelist enumeration); challenge
    // sirf whitelisted number ko banta hai.
    if (!teacher) return res.status(202).json({ ok: true });
    const r = await issueChallenge(`T:${phone}`, phone);
    if (r.error === "SMS_FAILED" || r.error === "SMS_NOT_CONFIGURED") {
      return res.status(502).json({ error: r.error });
    }
    if (r.error) return res.status(429).json({ error: r.error });
    return res.status(202).json({ ok: true });
  })
);

router.post(
  "/teacher-otp/verify",
  otpRouteEnabled,
  otpLimiter,
  asyncRoute(async (req, res) => {
    const missing = requireFields(req.body, ["phone", "code"]);
    if (missing) return res.status(400).json({ error: "MISSING_FIELDS", missing });
    const phone = normalizePhone(req.body.phone);
    const r = await checkChallenge(`T:${phone}`, req.body.code);
    if (r.error) return res.status(401).json({ error: r.error });
    const teacher = await teacherForPhone(phone);
    if (!teacher) return res.status(401).json({ error: "NOT_WHITELISTED" });
    return finishLogin(req, res, teacher, { roles: ["TEACHER"], audience: "teacher" });
  })
);

export default router;
