import { Router } from "express";
import jwt from "jsonwebtoken";
import { prisma } from "../db.js";
import { config } from "../config.js";
import { hashPassword, verifyPassword, randomToken, hashToken } from "../utils/security.js";
import { signAccessToken, requireAuth } from "../middleware/auth.js";
import { asyncRoute, requireFields } from "../utils/http.js";
import { rateLimit } from "../middleware/rateLimit.js";
import {
  generateTotpSecret, verifyTotp, otpauthUrl,
  generateBackupCodes, hashBackupCode,
} from "../services/totp.js";
import { totpTableReady, enabledTotpFor } from "../utils/totpCompat.js";
import { otpProviderReady } from "../services/otp.js";
import { widgetReady, widgetPublicConfig } from "../services/msg91Widget.js";

// Brute-force guard: 10 login attempts per minute per IP+email.
const loginLimiter = rateLimit({
  name: "login",
  limit: Number(process.env.RATE_LIMIT_LOGIN_PER_MIN || 10),
  windowMs: 60_000,
  keyFn: (req) => `${req.ip}:${String(req.body?.email || "").toLowerCase()}`,
});

// Phase 57 (audit H1): refresh par apna limiter — pehle sirf
// global 600/min tha, token-guessing ki koi alag hadd nahi thi.
const refreshLimiter = rateLimit({
  name: "refresh",
  limit: Number(process.env.RATE_LIMIT_REFRESH_PER_MIN || 30),
  windowMs: 60_000,
  keyFn: (req) => `${req.ip}`,
});

const router = Router();

// Phase 64: exported taaki platform ka owner view-as bhi bilkul
// login jaisi hi session bana sake (alag nakli rasta nahi).
export async function issueSession(req, user) {
  const refreshToken = randomToken();
  const expiresAt = new Date(Date.now() + config.refreshTokenTtlDays * 86400_000);
  const session = await prisma.authSession.create({
    data: {
      userId: user.id,
      refreshTokenHash: hashToken(refreshToken),
      userAgent: req.headers["user-agent"]?.slice(0, 255),
      ipAddress: req.ip,
      expiresAt,
    },
  });
  // Phase 84: sessionId access token me jata hai (sid claim) taaki
  // revoke turant asar kare.
  return { refreshToken, sessionId: session.id };
}

export function publicUser(u) {
  return { id: u.id, email: u.email, phone: u.phone, fullName: u.fullName, isPlatformAdmin: u.isPlatformAdmin };
}

// Shared tail of every password/OTP/TOTP login: session + memberships
// in the exact shape the web account book expects.
export async function finishLogin(req, res, user, opts = {}) {
  // Phase 117: parent login me sirf PARENT membership, teacher login
  // me sirf TEACHER — ek number dono ho tab bhi app alag-alag.
  const [{ refreshToken, sessionId }, memberships] = await Promise.all([
    issueSession(req, user),
    prisma.schoolMembership.findMany({
      where: { userId: user.id, status: "ACTIVE", ...(opts.roles ? { role: { in: opts.roles } } : {}) },
      select: { id: true, schoolId: true, role: true },
    }),
  ]);
  const pub = publicUser(user);
  if (opts.displayName) pub.fullName = opts.displayName;
  return res.json({
    accessToken: signAccessToken(user, sessionId),
    refreshToken,
    user: pub,
    memberships,
    audience: opts.audience || null,
  });
}

// First platform admin bootstrap + regular user creation happen through
// POST /schools and school-admin user management; this register endpoint is
// for the platform operator only and disabled once an admin exists unless
// called by a platform admin (enforced below).
router.post(
  "/register-platform-admin",
  asyncRoute(async (req, res) => {
    const missing = requireFields(req.body, ["email", "password", "fullName"]);
    if (missing) return res.status(400).json({ error: "MISSING_FIELDS", missing });
    const existingAdmins = await prisma.user.count({ where: { isPlatformAdmin: true } });
    if (existingAdmins > 0) {
      const header = req.headers.authorization || "";
      let allowed = false;
      if (header.startsWith("Bearer ")) {
        try {
          const { default: jwt } = await import("jsonwebtoken");
          const p = jwt.verify(header.slice(7), config.jwtSecret);
          allowed = !!p.padmin;
        } catch { /* not allowed */ }
      }
      if (!allowed) return res.status(403).json({ error: "PLATFORM_ADMIN_ALREADY_EXISTS" });
    }
    const user = await prisma.user.create({
      data: {
        email: req.body.email,
        phone: req.body.phone,
        fullName: req.body.fullName,
        isPlatformAdmin: true,
        passwordHash: await hashPassword(req.body.password),
      },
    });
    return res.status(201).json({ user: publicUser(user) });
  })
);

router.post(
  "/login",
  loginLimiter,
  asyncRoute(async (req, res) => {
    const missing = requireFields(req.body, ["email", "password"]);
    if (missing) return res.status(400).json({ error: "MISSING_FIELDS", missing });
    // Phase 58 (audit M6): email hamesha lowercase — creation bhi
    // lowercase store karta hai, warna bade-aksar wala account
    // chhote-aksar se login hi nahi kar pata tha / duplicate banta tha.
    const email = String(req.body.email || "").trim().toLowerCase();
    const user = await prisma.user.findUnique({ where: { email } });
    if (!user || !user.isActive || !(await verifyPassword(req.body.password, user.passwordHash || ""))) {
      return res.status(401).json({ error: "INVALID_CREDENTIALS" });
    }
    // Phase 82: 2FA on hai to password ke baad authenticator code
    // bhi chahiye — session abhi NAHI banta. totpToken 5-minute ka
    // hai aur sirf /login/totp par chalta hai (purpose claim).
    const totp = await enabledTotpFor(user.id);
    if (totp) {
      const totpToken = jwt.sign({ sub: user.id, purpose: "totp" }, config.jwtSecret, { expiresIn: 300 });
      return res.json({ requiresTotp: true, totpToken });
    }
    return finishLogin(req, res, user);
  })
);

// Phase 82: dusra kadam — authenticator code ya backup code.
const totpLimiter = rateLimit({
  name: "login-totp",
  limit: 10,
  windowMs: 60_000,
  keyFn: (req) => `${req.ip}:totp`,
});

router.post(
  "/login/totp",
  totpLimiter,
  asyncRoute(async (req, res) => {
    const { totpToken, code } = req.body || {};
    if (!totpToken || !code) return res.status(400).json({ error: "MISSING_FIELDS" });
    let payload;
    try {
      payload = jwt.verify(totpToken, config.jwtSecret);
    } catch {
      return res.status(401).json({ error: "TOTP_TOKEN_EXPIRED" });
    }
    if (payload.purpose !== "totp") return res.status(401).json({ error: "TOTP_TOKEN_EXPIRED" });
    const user = await prisma.user.findUnique({ where: { id: payload.sub } });
    if (!user || !user.isActive) return res.status(401).json({ error: "INVALID_CREDENTIALS" });
    const totp = await enabledTotpFor(user.id);
    if (!totp) return finishLogin(req, res, user); // 2FA band ho gaya beech me
    if (verifyTotp(totp.secret, code)) return finishLogin(req, res, user);
    // Backup code: single-use, hash match par consume.
    const hashes = JSON.parse(totp.backupCodeHashes || "[]");
    const idx = hashes.indexOf(hashBackupCode(code));
    if (idx >= 0) {
      hashes.splice(idx, 1);
      await prisma.userTotp.update({
        where: { userId: user.id },
        data: { backupCodeHashes: JSON.stringify(hashes) },
      });
      return finishLogin(req, res, user);
    }
    return res.status(401).json({ error: "TOTP_INVALID" });
  })
);

// ---- Phase 82: 2FA enrollment (owner Console + school Settings) ----
router.get(
  "/totp/status",
  requireAuth,
  asyncRoute(async (req, res) => {
    if (!(await totpTableReady())) return res.json({ ready: false, enabled: false });
    const row = await prisma.userTotp.findUnique({ where: { userId: req.user.id } });
    return res.json({
      ready: true,
      enabled: !!row?.enabledAt,
      backupCodesLeft: row?.enabledAt ? JSON.parse(row.backupCodeHashes || "[]").length : 0,
    });
  })
);

router.post(
  "/totp/setup",
  requireAuth,
  asyncRoute(async (req, res) => {
    if (!(await totpTableReady())) return res.status(503).json({ error: "TOTP_NOT_READY" });
    const existing = await prisma.userTotp.findUnique({ where: { userId: req.user.id } });
    if (existing?.enabledAt) return res.status(409).json({ error: "TOTP_ALREADY_ENABLED" });
    const secret = generateTotpSecret();
    await prisma.userTotp.upsert({
      where: { userId: req.user.id },
      create: { userId: req.user.id, secret },
      update: { secret, enabledAt: null, backupCodeHashes: "[]" },
    });
    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    return res.json({ secret, otpauthUrl: otpauthUrl(secret, user?.email || user?.phone || "user") });
  })
);

router.post(
  "/totp/enable",
  requireAuth,
  asyncRoute(async (req, res) => {
    if (!(await totpTableReady())) return res.status(503).json({ error: "TOTP_NOT_READY" });
    const row = await prisma.userTotp.findUnique({ where: { userId: req.user.id } });
    if (!row || row.enabledAt) return res.status(409).json({ error: "TOTP_NOT_IN_SETUP" });
    if (!verifyTotp(row.secret, req.body?.code)) {
      return res.status(401).json({ error: "TOTP_INVALID" });
    }
    const backupCodes = generateBackupCodes();
    await prisma.userTotp.update({
      where: { userId: req.user.id },
      data: {
        enabledAt: new Date(),
        backupCodeHashes: JSON.stringify(backupCodes.map(hashBackupCode)),
      },
    });
    // Phase 84: 2FA on hote hi purane (bina-code wale) sessions maro —
    // sirf ye wala session zinda rahe jisne abhi code diya hai.
    await prisma.authSession.updateMany({
      where: { userId: req.user.id, revokedAt: null, ...(req.sessionId ? { id: { not: req.sessionId } } : {}) },
      data: { revokedAt: new Date() },
    });
    // Backup codes sirf is ek response me dikhte hain — dobara kabhi nahi.
    return res.json({ ok: true, backupCodes });
  })
);

router.post(
  "/totp/disable",
  requireAuth,
  asyncRoute(async (req, res) => {
    if (!(await totpTableReady())) return res.status(503).json({ error: "TOTP_NOT_READY" });
    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    if (!user || !(await verifyPassword(req.body?.password || "", user.passwordHash || ""))) {
      return res.status(401).json({ error: "INVALID_CREDENTIALS" });
    }
    const row = await prisma.userTotp.findUnique({ where: { userId: req.user.id } });
    if (!row?.enabledAt) return res.status(409).json({ error: "TOTP_NOT_ENABLED" });
    const hashes = JSON.parse(row.backupCodeHashes || "[]");
    const codeOk = verifyTotp(row.secret, req.body?.code) || hashes.includes(hashBackupCode(req.body?.code));
    if (!codeOk) return res.status(401).json({ error: "TOTP_INVALID" });
    await prisma.userTotp.delete({ where: { userId: req.user.id } });
    // Phase 84: pehchan badli to baki sessions bhi turant band.
    await prisma.authSession.updateMany({
      where: { userId: req.user.id, revokedAt: null, ...(req.sessionId ? { id: { not: req.sessionId } } : {}) },
      data: { revokedAt: new Date() },
    });
    return res.json({ ok: true });
  })
);

// Public client config: which parent login the app should show.
// PARENT_AUTH_MODE=otp re-enables the mobile-OTP parent login
// (Phase 9 flow); anything else = school-issued ID + password.
// Phase 83: teacherOtp tab true jab MSG91 asal me ready ho —
// teacher login page tabhi OTP wala option dikhata hai.
router.get("/config", (req, res) => {
  // Phase 85: OTP tabhi jab asal provider ready ho (Flow template
  // YA widget keys) — warna parent page password par hi rehta
  // hai, chahe PARENT_AUTH_MODE=otp set ho. Login kabhi band
  // nahi hona chahiye sirf env ki galti se.
  const otpReady = otpProviderReady() || widgetReady();
  return res.json({
    // Phase 88 (shakir ka faisla): parent login mobile OTP hi hai.
    // OTP service taiyaar ho to OTP form hi dikhega; password sirf
    // tab jab OTP service hi na ho, ya env me saaf "password" likha ho.
    parentAuthMode: otpReady && process.env.PARENT_AUTH_MODE !== "password" ? "otp" : "password",
    teacherOtp: otpReady,
    otpWidget: widgetPublicConfig(),
  });
});

router.post(
  "/refresh",
  refreshLimiter,
  asyncRoute(async (req, res) => {
    const { refreshToken } = req.body || {};
    if (!refreshToken) return res.status(400).json({ error: "REFRESH_TOKEN_REQUIRED" });
    const session = await prisma.authSession.findUnique({
      where: { refreshTokenHash: hashToken(refreshToken) },
      include: { user: true },
    });
    if (!session || session.expiresAt < new Date() || !session.user.isActive) {
      return res.status(401).json({ error: "INVALID_REFRESH_TOKEN" });
    }
    // Phase 48d: ROTATE hui session ka purana token 60 second ke
    // andar chalega (grace) — hard refresh par parallel calls /
    // dusra tab ek hi token se refresh kare to dusri call 401
    // kha kar account ko dead maan leti thi aur app dusre account
    // par switch ho jata tha. Logout ya member-remove se revoke
    // hui session par rotatedAt null hota hai — wo turant dead
    // rehti hai, grace sirf rotation ko milta hai.
    const GRACE_MS = 60_000;
    if (session.revokedAt) {
      const inGrace = session.rotatedAt && Date.now() - new Date(session.rotatedAt).getTime() < GRACE_MS;
      if (!inGrace) return res.status(401).json({ error: "INVALID_REFRESH_TOKEN" });
      // Phase 57 (audit H1): grace EK hi baar milegi. Pehle wahi
      // purana token 60s ke andar baar-baar replay karke unlimited
      // 30-din wale sessions bante the. Ab rotatedAt ko atomic
      // tareeke se consume karte hain — jo request ye update
      // jeet-ti hai sirf wahi aage badhti hai, baaki ko 401.
      const consumed = await prisma.authSession.updateMany({
        where: { id: session.id, rotatedAt: session.rotatedAt },
        data: { rotatedAt: null },
      });
      if (consumed.count !== 1) return res.status(401).json({ error: "INVALID_REFRESH_TOKEN" });
      const grace = await issueSession(req, session.user);
      return res.json({ accessToken: signAccessToken(session.user, grace.sessionId), refreshToken: grace.refreshToken });
    }
    // Rotate: revoke the used session and issue a fresh pair.
    await prisma.authSession.update({ where: { id: session.id }, data: { revokedAt: new Date(), rotatedAt: new Date() } });
    const rotated = await issueSession(req, session.user);
    return res.json({ accessToken: signAccessToken(session.user, rotated.sessionId), refreshToken: rotated.refreshToken });
  })
);

router.post(
  "/logout",
  requireAuth,
  asyncRoute(async (req, res) => {
    const { refreshToken } = req.body || {};
    if (refreshToken) {
      await prisma.authSession.updateMany({
        where: { userId: req.user.id, refreshTokenHash: hashToken(refreshToken), revokedAt: null },
        data: { revokedAt: new Date() },
      });
    } else {
      // No token supplied: revoke all sessions for this user.
      await prisma.authSession.updateMany({
        where: { userId: req.user.id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }
    return res.json({ ok: true });
  })
);

router.get(
  "/me",
  requireAuth,
  asyncRoute(async (req, res) => {
    const user = await prisma.user.findUnique({ where: { id: req.user.id } });
    if (!user) return res.status(404).json({ error: "USER_NOT_FOUND" });
    const memberships = await prisma.schoolMembership.findMany({
      where: { userId: user.id },
      select: { id: true, schoolId: true, role: true, status: true },
    });
    return res.json({ user: publicUser(user), memberships });
  })
);

export default router;
