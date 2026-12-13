import express from "express";
import authRoutes from "./routes/auth.js";
import parentAuthRoutes from "./routes/parentAuth.js";
import teacherAuthRoutes from "./routes/teacherAuth.js";
import otpWidgetRoutes from "./routes/otpWidget.js";
import schoolRoutes from "./routes/schools.js";
import attendanceRoutes from "./routes/attendance.js";
import iclockRoutes from "./routes/iclock.js";
import noticeRoutes from "./routes/notices.js";
import webhookRoutes from "./routes/webhooks.js";
import pushRoutes from "./routes/push.js";
import inboxRoutes from "./routes/inbox.js";
import pickupRoutes from "./routes/pickup.js";
import rollcallRoutes from "./routes/rollcall.js";
import homeworkRoutes from "./routes/homework.js";
import leaveRoutes from "./routes/leave.js";
import feesRoutes from "./routes/fees.js";
import registerRoutes from "./routes/register.js";
import timetableRoutes from "./routes/timetable.js";
import examsRoutes from "./routes/exams.js";
import dataRoutes from "./routes/data.js";
import supportRoutes from "./routes/support.js";
import platformRoutes from "./routes/platform.js";
import analyticsRoutes from "./routes/analytics.js";
import { rateLimit } from "./middleware/rateLimit.js";
import { directAccessGuard } from "./middleware/directAccess.js";
import { processOutboxOnce } from "./services/outbox.js";
import { errorHandler } from "./utils/http.js";

export function createApp() {
  const app = express();
  // Phase 48b (live bug, 10 Nov 2026): Vercel ke peeche trust proxy
  // ke bina req.ip HAR user ke liye ek hi proxy address tha — to
  // login rate-limit (10/min per IP+email) asal me PURE platform
  // ke liye global ban gaya tha: mere + checker ke test logins aur
  // shakir ki koshishen ek hi bucket me gin kar parent login
  // RATE_LIMITED ho gaya. trust proxy=1 se req.ip asal client IP
  // (X-Forwarded-For ka pehla) banta hai — limit ab per-user hai.
  // Global API limiter (600/min) par bhi yahi asar tha.
  app.set("trust proxy", 1);
  // Phase 91b (live bug, 13 Dec 2026): Express ETag par browser
  // API GET ko cache karke If-None-Match bhejta tha; server 304
  // (khaali body) deta aur frontend use failure samajh leta —
  // owner Payments page "load nahi hua" par atak gaya, incognito
  // me bhi. API jawab kabhi cache nahi hona chahiye.
  app.set("etag", false);
  app.use((req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });
  // Security (10 Dec 2026): direct-to-8081 internet traffic may only
  // reach /iclock (attendance machines at every school); the rest of
  // the API is HTTPS-via-nginx only. See middleware/directAccess.js.
  app.use(directAccessGuard);
  // CORS for the web app (Phase 3). Origins are allow-listed via CORS_ORIGINS
  // (comma-separated); default covers local Vite dev/preview.
  // Phase 42: the native apps (Capacitor) always run on the local
  // WebView origins below — ye hamesha allowed hain, warna app ke
  // andar se API calls browser CORS par ruk jayengi. (API ki asal
  // security JWT auth hai; CORS sirf browser reads rokta hai.)
  const origins = [
    ...(process.env.CORS_ORIGINS || "http://localhost:5173,http://localhost:4173").split(","),
    "https://localhost",
    "capacitor://localhost",
  ];
  app.use((req, res, next) => {
    const origin = req.headers.origin;
    if (origin && origins.includes(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Headers", "authorization,content-type,x-school-id,x-device-key");
      res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
      res.setHeader("Vary", "Origin");
    }
    if (req.method === "OPTIONS") return res.sendStatus(204);
    return next();
  });
  // WhatsApp webhook needs the RAW body for HMAC signature verification.
  app.use("/webhooks", express.raw({ type: "*/*", limit: "1mb" }), webhookRoutes);
  app.use(express.json({ limit: "1mb" }));
  // Baseline security headers.
  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");
    next();
  });
  // Global API budget: generous for a school day, stops runaway abuse.
  app.use(rateLimit({ name: "api", limit: Number(process.env.RATE_LIMIT_API_PER_MIN || 600), windowMs: 60_000 }));

  app.get("/health", (req, res) => res.json({ ok: true, service: "smart-school-api", phase: 2 }));

  app.use("/auth", authRoutes);
  app.use("/auth", parentAuthRoutes); // /auth/parent-otp/*
  app.use("/auth", teacherAuthRoutes); // /auth/teacher-otp/* (Phase 83)
  app.use("/auth", otpWidgetRoutes); // /auth/otp-widget/verify (Phase 85)
  app.use("/schools", schoolRoutes);
  app.use("/", attendanceRoutes); // /attendance/scan + /schools/:id/attendance/*
  app.use("/", iclockRoutes); // /iclock/* ADMS gate devices (Phase 78)
  app.use("/", noticeRoutes); // /schools/:id/notices/*
  app.use("/", pushRoutes); // /schools/:id/push-tokens
  app.use("/", inboxRoutes); // /schools/:id/my-notifications
  app.use("/", pickupRoutes); // /schools/:id pickup persons, approvals, release
  app.use("/", rollcallRoutes); // /schools/:id/rollcall/*
  app.use("/", homeworkRoutes); // /schools/:id/homework/*
  app.use("/", leaveRoutes); // /schools/:id/leave-applications/*
  app.use("/", feesRoutes); // /schools/:id fee heads, structures, invoices, payments
  app.use("/", registerRoutes); // /schools/:id/register — class-wise fees + kit register
  app.use("/", timetableRoutes); // /schools/:id timetable + calendar
  app.use("/", examsRoutes); // /schools/:id/exams/*
  app.use("/", dataRoutes); // /schools/:id import + CSV exports
  app.use("/", supportRoutes); // /schools/:id tickets + PTM
  app.use("/", platformRoutes); // /platform/* operator console
  app.use("/", analyticsRoutes); // /schools/:id/analytics/*
  // Serverless cron (Vercel Cron sends Authorization: Bearer <CRON_SECRET>).
  app.get("/internal/process-outbox", async (req, res) => {
    const secret = process.env.CRON_SECRET;
    if (!secret || req.headers.authorization !== `Bearer ${secret}`) {
      return res.status(401).json({ error: "UNAUTHORIZED" });
    }
    const result = await processOutboxOnce(50);
    return res.json({ ok: true, ...result });
  });

  app.use((req, res) => res.status(404).json({ error: "ROUTE_NOT_FOUND" }));
  app.use(errorHandler);
  return app;
}
