// Platform operator console API (Phase 21).
// The operator (shakir) sits ABOVE all schools: list every school
// with live counts, create schools (POST /schools in schools.js),
// suspend/reactivate a school, reset a school admin's password, and
// permanently delete a school with all of its data.
import { Router } from "express";
import { prisma } from "../db.js";
import { requireAuth, signAccessToken } from "../middleware/auth.js";
import { issueSession, publicUser } from "./auth.js";
import { feeRollups, kitMap } from "./register.js";
import { asyncRoute, requireFields } from "../utils/http.js";
import { hashPassword, verifyPassword } from "../utils/security.js";
import { normalizePhone } from "../services/otp.js";
import { resetTotpProbe } from "../utils/totpCompat.js";
import { resetDeviceProbes } from "../utils/deviceCompat.js";
import { parseRemoval, softRemoveMember, removedMembers } from "../utils/memberRemoval.js";
import { childrenByParentUser, classLabel } from "../utils/parentChildren.js";
import { fetchActivityPage, parsePagination } from "../utils/activity.js";
import { localParts, dateOnly } from "../utils/time.js";
import { studentScalars, familyFieldsReady, kitReady } from "../utils/studentCompat.js";
import { sendNoticeCore } from "../services/notices.js";
import { processOutboxOnce } from "../services/outbox.js";

const router = Router();

function requirePlatform(req, res, next) {
  if (!req.user?.isPlatformAdmin) return res.status(403).json({ error: "PLATFORM_ADMIN_ONLY" });
  return next();
}
router.use("/platform", requireAuth, requirePlatform);

async function revokeSessions(userId) {
  await prisma.authSession.updateMany({
    where: { userId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}

router.get("/platform/schools", asyncRoute(async (req, res) => {
  const schools = await prisma.school.findMany({ orderBy: { createdAt: "asc" }, select: { id: true, name: true, slug: true, status: true, timezone: true, createdAt: true, logoUrl: true } });
  const out = [];
  for (const s of schools) {
    const [students, teachers, classes, parents] = await Promise.all([
      prisma.student.count({ where: { schoolId: s.id, status: "ACTIVE" } }),
      prisma.schoolMembership.count({ where: { schoolId: s.id, role: "TEACHER", status: "ACTIVE" } }),
      prisma.classroom.count({ where: { schoolId: s.id } }),
      prisma.schoolMembership.count({ where: { schoolId: s.id, role: "PARENT", status: "ACTIVE" } }),
    ]);
    const admin = await prisma.schoolMembership.findFirst({
      where: { schoolId: s.id, role: "SCHOOL_ADMIN" },
      include: { user: { select: { email: true, fullName: true, phone: true } } },
    });
    // Phase 32 hisab: rate column / payments table may not exist
    // until the DB update runs — degrade to nulls, never 500.
    let rate = null, received = null;
    try {
      const r = await prisma.$queryRaw`SELECT "perStudentRatePaise" FROM "School" WHERE "id" = ${s.id}`;
      rate = r[0]?.perStudentRatePaise ?? null;
    } catch { /* column pending */ }
    try {
      const agg = await prisma.ownerPayment.aggregate({ where: { schoolId: s.id }, _sum: { amountPaise: true } });
      received = agg._sum.amountPaise || 0;
    } catch { /* table pending */ }
    const totalChargePaise = rate != null ? students * rate : null;
    out.push({
      id: s.id, name: s.name, slug: s.slug, status: s.status, timezone: s.timezone,
      createdAt: s.createdAt, students, teachers, classes, parents,
      adminEmail: admin?.user.email || null, adminName: admin?.user.fullName || null,
      adminPhone: admin?.user.phone || null,
      perStudentRatePaise: rate, totalChargePaise, receivedPaise: received,
      balancePaise: totalChargePaise != null && received != null ? totalChargePaise - received : null,
    });
  }
  return res.json({ schools: out });
}));

// Phase 31: one-click LOGIN TEST for the owner — sab kuch ek
// screen par, plain words me: database ready hai ya nahi, har demo
// login kaam karta hai ya nahi, parent ko bachche linked hain ya
// nahi, aur teeno test schools ke sample logins. Read-only check:
// sirf password verify + counts, koi data change nahi hota.
router.get("/platform/login-check", asyncRoute(async (req, res) => {
  const checks = [];
  const add = (label, ok, detail) => checks.push({ label, ok, detail });

  try {
    await prisma.$queryRaw`SELECT "fatherName", "motherName", "address" FROM "Student" LIMIT 1`;
    add("Database update", true, "Database is ready — the Students list will work.");
  } catch {
    add("Database update", false, "A database update is PENDING — open the owner Console and run the Database Update card. Until then the Students list and parent children will not show.");
  }
  try {
    await prisma.ownerPayment.count();
    add("Hisab (per-student charge)", true, "The per-student charge system is ready — each school is charged students × rate.");
  } catch {
    add("Hisab (per-student charge)", false, "The charges table is missing — run the Database Update above.");
  }

  async function checkLogin(label, email, password, expectRole, schoolSlug) {
    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) { add(label, false, email + " — account not found."); return null; }
    const okPw = await verifyPassword(password, user.passwordHash);
    if (!okPw) { add(label, false, email + " — password does not match."); return null; }
    if (expectRole === "PLATFORM_ADMIN") {
      add(label, !!user.isPlatformAdmin, user.isPlatformAdmin ? email + " — owner login works." : email + " — this is not the owner account.");
      return user;
    }
    const ms = await prisma.schoolMembership.findMany({ where: { userId: user.id, status: "ACTIVE" }, include: { school: { select: { slug: true } } } });
    const m = ms.find((x) => x.role === expectRole && (!schoolSlug || x.school.slug === schoolSlug));
    if (!m) { add(label, false, email + " — login works but the " + expectRole + " role is missing."); return null; }
    add(label, true, email + " — login works (" + m.school.slug + ").");
    return user;
  }

  await checkLogin("Owner (Admin) login", "operator@demo.school", "DemoOp123!", "PLATFORM_ADMIN");
  await checkLogin("School Admin login", "admin@demo.school", "DemoAdmin123!", "SCHOOL_ADMIN", "demo-public");
  await checkLogin("Teacher login", "teacher@demo.school", "DemoTeach123!", "TEACHER", "demo-public");
  const parentUser = await checkLogin("Parent login", "rahul.parent@demo.school", "ParentDemo1!", "PARENT", "demo-public");

  if (parentUser) {
    const demo = await prisma.school.findUnique({ where: { slug: "demo-public" } });
    const guardians = await prisma.guardian.findMany({ where: { schoolId: demo.id, userId: parentUser.id }, select: { id: true } });
    let n = 0;
    for (const g of guardians) n += await prisma.studentGuardian.count({ where: { guardianId: g.id } });
    add("Parent children linked?", n > 0, n > 0 ? n + " children are linked — they will show for the parent." : "The parent can log in, but no child is linked.");
  }

  for (const slug of ["sunrise-public", "green-valley", "little-angels"]) {
    await checkLogin(slug + " — admin", "admin@" + slug + ".demo", "Admin@123", "SCHOOL_ADMIN", slug);
    await checkLogin(slug + " — teacher", "t1@" + slug + ".demo", "Teach@123", "TEACHER", slug);
    await checkLogin(slug + " — parent", "p1001@" + slug + ".demo", "Parent@123", "PARENT", slug);
  }

  const passed = checks.filter((c) => c.ok).length;
  return res.json({ passed, total: checks.length, checks });
}));

// =====================================================================
// Phase 32 (2 Nov 2026) — "Owner hi sab karega": pending DB updates
// app ke andar se hi, per-student HISAB, aur owner ke liye students
// + classes ka pura CRUD (school ke panel jaise hi, par platform se).
// =====================================================================

// Pending DDL — docs/PENDING-LIVE-SQL.sql ka hi content, statement
// by statement. Sab idempotent hai; dobara chalane se kuch nahi
// bigadta. App ka DB connection (pooler, project owner role) se
// chalta hai — Supabase dashboard ki zaroorat nahi.
const DB_UPDATE_STATEMENTS = [
  ["Student: fatherName column", `ALTER TABLE "Student" ADD COLUMN IF NOT EXISTS "fatherName" TEXT`],
  ["Student: motherName column", `ALTER TABLE "Student" ADD COLUMN IF NOT EXISTS "motherName" TEXT`],
  ["Student: address column", `ALTER TABLE "Student" ADD COLUMN IF NOT EXISTS "address" TEXT`],
  ["Billing: PlatformPlan table", `CREATE TABLE IF NOT EXISTS "PlatformPlan" ("id" TEXT NOT NULL, "name" TEXT NOT NULL, "pricePaise" INTEGER NOT NULL, "periodMonths" INTEGER NOT NULL, "features" TEXT, "isActive" BOOLEAN NOT NULL DEFAULT true, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL, CONSTRAINT "PlatformPlan_pkey" PRIMARY KEY ("id"))`],
  ["Billing: SchoolSubscription table", `CREATE TABLE IF NOT EXISTS "SchoolSubscription" ("id" TEXT NOT NULL, "schoolId" TEXT NOT NULL, "planId" TEXT NOT NULL, "status" TEXT NOT NULL DEFAULT 'ACTIVE', "startsAt" TIMESTAMP(3) NOT NULL, "endsAt" TIMESTAMP(3) NOT NULL, "amountPaise" INTEGER NOT NULL, "paymentNote" TEXT, "createdBy" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL, CONSTRAINT "SchoolSubscription_pkey" PRIMARY KEY ("id"))`],
  ["Billing: indexes", `CREATE INDEX IF NOT EXISTS "PlatformPlan_isActive_idx" ON "PlatformPlan"("isActive")`],
  ["Billing: indexes 2", `CREATE INDEX IF NOT EXISTS "SchoolSubscription_schoolId_status_idx" ON "SchoolSubscription"("schoolId", "status")`],
  ["Billing: indexes 3", `CREATE INDEX IF NOT EXISTS "SchoolSubscription_planId_idx" ON "SchoolSubscription"("planId")`],
  ["Billing: indexes 4", `CREATE INDEX IF NOT EXISTS "SchoolSubscription_endsAt_idx" ON "SchoolSubscription"("endsAt")`],
  ["Billing: subscription school FK", `DO $$ BEGIN ALTER TABLE "SchoolSubscription" ADD CONSTRAINT "SchoolSubscription_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "School"("id") ON DELETE CASCADE ON UPDATE CASCADE; EXCEPTION WHEN duplicate_object THEN NULL; END $$`],
  ["Billing: subscription plan FK", `DO $$ BEGIN ALTER TABLE "SchoolSubscription" ADD CONSTRAINT "SchoolSubscription_planId_fkey" FOREIGN KEY ("planId") REFERENCES "PlatformPlan"("id") ON DELETE RESTRICT ON UPDATE CASCADE; EXCEPTION WHEN duplicate_object THEN NULL; END $$`],
  ["School: per-student rate column", `ALTER TABLE "School" ADD COLUMN IF NOT EXISTS "perStudentRatePaise" INTEGER NOT NULL DEFAULT 50000`],
  ["Hisab: OwnerPayment table", `CREATE TABLE IF NOT EXISTS "OwnerPayment" ("id" TEXT NOT NULL, "schoolId" TEXT NOT NULL, "amountPaise" INTEGER NOT NULL, "note" TEXT, "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "createdBy" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL, CONSTRAINT "OwnerPayment_pkey" PRIMARY KEY ("id"))`],
  ["Hisab: OwnerPayment index", `CREATE INDEX IF NOT EXISTS "OwnerPayment_schoolId_idx" ON "OwnerPayment"("schoolId")`],
  ["Hisab: OwnerPayment FK", `DO $$ BEGIN ALTER TABLE "OwnerPayment" ADD CONSTRAINT "OwnerPayment_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "School"("id") ON DELETE CASCADE ON UPDATE CASCADE; EXCEPTION WHEN duplicate_object THEN NULL; END $$`],
  ["Student: blood group column (Phase 48)", `ALTER TABLE "Student" ADD COLUMN IF NOT EXISTS "bloodGroup" TEXT`],
  ["AuthSession: rotation grace column (Phase 48d)", `ALTER TABLE "AuthSession" ADD COLUMN IF NOT EXISTS "rotatedAt" TIMESTAMP(3)`],
  ["SupportTicket: audience routing column (Phase 52)", `ALTER TABLE "SupportTicket" ADD COLUMN IF NOT EXISTS "audience" TEXT NOT NULL DEFAULT 'OFFICE'`],
  ["HomeworkTarget: specific-students table (Phase 53)", `CREATE TABLE IF NOT EXISTS "HomeworkTarget" ("id" TEXT NOT NULL, "schoolId" TEXT NOT NULL, "homeworkId" TEXT NOT NULL, "studentId" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "HomeworkTarget_pkey" PRIMARY KEY ("id"), CONSTRAINT "HomeworkTarget_homeworkId_fkey" FOREIGN KEY ("homeworkId") REFERENCES "Homework"("id") ON DELETE CASCADE ON UPDATE CASCADE, CONSTRAINT "HomeworkTarget_schoolId_studentId_fkey" FOREIGN KEY ("schoolId", "studentId") REFERENCES "Student"("schoolId", "id") ON DELETE CASCADE ON UPDATE CASCADE)`],
  ["HomeworkTarget: unique index (Phase 53)", `CREATE UNIQUE INDEX IF NOT EXISTS "HomeworkTarget_homeworkId_studentId_key" ON "HomeworkTarget"("homeworkId", "studentId")`],
  ["HomeworkTarget: homework index (Phase 53)", `CREATE INDEX IF NOT EXISTS "HomeworkTarget_schoolId_homeworkId_idx" ON "HomeworkTarget"("schoolId", "homeworkId")`],
  ["HomeworkTarget: student index (Phase 53)", `CREATE INDEX IF NOT EXISTS "HomeworkTarget_schoolId_studentId_idx" ON "HomeworkTarget"("schoolId", "studentId")`],
  ["PtmBooking: one BOOKED booking per slot+time (Phase 58)", `CREATE UNIQUE INDEX IF NOT EXISTS "PtmBooking_slot_time_booked_key" ON "PtmBooking" ("slotId", "startTime") WHERE "status" = 'BOOKED'`],
  ["Student: ID card issued column (Phase 66)", `ALTER TABLE "Student" ADD COLUMN IF NOT EXISTS "idCardIssued" BOOLEAN NOT NULL DEFAULT false`],
  ["Student: tie issued column (Phase 66)", `ALTER TABLE "Student" ADD COLUMN IF NOT EXISTS "tieIssued" BOOLEAN NOT NULL DEFAULT false`],
  ["Student: belt issued column (Phase 66)", `ALTER TABLE "Student" ADD COLUMN IF NOT EXISTS "beltIssued" BOOLEAN NOT NULL DEFAULT false`],
  ["Student: cap issued column (Phase 66)", `ALTER TABLE "Student" ADD COLUMN IF NOT EXISTS "capIssued" BOOLEAN NOT NULL DEFAULT false`],
  ["Student: bag issued column (Phase 66)", `ALTER TABLE "Student" ADD COLUMN IF NOT EXISTS "bagIssued" BOOLEAN NOT NULL DEFAULT false`],
  ["Student: books issued column (Phase 77)", `ALTER TABLE "Student" ADD COLUMN IF NOT EXISTS "booksIssued" BOOLEAN NOT NULL DEFAULT false`],
  ["Student: dress issued column (Phase 77)", `ALTER TABLE "Student" ADD COLUMN IF NOT EXISTS "dressIssued" BOOLEAN NOT NULL DEFAULT false`],
  ["CardCredential: kind enum type (Phase 74)", `DO $$ BEGIN CREATE TYPE "CardKind" AS ENUM ('QR', 'NFC'); EXCEPTION WHEN duplicate_object THEN NULL; END $$`],
  ["CardCredential: kind column (Phase 74)", `ALTER TABLE "CardCredential" ADD COLUMN IF NOT EXISTS "kind" "CardKind" NOT NULL DEFAULT 'QR'`],
  ["CardCredential: uidLast4 column (Phase 74)", `ALTER TABLE "CardCredential" ADD COLUMN IF NOT EXISTS "uidLast4" TEXT`],
  ["Achievement: table (Phase 76)", `CREATE TABLE IF NOT EXISTS "Achievement" ("id" TEXT NOT NULL, "schoolId" TEXT NOT NULL, "studentId" TEXT NOT NULL, "title" TEXT NOT NULL, "note" TEXT, "awardedOn" DATE NOT NULL, "createdByMembershipId" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "Achievement_pkey" PRIMARY KEY ("id"), CONSTRAINT "Achievement_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "School"("id") ON DELETE CASCADE ON UPDATE CASCADE, CONSTRAINT "Achievement_schoolId_studentId_fkey" FOREIGN KEY ("schoolId", "studentId") REFERENCES "Student"("schoolId", "id") ON DELETE CASCADE ON UPDATE CASCADE)`],
  ["Achievement: student index (Phase 76)", `CREATE INDEX IF NOT EXISTS "Achievement_schoolId_studentId_idx" ON "Achievement"("schoolId", "studentId")`],
  ["EventAttendance: table (Phase 76)", `CREATE TABLE IF NOT EXISTS "EventAttendance" ("id" TEXT NOT NULL, "schoolId" TEXT NOT NULL, "eventId" TEXT NOT NULL, "studentId" TEXT NOT NULL, "present" BOOLEAN NOT NULL DEFAULT true, "markedByMembershipId" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL, CONSTRAINT "EventAttendance_pkey" PRIMARY KEY ("id"), CONSTRAINT "EventAttendance_eventId_fkey" FOREIGN KEY ("eventId") REFERENCES "CalendarEvent"("id") ON DELETE CASCADE ON UPDATE CASCADE, CONSTRAINT "EventAttendance_schoolId_studentId_fkey" FOREIGN KEY ("schoolId", "studentId") REFERENCES "Student"("schoolId", "id") ON DELETE CASCADE ON UPDATE CASCADE)`],
  ["EventAttendance: unique index (Phase 76)", `CREATE UNIQUE INDEX IF NOT EXISTS "EventAttendance_eventId_studentId_key" ON "EventAttendance"("eventId", "studentId")`],
  ["EventAttendance: student index (Phase 76)", `CREATE INDEX IF NOT EXISTS "EventAttendance_schoolId_studentId_idx" ON "EventAttendance"("schoolId", "studentId")`],
  ["Device: serial number column (Phase 78)", `ALTER TABLE "Device" ADD COLUMN IF NOT EXISTS "serialNo" TEXT`],
  ["Device: serial number unique index (Phase 78)", `CREATE UNIQUE INDEX IF NOT EXISTS "Device_serialNo_key" ON "Device"("serialNo")`],
  ["CardCredential: device card number column (Phase 78)", `ALTER TABLE "CardCredential" ADD COLUMN IF NOT EXISTS "uidValue" TEXT`],
  ["DeviceCommand: table (Phase 78)", `CREATE TABLE IF NOT EXISTS "DeviceCommand" ("id" TEXT NOT NULL, "schoolId" TEXT NOT NULL, "deviceId" TEXT NOT NULL, "command" TEXT NOT NULL, "status" TEXT NOT NULL DEFAULT 'PENDING', "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "sentAt" TIMESTAMP(3), "ackedAt" TIMESTAMP(3), CONSTRAINT "DeviceCommand_pkey" PRIMARY KEY ("id"), CONSTRAINT "DeviceCommand_schoolId_fkey" FOREIGN KEY ("schoolId") REFERENCES "School"("id") ON DELETE CASCADE ON UPDATE CASCADE, CONSTRAINT "DeviceCommand_deviceId_fkey" FOREIGN KEY ("deviceId") REFERENCES "Device"("id") ON DELETE CASCADE ON UPDATE CASCADE)`],
  ["DeviceCommand: queue index (Phase 78)", `CREATE INDEX IF NOT EXISTS "DeviceCommand_schoolId_deviceId_status_idx" ON "DeviceCommand"("schoolId", "deviceId", "status")`],
  ["DeviceCommand: numeric command number column (Phase 78c)", `ALTER TABLE "DeviceCommand" ADD COLUMN IF NOT EXISTS "cmdNo" SERIAL`],
  ["DeviceCommand: numeric command number unique index (Phase 78c)", `CREATE UNIQUE INDEX IF NOT EXISTS "DeviceCommand_cmdNo_key" ON "DeviceCommand"("cmdNo")`],
  ["UserTotp: 2FA table (Phase 82)", `CREATE TABLE IF NOT EXISTS "UserTotp" ("id" TEXT NOT NULL, "userId" TEXT NOT NULL, "secret" TEXT NOT NULL, "enabledAt" TIMESTAMP(3), "backupCodeHashes" TEXT NOT NULL DEFAULT '[]', "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "UserTotp_pkey" PRIMARY KEY ("id"), CONSTRAINT "UserTotp_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE)`],
  ["UserTotp: one row per user (Phase 82)", `CREATE UNIQUE INDEX IF NOT EXISTS "UserTotp_userId_key" ON "UserTotp"("userId")`],
  ["CardCredential: purpose column PIN/CARD (Phase 87)", `ALTER TABLE "CardCredential" ADD COLUMN IF NOT EXISTS "purpose" TEXT`],
  ["TeacherProfile: address column (Phase 96)", `ALTER TABLE "TeacherProfile" ADD COLUMN IF NOT EXISTS "address" TEXT`],
  ["TeacherProfile: guardianName column (Phase 96)", `ALTER TABLE "TeacherProfile" ADD COLUMN IF NOT EXISTS "guardianName" TEXT`],
  ["TeacherProfile: designation column (Phase 127)", `ALTER TABLE "TeacherProfile" ADD COLUMN IF NOT EXISTS "designation" TEXT`],
  ["TeacherProfile: dateOfBirth column (Phase 140)", `ALTER TABLE "TeacherProfile" ADD COLUMN IF NOT EXISTS "dateOfBirth" DATE`],
  ["School: cardSchoolName column (Phase 146)", `ALTER TABLE "School" ADD COLUMN IF NOT EXISTS "cardSchoolName" TEXT`],
  ["Student.kitExtraPaise column (Phase 104)", `ALTER TABLE "Student" ADD COLUMN IF NOT EXISTS "kitExtraPaise" INTEGER NOT NULL DEFAULT 0`],
  ["KitReissue table (Phase 103)", `CREATE TABLE IF NOT EXISTS "KitReissue" (
     "id" TEXT PRIMARY KEY,
     "schoolId" TEXT NOT NULL REFERENCES "School"("id") ON DELETE CASCADE,
     "studentId" TEXT NOT NULL,
     "item" TEXT NOT NULL,
     "status" TEXT NOT NULL DEFAULT 'PENDING',
     "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW()
   )`],
  ["KitPrice table (Phase 102)", `CREATE TABLE IF NOT EXISTS "KitPrice" (
     "schoolId" TEXT NOT NULL REFERENCES "School"("id") ON DELETE CASCADE,
     "item" TEXT NOT NULL,
     "pricePaise" INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY ("schoolId", "item")
   )`],
  ["Student.kitPaidPaise column (Phase 102)", `ALTER TABLE "Student" ADD COLUMN IF NOT EXISTS "kitPaidPaise" INTEGER NOT NULL DEFAULT 0`],
  ["TransferCertificate table (Phase 99)", `CREATE TABLE IF NOT EXISTS "TransferCertificate" (
    "id" TEXT PRIMARY KEY,
    "schoolId" TEXT NOT NULL REFERENCES "School"("id") ON DELETE CASCADE,
    "studentId" TEXT NOT NULL,
    "tcNo" TEXT NOT NULL,
    "leavingDate" DATE NOT NULL,
    "reason" TEXT,
    "conduct" TEXT,
    "duesClear" BOOLEAN NOT NULL DEFAULT true,
    "classLabel" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE ("schoolId", "tcNo")
  )`],
];

router.post("/platform/apply-db-updates", asyncRoute(async (req, res) => {
  const results = [];
  for (const [label, sql] of DB_UPDATE_STATEMENTS) {
    try {
      await prisma.$executeRawUnsafe(sql);
      results.push({ label, ok: true });
    } catch (e) {
      results.push({ label, ok: false, error: String(e?.message || e).slice(0, 200) });
    }
  }
  resetTotpProbe(); // Phase 82: UserTotp table may have just appeared
  resetDeviceProbes(); // Phase 87: CardCredential.purpose may have just appeared
  return res.json({ applied: results.every((r) => r.ok), results });
}));

async function findSchool(id) {
  return prisma.school.findUnique({ where: { id }, select: { id: true, name: true, slug: true } });
}

// ---- Hisab (per-student charge) ----
router.get("/platform/schools/:id/hisab", asyncRoute(async (req, res) => {
  const school = await findSchool(req.params.id);
  if (!school) return res.status(404).json({ error: "SCHOOL_NOT_FOUND" });
  let rate;
  try {
    const r = await prisma.$queryRaw`SELECT "perStudentRatePaise" FROM "School" WHERE "id" = ${school.id}`;
    rate = r[0]?.perStudentRatePaise;
  } catch { return res.json({ setupRequired: true }); }
  if (rate == null) return res.json({ setupRequired: true });
  let payments;
  try {
    payments = await prisma.ownerPayment.findMany({ where: { schoolId: school.id }, orderBy: { receivedAt: "desc" }, take: 200 });
  } catch { return res.json({ setupRequired: true }); }
  const students = await prisma.student.count({ where: { schoolId: school.id, status: "ACTIVE" } });
  const receivedPaise = payments.reduce((a, p) => a + p.amountPaise, 0);
  const totalChargePaise = students * rate;
  return res.json({
    schoolId: school.id, students, perStudentRatePaise: rate,
    totalChargePaise, receivedPaise, balancePaise: totalChargePaise - receivedPaise,
    payments: payments.map((p) => ({ id: p.id, amountPaise: p.amountPaise, note: p.note, receivedAt: p.receivedAt })),
  });
}));

router.patch("/platform/schools/:id/rate", asyncRoute(async (req, res) => {
  const school = await findSchool(req.params.id);
  if (!school) return res.status(404).json({ error: "SCHOOL_NOT_FOUND" });
  const rupees = Number(req.body?.rateRupees);
  if (!Number.isFinite(rupees) || rupees < 0) return res.status(400).json({ error: "INVALID_RATE" });
  try {
    await prisma.school.update({ where: { id: school.id }, data: { perStudentRatePaise: Math.round(rupees * 100) } });
  } catch { return res.status(409).json({ error: "DB_UPDATE_PENDING" }); }
  return res.json({ ok: true, perStudentRatePaise: Math.round(rupees * 100) });
}));

router.post("/platform/schools/:id/payments", asyncRoute(async (req, res) => {
  const school = await findSchool(req.params.id);
  if (!school) return res.status(404).json({ error: "SCHOOL_NOT_FOUND" });
  const rupees = Number(req.body?.amountRupees);
  if (!Number.isFinite(rupees) || rupees <= 0) return res.status(400).json({ error: "INVALID_AMOUNT" });
  const note = typeof req.body?.note === "string" ? req.body.note.trim().slice(0, 200) : null;
  const receivedAt = req.body?.receivedAt ? new Date(req.body.receivedAt) : new Date();
  if (Number.isNaN(receivedAt.getTime())) return res.status(400).json({ error: "INVALID_DATE" });
  try {
    const p = await prisma.ownerPayment.create({
      data: { schoolId: school.id, amountPaise: Math.round(rupees * 100), note: note || null, receivedAt, createdBy: req.user.id },
    });
    return res.status(201).json({ payment: { id: p.id, amountPaise: p.amountPaise, note: p.note, receivedAt: p.receivedAt } });
  } catch { return res.status(409).json({ error: "DB_UPDATE_PENDING" }); }
}));

// Phase 68: owner kisi school ko PAYMENT ALERT bhej sakta hai
// (shakir ki ask) — school ke admin/staff ke inbox (bell) me
// jata hai, hisab apne aap banta hai (kul charge / mila / baaki)
// + owner ka apna note. Notice pipeline hi use hoti hai
// (INDIVIDUAL_STAFF audience), sender ke naam par school ka hi
// admin lagta hai (notice ko school ki membership chahiye) —
// body me saaf likha hota hai ki ye platform owner ki taraf se
// hai.
router.post("/platform/schools/:id/payment-alert", asyncRoute(async (req, res) => {
  const school = await findSchool(req.params.id);
  if (!school) return res.status(404).json({ error: "SCHOOL_NOT_FOUND" });
  let rate = null;
  try {
    const r = await prisma.$queryRaw`SELECT "perStudentRatePaise" FROM "School" WHERE "id" = ${school.id}`;
    rate = r[0]?.perStudentRatePaise;
  } catch { /* rate column abhi nahi — neeche 409 */ }
  if (rate == null) return res.status(409).json({ error: "HISAB_NOT_SETUP" });
  const students = await prisma.student.count({ where: { schoolId: school.id, status: "ACTIVE" } });
  const payments = await prisma.ownerPayment
    .findMany({ where: { schoolId: school.id }, select: { amountPaise: true } })
    .catch(() => null);
  if (!payments) return res.status(409).json({ error: "HISAB_NOT_SETUP" });
  const members = await prisma.schoolMembership.findMany({
    where: { schoolId: school.id, status: "ACTIVE", role: { in: ["SCHOOL_ADMIN", "PRINCIPAL", "STAFF"] } },
    select: { id: true, role: true },
  });
  if (!members.length) return res.status(409).json({ error: "NO_STAFF_TO_ALERT" });
  const sender = members.find((m) => m.role === "SCHOOL_ADMIN")
    || members.find((m) => m.role === "PRINCIPAL") || members[0];
  const receivedPaise = payments.reduce((a, p) => a + p.amountPaise, 0);
  const totalPaise = students * rate;
  const duePaise = totalPaise - receivedPaise;
  const inr = (p) => "₹" + Math.round(p / 100).toLocaleString("en-IN");
  const note = typeof req.body?.note === "string" ? req.body.note.trim().slice(0, 300) : "";
  const body = [
    `Hello ${school.name} team,`,
    `This message is from the Smart Campus platform owner.`,
    `Your school platform charges: total ${inr(totalPaise)} (${students} students × ${inr(rate)}/student), received so far ${inr(receivedPaise)}, balance ${inr(duePaise)}.`,
    duePaise > 0
      ? "Please send the balance amount soon. If anything looks wrong, please talk to the owner."
      : "Your account is fully settled — thank you!",
    note ? `Owner note: ${note}` : "",
  ].filter(Boolean).join("\n");
  const notice = await prisma.notice.create({
    data: {
      schoolId: school.id,
      senderMembershipId: sender.id,
      type: "ANNOUNCEMENT",
      audienceType: "INDIVIDUAL_STAFF",
      priority: "HIGH",
      title: "💰 Smart Campus — payment reminder",
      body,
      audienceMeta: { staffMembershipIds: members.map((m) => m.id) },
    },
  });
  await sendNoticeCore(school.id, { ...notice, targets: [] });
  if (process.env.VERCEL) await processOutboxOnce().catch(() => {});
  await prisma.auditLog.create({
    data: {
      schoolId: school.id, actorUserId: req.user.id, action: "PAYMENT_ALERT_SENT",
      entityType: "School", entityId: school.id,
      metadata: { duePaise, sentTo: members.length },
    },
  });
  return res.status(201).json({ ok: true, sentTo: members.length, duePaise });
}));

router.delete("/platform/payments/:paymentId", asyncRoute(async (req, res) => {
  try {
    await prisma.ownerPayment.delete({ where: { id: req.params.paymentId } });
  } catch { return res.status(404).json({ error: "PAYMENT_NOT_FOUND" }); }
  return res.json({ ok: true });
}));

// ---- Classes (owner) ----
router.get("/platform/schools/:id/classes", asyncRoute(async (req, res) => {
  const school = await findSchool(req.params.id);
  if (!school) return res.status(404).json({ error: "SCHOOL_NOT_FOUND" });
  const rows = await prisma.classroom.findMany({ where: { schoolId: school.id }, orderBy: [{ name: "asc" }, { section: "asc" }] });
  const out = [];
  for (const c of rows) {
    const n = await prisma.student.count({ where: { schoolId: school.id, classroomId: c.id, status: "ACTIVE" } });
    out.push({ id: c.id, name: c.name, section: c.section, label: classLabel(c), students: n });
  }
  return res.json({ classes: out });
}));

router.post("/platform/schools/:id/classes", asyncRoute(async (req, res) => {
  const school = await findSchool(req.params.id);
  if (!school) return res.status(404).json({ error: "SCHOOL_NOT_FOUND" });
  const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
  if (!name) return res.status(400).json({ error: "CLASS_NAME_REQUIRED" });
  const section = typeof req.body?.section === "string" ? req.body.section.trim() || null : null;
  let year = await prisma.academicYear.findFirst({ where: { schoolId: school.id, isCurrent: true } });
  if (!year) year = await prisma.academicYear.findFirst({ where: { schoolId: school.id }, orderBy: { createdAt: "desc" } });
  if (!year) {
    year = await prisma.academicYear.create({
      data: { schoolId: school.id, name: "2026-27", startsOn: new Date("2026-04-01"), endsOn: new Date("2027-03-31"), isCurrent: true },
    });
  }
  const c = await prisma.classroom.create({ data: { schoolId: school.id, academicYearId: year.id, name, section } });
  return res.status(201).json({ classroom: { id: c.id, name: c.name, section: c.section, label: classLabel(c), students: 0 } });
}));

// ---- Students (owner) ----
router.get("/platform/schools/:id/students", asyncRoute(async (req, res) => {
  const school = await findSchool(req.params.id);
  if (!school) return res.status(404).json({ error: "SCHOOL_NOT_FOUND" });
  const where = { schoolId: school.id };
  if (req.query.all !== "1") where.status = "ACTIVE";
  const rows = await prisma.student.findMany({
    where, orderBy: { fullName: "asc" },
    select: {
      ...(await studentScalars()),
      classroom: { select: { id: true, name: true, section: true } },
      guardianLinks: {
        include: { guardian: { select: { fullName: true, phone: true } } },
        orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }], take: 1,
      },
    },
  });
  const students = rows.map(({ guardianLinks, ...st }) => ({
    ...st,
    classLabel: classLabel(st.classroom),
    guardianName: guardianLinks?.[0]?.guardian.fullName || null,
    guardianPhone: guardianLinks?.[0]?.guardian.phone || null,
  }));
  return res.json({ students });
}));

function optStrP(body, f) {
  const v = body?.[f];
  if (v === undefined || v === null || v === "") return undefined;
  return typeof v === "string" ? v.trim() : undefined;
}

router.post("/platform/schools/:id/students", asyncRoute(async (req, res) => {
  const school = await findSchool(req.params.id);
  if (!school) return res.status(404).json({ error: "SCHOOL_NOT_FOUND" });
  const fullName = optStrP(req.body, "fullName");
  const admissionNo = optStrP(req.body, "admissionNo");
  if (!fullName || !admissionNo) return res.status(400).json({ error: "MISSING_FIELDS", missing: ["fullName", "admissionNo"] });
  const dup = await prisma.student.findFirst({ where: { schoolId: school.id, admissionNo }, select: { id: true } });
  if (dup) return res.status(409).json({ error: "ADMISSION_TAKEN" });
  let classroomId = optStrP(req.body, "classroomId") || null;
  if (classroomId) {
    const c = await prisma.classroom.findFirst({ where: { id: classroomId, schoolId: school.id }, select: { id: true } });
    if (!c) return res.status(400).json({ error: "CLASSROOM_NOT_IN_SCHOOL" });
  }
  const data = { schoolId: school.id, fullName, admissionNo, classroomId, rollNo: optStrP(req.body, "rollNo") || null, gender: optStrP(req.body, "gender") || null };
  if (await familyFieldsReady()) {
    data.fatherName = optStrP(req.body, "fatherName") || null;
    data.motherName = optStrP(req.body, "motherName") || null;
    data.address = optStrP(req.body, "address") || null;
  }
  const student = await prisma.student.create({ data, select: await studentScalars() });
  // Optional guardian: naam/phone diya to link kar do (parent baad
  // me usi phone se login bana sakta hai).
  const gName = optStrP(req.body, "guardianName");
  const gPhone = optStrP(req.body, "guardianPhone");
  if (gName || gPhone) {
    let guardian = gPhone ? await prisma.guardian.findFirst({ where: { schoolId: school.id, phone: gPhone } }) : null;
    if (!guardian) guardian = await prisma.guardian.create({ data: { schoolId: school.id, fullName: gName || "Guardian", phone: gPhone || null } });
    await prisma.studentGuardian.create({ data: { schoolId: school.id, studentId: student.id, guardianId: guardian.id, isPrimary: true } });
  }
  return res.status(201).json({ student });
}));

router.patch("/platform/schools/:id/students/:studentId", asyncRoute(async (req, res) => {
  const school = await findSchool(req.params.id);
  if (!school) return res.status(404).json({ error: "SCHOOL_NOT_FOUND" });
  const target = await prisma.student.findFirst({ where: { id: req.params.studentId, schoolId: school.id }, select: { id: true } });
  if (!target) return res.status(404).json({ error: "STUDENT_NOT_FOUND" });
  const data = {};
  const fullName = optStrP(req.body, "fullName");
  if (fullName) data.fullName = fullName;
  const admissionNo = optStrP(req.body, "admissionNo");
  if (admissionNo) {
    const dup = await prisma.student.findFirst({ where: { schoolId: school.id, admissionNo, NOT: { id: target.id } }, select: { id: true } });
    if (dup) return res.status(409).json({ error: "ADMISSION_TAKEN" });
    data.admissionNo = admissionNo;
  }
  for (const f of ["rollNo", "gender"]) { const v = optStrP(req.body, f); if (v !== undefined) data[f] = v || null; }
  if (await familyFieldsReady()) {
    for (const f of ["fatherName", "motherName", "address"]) { const v = optStrP(req.body, f); if (v !== undefined) data[f] = v || null; }
  }
  if (req.body?.classroomId !== undefined) {
    const cid = req.body.classroomId || null;
    if (cid) {
      const c = await prisma.classroom.findFirst({ where: { id: cid, schoolId: school.id }, select: { id: true } });
      if (!c) return res.status(400).json({ error: "CLASSROOM_NOT_IN_SCHOOL" });
    }
    data.classroomId = cid;
  }
  if (req.body?.status !== undefined && ["ACTIVE", "INACTIVE"].includes(req.body.status)) data.status = req.body.status;
  const student = await prisma.student.update({ where: { id: target.id }, data, select: await studentScalars() });
  return res.json({ student });
}));

router.delete("/platform/schools/:id/students/:studentId", asyncRoute(async (req, res) => {
  const school = await findSchool(req.params.id);
  if (!school) return res.status(404).json({ error: "SCHOOL_NOT_FOUND" });
  const target = await prisma.student.findFirst({ where: { id: req.params.studentId, schoolId: school.id }, select: { id: true } });
  if (!target) return res.status(404).json({ error: "STUDENT_NOT_FOUND" });
  // Soft remove — members wali hi policy: record rehta hai,
  // status INACTIVE ho jata hai, hisab/count se bahar.
  await prisma.student.update({ where: { id: target.id }, data: { status: "INACTIVE" } });
  return res.json({ ok: true });
}));


// Phase 28: GLOBAL platform search — one box on the owner's
// dashboard finds a school, a member (any role, any school), a
// guardian or a student across the WHOLE platform, by name, login
// email, mobile number or admission number. Phones also match on
// their digits-only form, so a number typed with spaces or a
// country code still hits.
// IMPORTANT: every query below uses an EXPLICIT Prisma `select` of
// long-existing columns only — full Student rows are never read, so
// this endpoint does NOT depend on the Phase 27 student columns
// (fatherName/motherName/address) existing in the database.
router.get("/platform/search", asyncRoute(async (req, res) => {
  const q = String(req.query.q || "").trim();
  if (q.length < 2) return res.json({ schools: [], people: [], students: [] });
  const contains = (v) => ({ contains: v, mode: "insensitive" });
  const digits = q.replace(/\D/g, "");
  const phoneTerms = [...new Set([q, digits].filter((s) => s.length >= 2))];
  const phoneOr = (field) => phoneTerms.map((t) => ({ [field]: contains(t) }));

  const [schools, memberships, students, guardians] = await Promise.all([
    prisma.school.findMany({
      where: { OR: [{ name: contains(q) }, { slug: contains(q) }] },
      select: { id: true, name: true, slug: true, status: true },
      orderBy: { name: "asc" },
      take: 20,
    }),
    prisma.schoolMembership.findMany({
      where: {
        status: { not: "INACTIVE" },
        user: { OR: [{ fullName: contains(q) }, { email: contains(q) }, ...phoneOr("phone")] },
      },
      select: {
        id: true, userId: true, role: true, schoolId: true,
        user: { select: { id: true, fullName: true, email: true, phone: true } },
        school: { select: { name: true } },
      },
      orderBy: { user: { fullName: "asc" } },
      take: 20,
    }),
    prisma.student.findMany({
      where: { OR: [{ fullName: contains(q) }, { admissionNo: contains(q) }] },
      select: {
        id: true, fullName: true, admissionNo: true, schoolId: true, status: true,
        classroom: { select: { name: true, section: true } },
        school: { select: { name: true } },
      },
      orderBy: { fullName: "asc" },
      take: 20,
    }),
    // Guardians are searched directly too: a parent who has a
    // guardian record but no login (or whose login name differs)
    // is still findable by the guardian name / mobile number.
    prisma.guardian.findMany({
      where: { OR: [{ fullName: contains(q) }, { email: contains(q) }, ...phoneOr("phone")] },
      select: {
        id: true, schoolId: true, userId: true, fullName: true, phone: true, email: true,
        school: { select: { name: true } },
      },
      orderBy: { fullName: "asc" },
      take: 20,
    }),
  ]);

  // Child labels ("Aarav Singh · 1-A") for the PARENT results — one
  // batched lookup over every matched parent login / guardian, the
  // same shape as utils/parentChildren.js but pre-Phase-27 columns.
  const childrenByKey = {}; // `${schoolId}|${userId}` -> ["Name · 1-A"]
  const childrenByGuardian = {}; // guardianId -> ["Name · 1-A"]
  const parentUserIds = [...new Set([
    ...memberships.filter((m) => m.role === "PARENT").map((m) => m.userId),
    ...guardians.map((g) => g.userId).filter(Boolean),
  ])];
  const memberGuardians = parentUserIds.length
    ? await prisma.guardian.findMany({
        where: { userId: { in: parentUserIds } },
        select: { id: true, schoolId: true, userId: true },
      })
    : [];
  const allGuardianIds = [...new Set([...memberGuardians.map((g) => g.id), ...guardians.map((g) => g.id)])];
  if (allGuardianIds.length) {
    const keyByGuardian = Object.fromEntries(memberGuardians.map((g) => [g.id, `${g.schoolId}|${g.userId}`]));
    const links = await prisma.studentGuardian.findMany({
      where: { guardianId: { in: allGuardianIds } },
      select: {
        guardianId: true,
        student: { select: { id: true, fullName: true, classroom: { select: { name: true, section: true } } } },
      },
    });
    const seen = new Set();
    for (const l of links) {
      if (!l.student || seen.has(`${l.guardianId}|${l.student.id}`)) continue;
      seen.add(`${l.guardianId}|${l.student.id}`);
      const lbl = classLabel(l.student.classroom);
      const label = lbl ? `${l.student.fullName} · ${lbl}` : l.student.fullName;
      (childrenByGuardian[l.guardianId] ||= []).push(label);
      const key = keyByGuardian[l.guardianId];
      if (key) (childrenByKey[key] ||= []).push(label);
    }
  }

  const people = memberships.map((m) => ({
    userId: m.user.id,
    membershipId: m.id,
    guardianId: null,
    fullName: m.user.fullName,
    email: m.user.email,
    phone: m.user.phone,
    role: m.role,
    schoolId: m.schoolId,
    schoolName: m.school.name,
    children: m.role === "PARENT" ? childrenByKey[`${m.schoolId}|${m.userId}`] || [] : [],
  }));
  const memberKeys = new Set(
    people.filter((p) => p.role === "PARENT" && p.userId).map((p) => `${p.schoolId}|${p.userId}`)
  );
  for (const g of guardians) {
    if (g.userId && memberKeys.has(`${g.schoolId}|${g.userId}`)) continue; // already a member result
    people.push({
      userId: g.userId || null,
      membershipId: null,
      guardianId: g.id,
      fullName: g.fullName,
      email: g.email,
      phone: g.phone,
      role: "PARENT",
      schoolId: g.schoolId,
      schoolName: g.school.name,
      children: childrenByGuardian[g.id] || [],
    });
  }
  people.sort((a, b) => a.fullName.localeCompare(b.fullName));

  return res.json({
    schools,
    people: people.slice(0, 20),
    students: students.map((s) => ({
      id: s.id,
      fullName: s.fullName,
      admissionNo: s.admissionNo,
      classLabel: classLabel(s.classroom),
      schoolId: s.schoolId,
      schoolName: s.school.name,
      status: s.status,
    })),
  });
}));

router.patch("/platform/schools/:schoolId/status", asyncRoute(async (req, res) => {
  const status = req.body?.status;
  if (!["ACTIVE", "SUSPENDED"].includes(status)) return res.status(400).json({ error: "INVALID_STATUS" });
  const school = await prisma.school.findUnique({ where: { id: req.params.schoolId } });
  if (!school) return res.status(404).json({ error: "NOT_FOUND" });
  const updated = await prisma.school.update({ where: { id: school.id }, data: { status } });
  return res.json({ school: { id: updated.id, status: updated.status } });
}));

router.post("/platform/schools/:schoolId/reset-admin-password", asyncRoute(async (req, res) => {
  const missing = requireFields(req.body, ["newPassword"]);
  if (missing) return res.status(400).json({ error: "MISSING_FIELDS", missing });
  if (String(req.body.newPassword).length < 8) return res.status(400).json({ error: "PASSWORD_TOO_SHORT" });
  const admin = await prisma.schoolMembership.findFirst({
    where: { schoolId: req.params.schoolId, role: "SCHOOL_ADMIN" },
  });
  if (!admin) return res.status(404).json({ error: "SCHOOL_ADMIN_NOT_FOUND" });
  await prisma.user.update({
    where: { id: admin.userId },
    data: { passwordHash: await hashPassword(req.body.newPassword) },
  });
  await revokeSessions(admin.userId);
  return res.json({ reset: true });
}));

// Phase 23 drill-in: every member of one school, grouped by role.
// The operator controls everyone — school admins, teachers, staff
// and parents — without needing a login inside the school.
router.get("/platform/schools/:schoolId/members", asyncRoute(async (req, res) => {
  const school = await prisma.school.findUnique({
    where: { id: req.params.schoolId },
    select: { id: true, name: true, slug: true, status: true },
  });
  if (!school) return res.status(404).json({ error: "NOT_FOUND" });
  const memberships = await prisma.schoolMembership.findMany({
    where: { schoolId: school.id, status: { not: "INACTIVE" } },
    include: { user: { select: { id: true, email: true, phone: true, fullName: true, isActive: true } } },
    orderBy: { createdAt: "asc" },
  });
  // Parents: WHICH children each parent login is linked to (names +
  // class labels), not just a count — resolved in one batched lookup
  // up front (utils/parentChildren.js); no transaction is involved.
  const parentUserIds = memberships.filter((m) => m.role === "PARENT").map((m) => m.userId);
  const childrenByUser = await childrenByParentUser(school.id, parentUserIds);
  const members = { SCHOOL_ADMIN: [], PRINCIPAL: [], TEACHER: [], STAFF: [], PARENT: [] };
  for (const m of memberships) {
    (members[m.role] ||= []).push({
      membershipId: m.id,
      userId: m.userId,
      role: m.role,
      fullName: m.user.fullName,
      email: m.user.email,
      phone: m.user.phone,
      status: m.status,
      isActive: m.user.isActive,
      ...(m.role === "PARENT"
        ? { childrenCount: (childrenByUser[m.userId] || []).length, children: childrenByUser[m.userId] || [] }
        : {}),
    });
  }
  const [students, classes] = await Promise.all([
    prisma.student.count({ where: { schoolId: school.id, status: "ACTIVE" } }),
    prisma.classroom.count({ where: { schoolId: school.id } }),
  ]);
  const removed = await removedMembers(school.id);
  return res.json({ school: { ...school, students, classes }, members, total: memberships.length, removed });
}));

// Phase 23: the operator ADDS members to a school directly — the
// same find-or-create-user + membership + parent-guardian-link logic
// as POST /schools/:id/users, minus the in-school permission gate.
const MEMBER_ROLES = ["SCHOOL_ADMIN", "PRINCIPAL", "TEACHER", "STAFF", "PARENT"];
router.post("/platform/schools/:schoolId/members", asyncRoute(async (req, res) => {
  const school = await prisma.school.findUnique({ where: { id: req.params.schoolId }, select: { id: true } });
  if (!school) return res.status(404).json({ error: "NOT_FOUND" });
  const missing = requireFields(req.body, ["email", "fullName", "role"]);
  if (missing) return res.status(400).json({ error: "MISSING_FIELDS", missing });
  if (!MEMBER_ROLES.includes(req.body.role)) return res.status(400).json({ error: "INVALID_ROLE" });
  // Phase 58 (audit M6): email lowercase — login bhi lowercase dhundta hai.
  const memberEmail = String(req.body.email || "").trim().toLowerCase();
  let user = await prisma.user.findUnique({ where: { email: memberEmail } });
  if (!user) {
    if (!req.body.password) return res.status(400).json({ error: "PASSWORD_REQUIRED_FOR_NEW_USER" });
    if (String(req.body.password).length < 8) return res.status(400).json({ error: "PASSWORD_TOO_SHORT" });
    user = await prisma.user.create({
      data: {
        email: memberEmail,
        phone: req.body.phone,
        fullName: req.body.fullName,
        passwordHash: await hashPassword(req.body.password),
      },
    });
  }
  const existing = await prisma.schoolMembership.findFirst({
    where: { schoolId: school.id, userId: user.id },
    select: { id: true },
  });
  if (existing) return res.status(400).json({ error: "ALREADY_A_MEMBER" });
  const membership = await prisma.schoolMembership.create({
    data: { schoolId: school.id, userId: user.id, role: req.body.role },
  });
  let guardiansLinked = 0;
  if (req.body.role === "PARENT" && req.body.guardianPhone) {
    const phone = normalizePhone(req.body.guardianPhone);
    if (phone) {
      const guardians = await prisma.guardian.findMany({ where: { schoolId: school.id } });
      for (const g of guardians) {
        if (normalizePhone(g.phone) === phone && g.userId !== user.id) {
          await prisma.guardian.update({ where: { id: g.id }, data: { userId: user.id } });
          guardiansLinked += 1;
        }
      }
    }
  }
  return res.status(201).json({ userId: user.id, membership, guardiansLinked });
}));

// Phase 23: the operator EDITS a member — name / login email /
// phone on the user record, membership status on the membership.
// The login-profile fields are validated BEFORE anything is saved
// (a rejected edit changes nothing): name must be non-empty, the
// login email must be well-formed, and an email owned by another
// user is a 409 conflict. Changing the login email is a credential
// change — like a password reset, the member's sessions are revoked
// so they sign in fresh with the new email.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
router.patch("/platform/schools/:schoolId/members/:membershipId", asyncRoute(async (req, res) => {
  const membership = await prisma.schoolMembership.findFirst({
    where: { id: req.params.membershipId, schoolId: req.params.schoolId },
  });
  if (!membership) return res.status(404).json({ error: "MEMBER_NOT_FOUND" });
  const { fullName, email, phone, status } = req.body || {};
  const userData = {};
  if (fullName !== undefined) {
    const name = String(fullName).trim();
    if (!name) return res.status(400).json({ error: "FULL_NAME_REQUIRED" });
    userData.fullName = name;
  }
  if (phone !== undefined) userData.phone = phone || null;
  let emailChanged = false;
  if (email !== undefined) {
    const newEmail = String(email || "").trim();
    if (!EMAIL_RE.test(newEmail)) return res.status(400).json({ error: "INVALID_EMAIL" });
    const current = await prisma.user.findUnique({ where: { id: membership.userId }, select: { email: true } });
    if (newEmail !== current?.email) {
      const taken = await prisma.user.findUnique({ where: { email: newEmail } });
      if (taken) return res.status(409).json({ error: "EMAIL_ALREADY_IN_USE" });
      userData.email = newEmail;
      emailChanged = true;
    }
  }
  if (status !== undefined) {
    if (!["ACTIVE", "SUSPENDED"].includes(status)) return res.status(400).json({ error: "STATUS_MUST_BE_ACTIVE_OR_SUSPENDED" });
    await prisma.schoolMembership.update({ where: { id: membership.id }, data: { status } });
  }
  if (Object.keys(userData).length) {
    await prisma.user.update({ where: { id: membership.userId }, data: userData });
  }
  if (emailChanged) await revokeSessions(membership.userId);
  const fresh = await prisma.schoolMembership.findUnique({
    where: { id: membership.id },
    include: { user: { select: { id: true, email: true, phone: true, fullName: true, isActive: true } } },
  });
  return res.json({ member: {
    membershipId: fresh.id, userId: fresh.userId, role: fresh.role, status: fresh.status,
    fullName: fresh.user.fullName, email: fresh.user.email, phone: fresh.user.phone, isActive: fresh.user.isActive,
  } });
}));

// Phase 23: the operator REMOVES a member from a school — always a
// recorded soft removal (reason required; see utils/memberRemoval).
router.delete("/platform/schools/:schoolId/members/:membershipId", asyncRoute(async (req, res) => {
  const parsed = parseRemoval(req.body);
  if (parsed.error) return res.status(400).json({ error: parsed.error });
  const membership = await prisma.schoolMembership.findFirst({
    where: { id: req.params.membershipId, schoolId: req.params.schoolId },
    select: { id: true, userId: true, role: true },
  });
  if (!membership) return res.status(404).json({ error: "MEMBER_NOT_FOUND" });
  const { userDeactivated } = await softRemoveMember({
    schoolId: req.params.schoolId, membership, actorUserId: req.user.id,
    reason: parsed.reason, note: parsed.note,
  });
  return res.json({ removed: true, reason: parsed.reason, userDeactivated, role: membership.role });
}));

// Phase 23: the operator can reset ANY member's password (teacher,
// parent, staff — not only the school admin), same pattern as the
// school-admin reset above.
router.post("/platform/schools/:schoolId/members/:membershipId/reset-password", asyncRoute(async (req, res) => {
  const missing = requireFields(req.body, ["newPassword"]);
  if (missing) return res.status(400).json({ error: "MISSING_FIELDS", missing });
  if (String(req.body.newPassword).length < 8) return res.status(400).json({ error: "PASSWORD_TOO_SHORT" });
  const membership = await prisma.schoolMembership.findFirst({
    where: { id: req.params.membershipId, schoolId: req.params.schoolId },
    select: { id: true, userId: true, role: true },
  });
  if (!membership) return res.status(404).json({ error: "MEMBER_NOT_FOUND" });
  await prisma.user.update({
    where: { id: membership.userId },
    data: { passwordHash: await hashPassword(req.body.newPassword) },
  });
  await revokeSessions(membership.userId);
  return res.json({ reset: true, role: membership.role });
}));

// Phase 66: owner ke liye school ka REGISTER SUMMARY — class-wise
// kitne baccho ki fees / exam-fee baaki hai aur kitno ko card /
// tie / belt / cap / bag nahi mila. Owner sirf dekhta hai; tick
// school admin / teacher lagata hai.
router.get("/platform/schools/:schoolId/register-summary", requirePlatform, asyncRoute(async (req, res) => {
  const schoolId = req.params.schoolId;
  const school = await prisma.school.findUnique({ where: { id: schoolId }, select: { id: true } });
  if (!school) return res.status(404).json({ error: "SCHOOL_NOT_FOUND" });
  const students = await prisma.student.findMany({
    where: { schoolId, status: "ACTIVE" },
    select: { id: true, classroom: { select: { name: true, section: true } } },
  });
  const ids = students.map((s) => s.id);
  const [fees, kit] = await Promise.all([feeRollups(schoolId, ids), kitMap(ids)]);
  const byClass = new Map();
  for (const s of students) {
    const label = classLabel(s.classroom);
    let c = byClass.get(label);
    if (!c) {
      c = { classLabel: label, students: 0, feesDue: 0, examDue: 0, cardPending: 0, tiePending: 0, beltPending: 0, capPending: 0, bagPending: 0, booksPending: 0, dressPending: 0 };
      byClass.set(label, c);
    }
    c.students += 1;
    const f = fees.get(s.id);
    if (f && (f.status === "DUE" || f.status === "PARTIAL")) c.feesDue += 1;
    if (f && (f.examStatus === "DUE" || f.examStatus === "PARTIAL")) c.examDue += 1;
    if (kit) {
      const k = kit.get(s.id);
      if (!k?.idCard) c.cardPending += 1;
      if (!k?.tie) c.tiePending += 1;
      if (!k?.belt) c.beltPending += 1;
      if (!k?.cap) c.capPending += 1;
      if (!k?.bag) c.bagPending += 1;
      if (!k?.books) c.booksPending += 1;
      if (!k?.dress) c.dressPending += 1;
    }
  }
  const classes = [...byClass.values()].sort((a, b) =>
    a.classLabel.localeCompare(b.classLabel, undefined, { numeric: true }));
  return res.json({ kitReady: kit !== null, classes });
}));

// Phase 91: owner panel bina ID switch — attendance register,
// fees detail aur student full record, sab READ-ONLY. Owner sirf
// dekhta hai; edit school admin ka hi kaam rehta hai. View-as
// ab bhi hai, bas zaroori nahi raha.
router.get("/platform/schools/:schoolId/attendance", requirePlatform, asyncRoute(async (req, res) => {
  const schoolId = req.params.schoolId;
  const school = await prisma.school.findUnique({ where: { id: schoolId }, select: { id: true, timezone: true } });
  if (!school) return res.status(404).json({ error: "SCHOOL_NOT_FOUND" });
  const dateStr = /^\d{4}-\d{2}-\d{2}$/.test(req.query.date || "")
    ? req.query.date
    : localParts(new Date(), school.timezone || "Asia/Kolkata").dateStr;
  const localDate = dateOnly(dateStr);
  const [students, rows, staffRows] = await Promise.all([
    prisma.student.findMany({
      where: { schoolId, status: "ACTIVE" },
      select: { id: true, fullName: true, admissionNo: true, classroom: { select: { name: true, section: true } } },
    }),
    prisma.studentAttendance.findMany({
      where: { schoolId, localDate },
      select: { studentId: true, status: true, entryAt: true, exitAt: true, isLate: true, isEarlyExit: true },
    }),
    prisma.staffAttendance.findMany({
      where: { schoolId, localDate },
      select: {
        status: true, checkInAt: true, checkOutAt: true, isLate: true,
        teacherProfile: { select: { displayName: true } },
      },
    }),
  ]);
  const byStudent = new Map(rows.map((r) => [r.studentId, r]));
  const out = students.map((s) => {
    const r = byStudent.get(s.id);
    return {
      id: s.id, fullName: s.fullName, admissionNo: s.admissionNo,
      classLabel: classLabel(s.classroom),
      status: r?.status || null, entryAt: r?.entryAt || null, exitAt: r?.exitAt || null,
      isLate: r?.isLate || false, isEarlyExit: r?.isEarlyExit || false,
    };
  }).sort((a, b) =>
    String(a.classLabel).localeCompare(String(b.classLabel), undefined, { numeric: true }) ||
    a.fullName.localeCompare(b.fullName));
  const summary = { total: out.length, present: 0, late: 0, absent: 0, onLeave: 0, halfDay: 0, unmarked: 0 };
  for (const r of out) {
    if (!r.status) summary.unmarked += 1;
    else if (r.status === "PRESENT") summary.present += 1;
    else if (r.status === "LATE") summary.late += 1;
    else if (r.status === "ABSENT") summary.absent += 1;
    else if (r.status === "ON_LEAVE") summary.onLeave += 1;
    else if (r.status === "HALF_DAY") summary.halfDay += 1;
  }
  return res.json({
    date: dateStr, summary, students: out,
    staff: staffRows.map((r) => ({
      name: r.teacherProfile?.displayName || "—", status: r.status,
      checkInAt: r.checkInAt, checkOutAt: r.checkOutAt, isLate: r.isLate,
    })),
  });
}));

async function ownerFeesDetail(schoolId) {
  const students = await prisma.student.findMany({
    where: { schoolId, status: "ACTIVE" },
    select: { id: true, fullName: true, admissionNo: true, classroom: { select: { name: true, section: true } } },
  });
  const ids = students.map((s) => s.id);
  const invoices = ids.length ? await prisma.feeInvoice.findMany({
    where: { schoolId, studentId: { in: ids }, status: { not: "WAIVED" } },
    select: { id: true, studentId: true, totalPaise: true },
  }) : [];
  const payments = invoices.length ? await prisma.feePayment.findMany({
    where: { schoolId, invoiceId: { in: invoices.map((i) => i.id) } },
    select: { studentId: true, amountPaise: true, method: true, receiptNo: true, createdAt: true },
    orderBy: { createdAt: "desc" },
  }) : [];
  const billed = new Map(), paid = new Map(), lastPay = new Map();
  for (const inv of invoices) billed.set(inv.studentId, (billed.get(inv.studentId) || 0) + inv.totalPaise);
  for (const p of payments) {
    paid.set(p.studentId, (paid.get(p.studentId) || 0) + p.amountPaise);
    if (!lastPay.has(p.studentId)) lastPay.set(p.studentId, p);
  }
  return students.map((s) => {
    const b = billed.get(s.id) || 0;
    const p = Math.min(paid.get(s.id) || 0, b);
    const lp = lastPay.get(s.id);
    return {
      id: s.id, fullName: s.fullName, admissionNo: s.admissionNo,
      classLabel: classLabel(s.classroom),
      billedPaise: b, paidPaise: p, balancePaise: b - p,
      status: b <= 0 ? "NONE" : p >= b ? "PAID" : p > 0 ? "PARTIAL" : "DUE",
      lastPayment: lp ? { amountPaise: lp.amountPaise, method: lp.method, receiptNo: lp.receiptNo, at: lp.createdAt } : null,
    };
  }).sort((a, b) =>
    String(a.classLabel).localeCompare(String(b.classLabel), undefined, { numeric: true }) ||
    a.fullName.localeCompare(b.fullName));
}

router.get("/platform/schools/:schoolId/fees-detail", requirePlatform, asyncRoute(async (req, res) => {
  const schoolId = req.params.schoolId;
  const school = await prisma.school.findUnique({ where: { id: schoolId }, select: { id: true } });
  if (!school) return res.status(404).json({ error: "SCHOOL_NOT_FOUND" });
  const rows = await ownerFeesDetail(schoolId);
  const totals = rows.reduce((t, r) => ({
    billedPaise: t.billedPaise + r.billedPaise,
    paidPaise: t.paidPaise + r.paidPaise,
    balancePaise: t.balancePaise + r.balancePaise,
    dueStudents: t.dueStudents + (r.balancePaise > 0 ? 1 : 0),
  }), { billedPaise: 0, paidPaise: 0, balancePaise: 0, dueStudents: 0 });
  return res.json({ totals, students: rows });
}));

router.get("/platform/schools/:schoolId/students/:studentId/record", requirePlatform, asyncRoute(async (req, res) => {
  const { schoolId, studentId } = req.params;
  const student = await prisma.student.findFirst({
    where: { id: studentId, schoolId },
    select: {
      id: true, fullName: true, admissionNo: true, status: true, dateOfBirth: true, gender: true,
      classroom: { select: { name: true, section: true } },
      guardianLinks: {
        include: { guardian: { select: { fullName: true, phone: true, relationship: true } } },
        orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
      },
    },
  });
  if (!student) return res.status(404).json({ error: "STUDENT_NOT_FOUND" });
  const [att, card, feesRows] = await Promise.all([
    prisma.studentAttendance.findMany({
      where: { schoolId, studentId },
      select: { localDate: true, status: true, entryAt: true, exitAt: true },
      orderBy: { localDate: "desc" },
    }),
    prisma.cardCredential.findFirst({
      where: { schoolId, studentId, kind: "NFC", status: "ACTIVE" },
      select: { uidLast4: true, issuedAt: true, lastUsedAt: true },
      orderBy: { issuedAt: "desc" },
    }),
    ownerFeesDetail(schoolId),
  ]);
  const counts = { marked: att.length, present: 0, late: 0, absent: 0, onLeave: 0, halfDay: 0 };
  for (const r of att) {
    if (r.status === "PRESENT") counts.present += 1;
    else if (r.status === "LATE") counts.late += 1;
    else if (r.status === "ABSENT") counts.absent += 1;
    else if (r.status === "ON_LEAVE") counts.onLeave += 1;
    else if (r.status === "HALF_DAY") counts.halfDay += 1;
  }
  const attended = counts.present + counts.late + counts.halfDay;
  const fees = feesRows.find((f) => f.id === studentId) || null;
  const { guardianLinks, classroom, ...basic } = student;
  return res.json({
    student: { ...basic, classLabel: classLabel(classroom) },
    guardians: guardianLinks.map((g) => ({
      name: g.guardian.fullName, phone: g.guardian.phone,
      relationship: g.guardian.relationship || g.relation || null, isPrimary: g.isPrimary,
    })),
    card: card ? { linked: true, last4: card.uidLast4, issuedAt: card.issuedAt, lastUsedAt: card.lastUsedAt } : { linked: false },
    attendance: {
      ...counts,
      percentage: counts.marked ? Math.round((attended / counts.marked) * 100) : null,
      recent: att.slice(0, 10).map((r) => ({
        localDate: String(r.localDate).slice(0, 10), status: r.status, entryAt: r.entryAt, exitAt: r.exitAt,
      })),
    },
    fees: fees ? {
      billedPaise: fees.billedPaise, paidPaise: fees.paidPaise, balancePaise: fees.balancePaise,
      status: fees.status, lastPayment: fees.lastPayment,
    } : null,
  });
}));

// Phase 64: owner kisi member ke account me "View as" karke ghus
// sakta hai — koi teacher/parent atak jaye to unki asal screen
// dekhkar madad karne ke liye (shakir ki ask). Ye nakli login
// NAHI hai: bilkul asal login wala hi session banta hai
// (issueSession + signAccessToken, wahi helpers), membership
// ACTIVE aur user active hona zaroori hai, aur har view-as
// AuditLog me darj hota hai (kaun, kiske account me, kab) —
// chhupa hua rasta bilkul nahi.
router.post("/platform/schools/:schoolId/members/:membershipId/view-as", asyncRoute(async (req, res) => {
  const membership = await prisma.schoolMembership.findFirst({
    where: { id: req.params.membershipId, schoolId: req.params.schoolId },
    include: { user: true },
  });
  if (!membership) return res.status(404).json({ error: "MEMBER_NOT_FOUND" });
  if (membership.status !== "ACTIVE" || !membership.user.isActive) {
    return res.status(400).json({ error: "MEMBER_NOT_ACTIVE" });
  }
  const user = membership.user;
  const [{ refreshToken, sessionId }, memberships] = await Promise.all([
    issueSession(req, user),
    prisma.schoolMembership.findMany({
      where: { userId: user.id, status: "ACTIVE" },
      select: { id: true, schoolId: true, role: true },
    }),
  ]);
  await prisma.auditLog.create({
    data: {
      schoolId: req.params.schoolId,
      actorUserId: req.user.id,
      action: "OWNER_VIEW_AS",
      entityType: "SchoolMembership",
      entityId: membership.id,
      metadata: { targetUserId: user.id, targetName: user.fullName, role: membership.role },
      ipAddress: req.ip,
    },
  });
  return res.json({
    accessToken: signAccessToken(user, sessionId),
    refreshToken,
    user: publicUser(user),
    memberships,
    viewAs: { schoolId: req.params.schoolId, role: membership.role },
  });
}));

// Phase 29 WS2: platform-wide activity log (operator only — the
// router-level requirePlatform guard above covers this route).
// Optional ?schoolId= and ?action= filters, ?page=&pageSize=
// (default 25, cap 100), latest first. Rows with no schoolId
// (platform-level actions) are included with schoolName null.
// Item shape is shared with the school-scoped endpoint via
// utils/activity.js — everything the UI needs in one call.
router.get("/platform/activity", asyncRoute(async (req, res) => {
  const { page, pageSize } = parsePagination(req.query);
  const where = {};
  if (req.query.schoolId) where.schoolId = String(req.query.schoolId);
  if (req.query.action) where.action = String(req.query.action);
  const result = await fetchActivityPage({ where, page, pageSize });
  return res.json(result);
}));

// Phase 67: owner ka SUPPORT INBOX — sab schools ke tickets ek
// jagah (ab tak ticket sirf usi school ke andar dikhta tha, owner
// ko kuch pata nahi chalta tha). Owner sirf padhta hai; jawab
// school/teacher deta hai (ya owner View-as se jaakar dekhta hai).
router.get("/platform/support-tickets", asyncRoute(async (req, res) => {
  const { page, pageSize } = parsePagination(req.query);
  const where = {};
  if (req.query.schoolId) where.schoolId = String(req.query.schoolId);
  if (req.query.status) where.status = String(req.query.status);
  const countWhere = req.query.schoolId ? { schoolId: String(req.query.schoolId) } : {};
  const [total, rows, counts] = await Promise.all([
    prisma.supportTicket.count({ where }),
    prisma.supportTicket.findMany({
      where, orderBy: { updatedAt: "desc" },
      skip: (page - 1) * pageSize, take: pageSize,
      include: {
        school: { select: { name: true } },
        ticketMessages: { orderBy: { createdAt: "desc" }, take: 1, select: { body: true } },
      },
    }),
    prisma.supportTicket.groupBy({ by: ["status"], where: countWhere, _count: { _all: true } }),
  ]);
  const studentIds = [...new Set(rows.map((t) => t.studentId).filter(Boolean))];
  const students = studentIds.length
    ? await prisma.student.findMany({
        where: { id: { in: studentIds } },
        select: { id: true, fullName: true, classroom: { select: { name: true, section: true } } },
      })
    : [];
  const stuOf = Object.fromEntries(students.map((s) => [s.id, s]));
  const userIds = [...new Set(rows.map((t) => t.raisedByUserId))];
  const users = userIds.length
    ? await prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true, fullName: true } })
    : [];
  const nameOf = Object.fromEntries(users.map((u) => [u.id, u.fullName]));
  return res.json({
    page, pageSize, total, totalPages: Math.max(1, Math.ceil(total / pageSize)),
    counts: Object.fromEntries(counts.map((c) => [c.status, c._count._all])),
    items: rows.map((t) => ({
      id: t.id, ticketNo: t.ticketNo, subject: t.subject, category: t.category,
      audience: t.audience, status: t.status, createdAt: t.createdAt, updatedAt: t.updatedAt,
      schoolId: t.schoolId, schoolName: t.school?.name || "—",
      studentName: t.studentId ? stuOf[t.studentId]?.fullName || null : null,
      classLabel: t.studentId && stuOf[t.studentId] ? classLabel(stuOf[t.studentId].classroom) : null,
      raisedByName: nameOf[t.raisedByUserId] || "—",
      lastMessage: t.ticketMessages[0]?.body || null,
    })),
  });
}));

router.get("/platform/support-tickets/:id", asyncRoute(async (req, res) => {
  const t = await prisma.supportTicket.findUnique({
    where: { id: req.params.id },
    include: {
      school: { select: { name: true } },
      ticketMessages: { orderBy: { createdAt: "asc" } },
    },
  });
  if (!t) return res.status(404).json({ error: "TICKET_NOT_FOUND" });
  return res.json({
    ticket: {
      id: t.id, ticketNo: t.ticketNo, subject: t.subject, category: t.category,
      audience: t.audience, status: t.status, createdAt: t.createdAt,
      schoolName: t.school?.name || "—",
    },
    messages: t.ticketMessages.map((m) => ({
      id: m.id, body: m.body, authorName: m.authorName, isStaff: m.isStaff, createdAt: m.createdAt,
    })),
  });
}));

// Phase 29 WS3: owner dashboard "Aaj ki halat" — TODAY's attendance
// per school. Operator only (router-level guard above). "Today" is
// the current calendar date IN EACH SCHOOL'S timezone
// (localParts + dateOnly — the exact same localDate convention as
// the roll-call / on-campus / analytics code). Definitions match
// src/routes/analytics.js: a LATE student was still present, so
// present = PRESENT + LATE, marked = every StudentAttendance row
// for that localDate, and pctPresent = present/marked. Phase-27
// guard: NO full Student rows are ever selected — only a status
// groupBy on StudentAttendance plus prisma.student.count (a count
// selects no columns). Each school aggregates inside its own
// try/catch: a failing school comes back with zeros + error:true
// and never 500s the whole endpoint.
router.get("/platform/today", asyncRoute(async (req, res) => {
  const schools = await prisma.school.findMany({
    select: { id: true, name: true, slug: true, timezone: true, status: true },
    orderBy: { createdAt: "asc" },
  });
  const out = [];
  for (const s of schools) {
    try {
      const dateStr = localParts(new Date(), s.timezone || "Asia/Kolkata").dateStr;
      const localDate = dateOnly(dateStr);
      const grouped = await prisma.studentAttendance.groupBy({
        by: ["status"],
        where: { schoolId: s.id, localDate },
        _count: { _all: true },
      });
      const byStatus = { PRESENT: 0, LATE: 0, ABSENT: 0, ON_LEAVE: 0, HALF_DAY: 0 };
      let marked = 0;
      for (const g of grouped) {
        const n = g._count?._all || 0;
        marked += n;
        if (byStatus[g.status] !== undefined) byStatus[g.status] = n;
      }
      const present = byStatus.PRESENT + byStatus.LATE;
      const totalStudents = await prisma.student.count({ where: { schoolId: s.id, status: "ACTIVE" } });
      out.push({
        schoolId: s.id, schoolName: s.name, slug: s.slug, status: s.status,
        timezone: s.timezone, date: dateStr,
        present, late: byStatus.LATE, absent: byStatus.ABSENT,
        onLeave: byStatus.ON_LEAVE, halfDay: byStatus.HALF_DAY,
        byStatus, marked, totalStudents,
        pctPresent: marked ? Math.round((present / marked) * 100) : 0,
        error: false,
      });
    } catch (e) {
      console.error("platform/today school aggregate failed:", s.id, e?.message || e);
      out.push({
        schoolId: s.id, schoolName: s.name, slug: s.slug, status: s.status,
        timezone: s.timezone, date: null,
        present: 0, late: 0, absent: 0, onLeave: 0, halfDay: 0,
        byStatus: { PRESENT: 0, LATE: 0, ABSENT: 0, ON_LEAVE: 0, HALF_DAY: 0 },
        marked: 0, totalStudents: 0, pctPresent: 0, error: true,
      });
    }
  }
  return res.json({ schools: out, generatedAt: new Date().toISOString() });
}));

// Phase 29 WS3: owner dashboard "Fees stuck" — per school, the
// invoices still owed and how much. Operator only. Definitions
// follow src/routes/fees.js exactly (do not invent new ones):
// FeeInvoiceStatus is UNPAID | PARTIAL | PAID | WAIVED (there is
// NO stored OVERDUE status) — an invoice is still owed while it
// is UNPAID or PARTIAL, its balance is totalPaise minus the sum
// of its FeePayments, and it is OVERDUE when it is still owed and
// its dueDate is before today, compared exactly like the fees
// summary endpoint does (dueDate date-string < today's UTC
// date-string). Amounts stay integer paise end-to-end; the UI
// formats ₹ (paise/100, en-IN). Per-school try/catch, same rule
// as /platform/today: one bad school returns zeros + error:true.
router.get("/platform/fees-summary", asyncRoute(async (req, res) => {
  const schools = await prisma.school.findMany({
    select: { id: true, name: true, slug: true, status: true },
    orderBy: { createdAt: "asc" },
  });
  const today = new Date().toISOString().slice(0, 10);
  const out = [];
  for (const s of schools) {
    try {
      const invoices = await prisma.feeInvoice.findMany({
        where: { schoolId: s.id, status: { in: ["UNPAID", "PARTIAL"] } },
        select: { id: true, totalPaise: true, dueDate: true, status: true },
        orderBy: { dueDate: "asc" },
      });
      let paidOf = {};
      if (invoices.length) {
        const paidRows = await prisma.feePayment.groupBy({
          by: ["invoiceId"],
          where: { schoolId: s.id, invoiceId: { in: invoices.map((i) => i.id) } },
          _sum: { amountPaise: true },
        });
        paidOf = Object.fromEntries(paidRows.map((r) => [r.invoiceId, r._sum.amountPaise || 0]));
      }
      let totalDuePaise = 0;
      let overdueDuePaise = 0;
      let overdueCount = 0;
      for (const inv of invoices) {
        const balance = inv.totalPaise - (paidOf[inv.id] || 0);
        totalDuePaise += balance;
        if (inv.dueDate.toISOString().slice(0, 10) < today) {
          overdueCount += 1;
          overdueDuePaise += balance;
        }
      }
      out.push({
        schoolId: s.id, schoolName: s.name, slug: s.slug, status: s.status,
        unpaidCount: invoices.length, overdueCount,
        totalDuePaise, overdueDuePaise, error: false,
      });
    } catch (e) {
      console.error("platform/fees-summary school aggregate failed:", s.id, e?.message || e);
      out.push({
        schoolId: s.id, schoolName: s.name, slug: s.slug, status: s.status,
        unpaidCount: 0, overdueCount: 0, totalDuePaise: 0, overdueDuePaise: 0, error: true,
      });
    }
  }
  const totals = out.reduce(
    (a, r) => ({
      unpaidCount: a.unpaidCount + r.unpaidCount,
      overdueCount: a.overdueCount + r.overdueCount,
      totalDuePaise: a.totalDuePaise + r.totalDuePaise,
      overdueDuePaise: a.overdueDuePaise + r.overdueDuePaise,
    }),
    { unpaidCount: 0, overdueCount: 0, totalDuePaise: 0, overdueDuePaise: 0 }
  );
  return res.json({ schools: out, totals, generatedAt: new Date().toISOString() });
}));

// Phase 29 WS8: owner billing — the plans the operator sells to
// schools (PlatformPlan) and each school's subscription
// (SchoolSubscription). Operator only (router-level requirePlatform
// guard above). GRACEFUL SETUP RULE: the billing tables are created
// by docs/PENDING-LIVE-SQL.sql, which the owner runs ONCE by hand —
// until then EVERY billing handler answers HTTP 200
// { setupRequired: true, plans: [], schools: [] } instead of a 500,
// so the console can show a clean "not set up yet" notice.
const BILLING_SETUP = { setupRequired: true, plans: [], schools: [] };
function isBillingSetupError(e) {
  if (!e) return false;
  if (e.code === "P2021" || e.code === "P2022") return true; // table / column does not exist
  const msg = String(e.message || e);
  return /does not exist/i.test(msg) && /(PlatformPlan|SchoolSubscription|relation|table)/i.test(msg);
}
function billingSetupOrThrow(e, res) {
  if (isBillingSetupError(e)) {
    res.json(BILLING_SETUP);
    return true;
  }
  return false;
}

const DEFAULT_PLANS = [
  { name: "Trial", pricePaise: 0, periodMonths: 1, features: "Free trial" },
  { name: "Yearly", pricePaise: 999900, periodMonths: 12, features: null },
  { name: "Lifetime", pricePaise: 4999900, periodMonths: 120, features: null },
];

// Lazy seed + full billing snapshot. The current subscription per
// school is its LATEST one (by creation); its reported status is
// computed — a stored CANCELLED stays CANCELLED, a stored ACTIVE
// whose endsAt has passed reports EXPIRED.
async function billingSnapshot() {
  let plans = await prisma.platformPlan.findMany({ orderBy: { createdAt: "asc" } });
  if (!plans.length) {
    for (const p of DEFAULT_PLANS) await prisma.platformPlan.create({ data: p });
    plans = await prisma.platformPlan.findMany({ orderBy: { createdAt: "asc" } });
  }
  const schools = await prisma.school.findMany({
    select: { id: true, name: true, slug: true, status: true },
    orderBy: { createdAt: "asc" },
  });
  const subs = await prisma.schoolSubscription.findMany({
    orderBy: { createdAt: "desc" },
    include: { plan: { select: { name: true } } },
  });
  const now = new Date();
  const currentBySchool = {};
  for (const sub of subs) {
    if (currentBySchool[sub.schoolId]) continue; // latest first — first hit wins
    const computed =
      sub.status === "CANCELLED" ? "CANCELLED" : sub.endsAt < now ? "EXPIRED" : "ACTIVE";
    currentBySchool[sub.schoolId] = {
      id: sub.id,
      planId: sub.planId,
      planName: sub.plan?.name || null,
      status: computed,
      startsAt: sub.startsAt,
      endsAt: sub.endsAt,
      daysLeft: Math.max(0, Math.ceil((sub.endsAt - now) / 86400000)),
      amountPaise: sub.amountPaise,
      paymentNote: sub.paymentNote,
    };
  }
  return {
    setupRequired: false,
    plans: plans.map((p) => ({
      id: p.id, name: p.name, pricePaise: p.pricePaise, periodMonths: p.periodMonths,
      features: p.features, isActive: p.isActive, createdAt: p.createdAt, updatedAt: p.updatedAt,
    })),
    schools: schools.map((s) => ({
      schoolId: s.id, name: s.name, slug: s.slug, status: s.status,
      subscription: currentBySchool[s.id] || null,
    })),
  };
}

router.get("/platform/billing", asyncRoute(async (req, res) => {
  try {
    return res.json(await billingSnapshot());
  } catch (e) {
    if (billingSetupOrThrow(e, res)) return;
    throw e;
  }
}));

router.post("/platform/billing/plans", asyncRoute(async (req, res) => {
  try {
    const name = String(req.body?.name || "").trim();
    const pricePaise = Number(req.body?.pricePaise);
    const periodMonths = Number(req.body?.periodMonths);
    if (!name) return res.status(400).json({ error: "NAME_REQUIRED" });
    if (!Number.isInteger(pricePaise) || pricePaise < 0) return res.status(400).json({ error: "INVALID_PRICE" });
    if (!Number.isInteger(periodMonths) || periodMonths < 1) return res.status(400).json({ error: "INVALID_PERIOD" });
    const plan = await prisma.platformPlan.create({
      data: {
        name, pricePaise, periodMonths,
        features: req.body?.features ? String(req.body.features) : null,
      },
    });
    return res.status(201).json({ plan });
  } catch (e) {
    if (billingSetupOrThrow(e, res)) return;
    throw e;
  }
}));

router.patch("/platform/billing/plans/:id", asyncRoute(async (req, res) => {
  try {
    const data = {};
    if (req.body?.name !== undefined) {
      const name = String(req.body.name).trim();
      if (!name) return res.status(400).json({ error: "NAME_REQUIRED" });
      data.name = name;
    }
    if (req.body?.pricePaise !== undefined) {
      const v = Number(req.body.pricePaise);
      if (!Number.isInteger(v) || v < 0) return res.status(400).json({ error: "INVALID_PRICE" });
      data.pricePaise = v;
    }
    if (req.body?.periodMonths !== undefined) {
      const v = Number(req.body.periodMonths);
      if (!Number.isInteger(v) || v < 1) return res.status(400).json({ error: "INVALID_PERIOD" });
      data.periodMonths = v;
    }
    if (req.body?.features !== undefined) data.features = req.body.features ? String(req.body.features) : null;
    if (req.body?.isActive !== undefined) data.isActive = Boolean(req.body.isActive);
    if (!Object.keys(data).length) return res.status(400).json({ error: "NOTHING_TO_UPDATE" });
    const existing = await prisma.platformPlan.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: "PLAN_NOT_FOUND" });
    const plan = await prisma.platformPlan.update({ where: { id: existing.id }, data });
    return res.json({ plan });
  } catch (e) {
    if (billingSetupOrThrow(e, res)) return;
    throw e;
  }
}));

// Assign (or renew) a plan to a school. RENEW = REPLACE: if the
// school already has an ACTIVE, not-yet-expired subscription, the
// old one is marked CANCELLED first and the new one takes over from
// startsAt (default now) for plan.periodMonths months. Lookups all
// happen BEFORE any write and there is no $transaction here — the
// live pooler runs connection_limit=1 (Phase 20 rule).
router.post("/platform/billing/subscriptions", asyncRoute(async (req, res) => {
  try {
    const missing = requireFields(req.body, ["schoolId", "planId"]);
    if (missing) return res.status(400).json({ error: "MISSING_FIELDS", missing });
    const school = await prisma.school.findUnique({
      where: { id: String(req.body.schoolId) },
      select: { id: true },
    });
    if (!school) return res.status(404).json({ error: "SCHOOL_NOT_FOUND" });
    const plan = await prisma.platformPlan.findUnique({ where: { id: String(req.body.planId) } });
    if (!plan) return res.status(404).json({ error: "PLAN_NOT_FOUND" });
    const startsAt = req.body.startsAt ? new Date(req.body.startsAt) : new Date();
    if (Number.isNaN(startsAt.getTime())) return res.status(400).json({ error: "INVALID_STARTS_AT" });
    let amountPaise = plan.pricePaise;
    if (req.body.amountPaise !== undefined && req.body.amountPaise !== null) {
      amountPaise = Number(req.body.amountPaise);
      if (!Number.isInteger(amountPaise) || amountPaise < 0) return res.status(400).json({ error: "INVALID_AMOUNT" });
    }
    const endsAt = new Date(startsAt);
    endsAt.setMonth(endsAt.getMonth() + plan.periodMonths);
    const now = new Date();
    const replaced = await prisma.schoolSubscription.findMany({
      where: { schoolId: school.id, status: "ACTIVE", endsAt: { gt: now } },
      select: { id: true },
    });
    if (replaced.length) {
      await prisma.schoolSubscription.updateMany({
        where: { id: { in: replaced.map((r) => r.id) } },
        data: { status: "CANCELLED" },
      });
    }
    const subscription = await prisma.schoolSubscription.create({
      data: {
        schoolId: school.id,
        planId: plan.id,
        status: "ACTIVE",
        startsAt,
        endsAt,
        amountPaise,
        paymentNote: req.body.paymentNote ? String(req.body.paymentNote) : null,
        createdBy: req.user.id,
      },
      include: { plan: { select: { name: true } } },
    });
    return res.status(201).json({
      subscription: { ...subscription, planName: subscription.plan?.name || null },
      replacedCount: replaced.length,
    });
  } catch (e) {
    if (billingSetupOrThrow(e, res)) return;
    throw e;
  }
}));

router.post("/platform/billing/subscriptions/:id/cancel", asyncRoute(async (req, res) => {
  try {
    const existing = await prisma.schoolSubscription.findUnique({ where: { id: req.params.id } });
    if (!existing) return res.status(404).json({ error: "SUBSCRIPTION_NOT_FOUND" });
    const subscription = await prisma.schoolSubscription.update({
      where: { id: existing.id },
      data: { status: "CANCELLED" },
    });
    return res.json({ subscription });
  } catch (e) {
    if (billingSetupOrThrow(e, res)) return;
    throw e;
  }
}));

// Permanent delete: every school-scoped table, children before
// parents; then the school row itself.
const PURGE_TIERS = [
  ["notificationDelivery", "ticketMessage", "homeworkCompletion", "feePayment", "examMark", "ptmBooking", "pickupLog", "noticeRecipient", "noticeTarget", "studentGuardian", "communicationConsent", "cardCredential", "studentScanEvent", "staffScanEvent", "studentAttendance", "staffAttendance", "attendanceAudit", "attendanceCorrectionRequest", "teacherClassAssignment", "classInchargeAssignment", "timetableSlot"],
  ["notificationOutbox", "supportTicket", "ptmSlot", "pickupApproval", "pickupPerson", "homework", "leaveApplication", "feeInvoice", "exam", "feeStructure", "notice", "holiday", "calendarEvent"],
  ["student", "guardian", "teacherProfile", "subject", "feeHead", "classroom", "device", "attendancePolicy", "pushDeviceToken", "auditLog", "academicYear", "schoolMembership"],
];

router.delete("/platform/schools/:schoolId", asyncRoute(async (req, res) => {
  const schoolId = req.params.schoolId;
  const school = await prisma.school.findUnique({ where: { id: schoolId } });
  if (!school) return res.status(404).json({ error: "NOT_FOUND" });
  // Phase 72: galti se delete na ho — owner ka apna LOGIN
  // PASSWORD dobara zaroori hai (shakir ki ask). Sahi password
  // ke bina purge shuru hi nahi hota.
  const password = String(req.body?.password || "");
  if (!password) return res.status(400).json({ error: "PASSWORD_REQUIRED" });
  const me = await prisma.user.findUnique({ where: { id: req.user.id }, select: { passwordHash: true } });
  if (!me?.passwordHash || !(await verifyPassword(password, me.passwordHash))) {
    return res.status(403).json({ error: "WRONG_PASSWORD" });
  }
  // No single mega-transaction: ~46 sequential deletes over the hosted
  // pooler outlive Prisma's interactive-tx timeout (learned live,
  // Phase 21). Each deleteMany is its own implicit transaction and
  // every step is idempotent, so a failed delete can simply be
  // retried — already-purged tables no-op.
  // Step-labelled: if a step ever fails live, the response names the
  // exact table instead of a bare INTERNAL_ERROR.
  let step = "FeeInvoiceItem(raw)";
  try {
    await prisma.$executeRawUnsafe(
      'DELETE FROM "FeeInvoiceItem" WHERE "invoiceId" IN (SELECT "id" FROM "FeeInvoice" WHERE "schoolId" = $1)',
      schoolId
    );
    for (const tier of PURGE_TIERS) {
      for (const model of tier) {
        step = model;
        await prisma[model].deleteMany({ where: { schoolId } });
      }
    }
    step = "School";
    await prisma.school.delete({ where: { id: schoolId } });
  } catch (e) {
    console.error("school purge failed at step:", step, e?.message || e);
    return res.status(500).json({ error: "PURGE_FAILED", step });
  }
  return res.json({ deleted: true, schoolId });
}));

export default router;
