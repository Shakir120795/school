// MSG91 widget OTP login (Phase 85, 11 Dec 2026). Mounted under /auth.
// Browser widget OTP verify karke JWT access-token deta hai; yahan
// wo token MSG91 se server-side verify hota hai, verified number
// par whitelist check hota hai, phir normal session banta hai.
//   POST /auth/otp-widget/verify { accessToken, audience }
//   audience: "parent" | "teacher"
import { Router } from "express";
import { asyncRoute, requireFields } from "../utils/http.js";
import { rateLimit } from "../middleware/rateLimit.js";
import { guardiansForPhone } from "../services/otp.js";
import { widgetReady, verifyWidgetAccessToken } from "../services/msg91Widget.js";
import { finishLogin } from "./auth.js";
import { ensureParentAccount } from "./parentAuth.js";
import { teacherForPhone } from "./teacherAuth.js";

const router = Router();

const limiter = rateLimit({
  name: "otp-widget",
  limit: Number(process.env.RATE_LIMIT_OTP_PER_MIN || 10),
  windowMs: 60_000,
  keyFn: (req) => `${req.ip}:${String(req.body?.audience || "")}`,
});

router.post(
  "/otp-widget/verify",
  (req, res, next) => {
    if (!widgetReady()) return res.status(503).json({ error: "OTP_NOT_AVAILABLE" });
    return next();
  },
  limiter,
  asyncRoute(async (req, res) => {
    const missing = requireFields(req.body, ["accessToken", "audience"]);
    if (missing) return res.status(400).json({ error: "MISSING_FIELDS", missing });
    const audience = String(req.body.audience);
    if (!["parent", "teacher"].includes(audience)) {
      return res.status(400).json({ error: "INVALID_AUDIENCE" });
    }
    const v = await verifyWidgetAccessToken(req.body.accessToken);
    if (!v.ok) {
      return res.status(v.error === "SMS_FAILED" ? 502 : 401).json({ error: v.error });
    }
    if (audience === "teacher") {
      const teacher = await teacherForPhone(v.phone);
      if (!teacher) return res.status(401).json({ error: "NOT_WHITELISTED" });
      return finishLogin(req, res, teacher, { roles: ["TEACHER"], audience: "teacher" });
    }
    const guardians = await guardiansForPhone(v.phone);
    if (!guardians.length) return res.status(401).json({ error: "NOT_WHITELISTED" });
    const user = await ensureParentAccount(guardians);
    if (!user.isActive) return res.status(401).json({ error: "ACCOUNT_INACTIVE" });
    return finishLogin(req, res, user, { roles: ["PARENT"], audience: "parent", displayName: guardians[0].fullName });
  })
);

export default router;
