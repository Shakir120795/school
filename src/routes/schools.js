import { Router } from "express";
import { prisma } from "../db.js";
import { requireAuth, requireSchool, ADMIN_ROLES } from "../middleware/auth.js";
import { asyncRoute, requireFields } from "../utils/http.js";
import { hashPassword, randomToken, hashToken, normalizeNfcUid, nfcToken } from "../utils/security.js";
import { deviceSerialReady, cardUidValueReady, cardPurposeReady, teacherDetailReady, designationReady, teacherDobReady, cardSchoolNameReady } from "../utils/deviceCompat.js";
import { queueUserUpsert, queueUserDelete, queueFullSync, queueClearForeignUsers } from "../services/deviceSync.js";
import { ensureMobilePin } from "../services/staffPin.js";

// Phase 78 helpers: the card number itself (uidValue) is kept next to the
// hash so gate devices can be synced; it is printed on the card, not a secret.
async function storeCardUidValue(cardId, uid) {
  if (!(await cardUidValueReady())) return;
  try { await prisma.$executeRaw`UPDATE "CardCredential" SET "uidValue" = ${uid} WHERE "id" = ${cardId}`; } catch { /* sync aid only */ }
}
async function readCardUidValue(cardId) {
  if (!(await cardUidValueReady())) return null;
  try {
    const rows = await prisma.$queryRaw`SELECT "uidValue" AS v FROM "CardCredential" WHERE "id" = ${cardId} LIMIT 1`;
    return rows[0]?.v || null;
  } catch { return null; }
}

// Phase 87: teacher ke paas fingerprint PIN bhi, RFID card bhi —
// dono ek hi machine-user par (PIN=pin, Card=cardNo). purpose
// column batata hai kaunsi credential row kis kaam ki hai;
// purani staff row (purpose null) PIN hi maani jati hai.
async function setCardPurpose(cardId, purpose) {
  if (!(await cardPurposeReady())) return;
  try { await prisma.$executeRaw`UPDATE "CardCredential" SET "purpose" = ${purpose} WHERE "id" = ${cardId}`; } catch { /* sync aid only */ }
}
async function teacherDeviceCreds(schoolId, teacherProfileId) {
  const out = { pin: null, pinCardId: null, cardNo: null, cardId: null };
  if (!(await cardUidValueReady())) return out;
  const withPurpose = await cardPurposeReady();
  const rows = withPurpose
    ? await prisma.$queryRaw`
        SELECT "id", "uidValue" AS v, "purpose" AS p FROM "CardCredential"
        WHERE "schoolId" = ${schoolId} AND "teacherProfileId" = ${teacherProfileId}
          AND "kind" = 'NFC' AND "status" = 'ACTIVE'`
    : await prisma.$queryRaw`
        SELECT "id", "uidValue" AS v, NULL AS p FROM "CardCredential"
        WHERE "schoolId" = ${schoolId} AND "teacherProfileId" = ${teacherProfileId}
          AND "kind" = 'NFC' AND "status" = 'ACTIVE'`;
  for (const r of rows) {
    if (!r.v) continue;
    if (r.p === "CARD") { out.cardNo = r.v; out.cardId = r.id; }
    else { out.pin = r.v; out.pinCardId = r.id; }
  }
  return out;
}
import { normalizePhone } from "../services/otp.js";
import { parseRemoval, softRemoveMember, removedMembers } from "../utils/memberRemoval.js";
import { childrenByParentUser, classLabel } from "../utils/parentChildren.js";
import { studentScalars, familyFieldsReady, bloodGroupReady } from "../utils/studentCompat.js";
import { fetchActivityPage, parsePagination } from "../utils/activity.js";
import { teacherClassIds } from "../services/teacherClasses.js";

const router = Router();
const WRITE = ADMIN_ROLES;
const READ = ["SCHOOL_ADMIN", "PRINCIPAL", "TEACHER", "PARENT", "STAFF"];

// Optional free-text field (Phase 27 family details etc.): a provided
// value must be a string; it is trimmed and an empty string clears
// the field (null). Returns undefined when the field was not sent.
function optStr(body, field) {
  const v = body?.[field];
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (typeof v !== "string") return { error: `${field.toUpperCase()}_MUST_BE_A_STRING` };
  const s = v.trim();
  return s ? s : null;
}

// --- Platform level -------------------------------------------------------
router.post(
  "/",
  requireAuth,
  asyncRoute(async (req, res) => {
    if (!req.user.isPlatformAdmin) return res.status(403).json({ error: "PLATFORM_ADMIN_ONLY" });
    const missing = requireFields(req.body, ["name", "slug", "adminEmail", "adminPassword", "adminName"]);
    if (missing) return res.status(400).json({ error: "MISSING_FIELDS", missing });
    // Phase 58 (audit M4+M6): admin password kam se kam 8 aksar + email lowercase.
    if (String(req.body.adminPassword).length < 8) return res.status(400).json({ error: "PASSWORD_TOO_SHORT" });
    const result = await prisma.$transaction(async (tx) => {
      const school = await tx.school.create({
        data: { name: req.body.name, slug: req.body.slug, timezone: req.body.timezone || "Asia/Kolkata" },
      });
      const adminUser = await tx.user.create({
        data: {
          email: String(req.body.adminEmail).trim().toLowerCase(),
          fullName: req.body.adminName,
          passwordHash: await hashPassword(req.body.adminPassword),
        },
      });
      await tx.schoolMembership.create({
        data: { schoolId: school.id, userId: adminUser.id, role: "SCHOOL_ADMIN" },
      });
      return { school, adminUser };
    });
    return res.status(201).json({ school: result.school, adminUserId: result.adminUser.id });
  })
);

router.get(
  "/mine",
  requireAuth,
  asyncRoute(async (req, res) => {
    const memberships = await prisma.schoolMembership.findMany({
      where: { userId: req.user.id, status: "ACTIVE" },
      include: { school: { select: { id: true, name: true, slug: true, timezone: true, logoUrl: true } } },
    });
    // Phase 45: parent ke school cards ke liye — har school me
    // USKE apne kitne bacche padte hain (guardian-linked, ACTIVE).
    // Staff/admin ke liye count 0 hi rahega (guardian nahi hote).
    const guardians = await prisma.guardian.findMany({
      where: { userId: req.user.id, schoolId: { in: memberships.map((m) => m.schoolId) } },
      select: {
        schoolId: true,
        studentLinks: { select: { student: { select: { status: true } } } },
      },
    });
    const counts = {};
    for (const g of guardians) {
      for (const l of g.studentLinks) {
        if (l.student.status === "ACTIVE") counts[g.schoolId] = (counts[g.schoolId] || 0) + 1;
      }
    }
    return res.json({
      parentCount,
      memberships: memberships.map((m) => ({ ...m, childrenCount: counts[m.schoolId] || 0 })),
    });
  })
);

// --- School settings --------------------------------------------------------
router.get(
  "/:schoolId",
  requireAuth,
  requireSchool([]),
  asyncRoute(async (req, res) => {
    // Phase 58 (audit M1): owner ka per-student rate sirf
    // school-office aur platform ko dikhe — parent/teacher/staff
    // ke liye school object se hata kar bhejo (ye endpoint har
    // member khol sakta hai, rate owner ka confidential charge hai).
    const role = req.membership?.role;
    if (await cardSchoolNameReady()) {
      const rows = await prisma.$queryRaw`SELECT "cardSchoolName" AS csn FROM "School" WHERE "id" = ${req.params.schoolId}`;
      req.school = { ...req.school, cardSchoolName: rows[0]?.csn || null };
    }
    if (!req.user.isPlatformAdmin && !["SCHOOL_ADMIN", "PRINCIPAL"].includes(role)) {
      const { perStudentRatePaise, ...safeSchool } = req.school;
      return res.json({ school: safeSchool });
    }
    return res.json({ school: req.school });
  })
);

router.patch(
  "/:schoolId",
  requireAuth,
  requireSchool(WRITE),
  asyncRoute(async (req, res) => {
    // School profile: name/timezone + public profile the admin fills after
    // onboarding (logo, address, contact) — only provided fields change.
    const data = {};
    for (const f of ["name", "timezone", "logoUrl", "address", "phone", "email"]) {
      if (req.body[f] !== undefined) data[f] = req.body[f] === "" ? null : req.body[f];
    }
    if (data.logoUrl) {
      // Logo do tareeke se aa sakta hai: (1) http(s) link, ya
      // (2) Settings se direct photo upload — chhoti ki hui image
      // data-URL bankar aati hai (Phase 44). Data-URL par size cap
      // hai taaki DB me badi files na bharein (client 256px tak
      // resize karke bhejta hai, ~340KB se upar nahi jana chahiye).
      const isHttp = /^https?:\/\//i.test(data.logoUrl);
      const isDataImg = /^data:image\/(png|jpe?g|webp);base64,/i.test(data.logoUrl);
      if (!isHttp && !isDataImg) {
        return res.status(400).json({ error: "LOGO_URL_MUST_BE_HTTP_URL" });
      }
      if (isDataImg && data.logoUrl.length > 350000) {
        return res.status(400).json({ error: "LOGO_TOO_LARGE" });
      }
    }
    const school = await prisma.school.update({ where: { id: req.params.schoolId }, data });
    if (req.body.cardSchoolName !== undefined && await cardSchoolNameReady()) {
      await prisma.$executeRaw`UPDATE "School" SET "cardSchoolName" = ${req.body.cardSchoolName || null} WHERE "id" = ${req.params.schoolId}`;
      school.cardSchoolName = req.body.cardSchoolName || null;
    }
    return res.json({ school });
  })
);

// --- Academic years / classrooms / subjects ---------------------------------
function simpleCollection(model, fields, orderBy = { createdAt: "asc" }, optionalFields = []) {
  return {
    create: asyncRoute(async (req, res) => {
      const missing = requireFields(req.body, fields);
      if (missing) return res.status(400).json({ error: "MISSING_FIELDS", missing });
      const data = { schoolId: req.params.schoolId };
      for (const f of fields) data[f] = req.body[f];
      for (const f of optionalFields) if (req.body[f] !== undefined && req.body[f] !== "") data[f] = req.body[f];
      if (model === "academicYear") {
        data.startsOn = new Date(req.body.startsOn);
        data.endsOn = new Date(req.body.endsOn);
      }
      const row = await prisma[model].create({ data });
      return res.status(201).json({ [model]: row });
    }),
    list: asyncRoute(async (req, res) => {
      const rows = await prisma[model].findMany({ where: { schoolId: req.params.schoolId }, orderBy });
      return res.json({ [model + "s"]: rows });
    }),
  };
}

const years = simpleCollection("academicYear", ["name", "startsOn", "endsOn"]);
router.post("/:schoolId/academic-years", requireAuth, requireSchool(WRITE), years.create);
router.get("/:schoolId/academic-years", requireAuth, requireSchool(READ), years.list);

// section/gradeLevel are OPTIONAL pass-throughs: the Settings UI
// has always sent a section ("A"/"B") that used to be silently
// dropped here, leaving every classroom section-less.
// Phase 101: auto promotion — naya session, pass bacche khud
// agli class me, fail/bina-marks wale wahi class me, Class 10
// pass = pass-out (LEFT, TC ready). Ek click, poori school.
// Pass rule wahi jo marksheet par hai: 33% overall.
const NEXT_CLASS = { PG: "Nursery", NURSERY: "LKG", LKG: "UKG", UKG: "1" };
function nextClassName(name) {
  const key = String(name || "").trim().toUpperCase().replace(/^CLASS\s+/, "");
  if (NEXT_CLASS[key]) return NEXT_CLASS[key];
  const n = parseInt(key, 10);
  return Number.isFinite(n) && n < 10 ? String(n + 1) : null;
}
async function promotionPlan(schoolId) {
  const years = await prisma.academicYear.findMany({ where: { schoolId }, orderBy: { startsOn: "desc" } });
  const currentYear = years.find((y) => y.isCurrent) || years[0] || null;
  const classrooms = await prisma.classroom.findMany({
    where: { schoolId, ...(currentYear ? { academicYearId: currentYear.id } : {}) },
  });
  const classIds = classrooms.map((c) => c.id);
  const students = await prisma.student.findMany({
    where: { schoolId, status: "ACTIVE", classroomId: { in: classIds } },
    select: { id: true, fullName: true, admissionNo: true, classroomId: true },
  });
  const exams = await prisma.exam.findMany({
    where: { schoolId, classroomId: { in: classIds } },
    select: { id: true, classroomId: true, maxMarks: true },
  });
  const marks = await prisma.examMark.findMany({
    where: { schoolId, examId: { in: exams.map((e) => e.id) } },
    select: { examId: true, studentId: true, marksObtained: true },
  });
  const examMax = new Map(exams.map((e) => [e.id, e.maxMarks]));
  const totals = new Map();
  for (const m of marks) {
    const t = totals.get(m.studentId) || { obtained: 0, max: 0 };
    t.obtained += m.marksObtained; t.max += examMax.get(m.examId) || 0;
    totals.set(m.studentId, t);
  }
  const classOf = new Map(classrooms.map((c) => [c.id, c]));
  const plan = students.map((s) => {
    const cls = classOf.get(s.classroomId);
    const t = totals.get(s.id);
    const pct = t?.max ? Math.round((t.obtained / t.max) * 1000) / 10 : null;
    const pass = pct !== null && pct >= 33;
    const next = nextClassName(cls.name);
    const action = pct === null ? "REPEAT_NO_MARKS"
      : !pass ? "REPEAT"
      : next === null ? "PASS_OUT" : "PROMOTE";
    return { studentId: s.id, fullName: s.fullName, admissionNo: s.admissionNo,
      fromClass: `${cls.name}${cls.section ? "-" + cls.section : ""}`,
      fromClassName: cls.name, section: cls.section, percentage: pct, action,
      toClassName: action === "PROMOTE" ? next : cls.name };
  });
  const summary = { total: plan.length, promote: 0, repeat: 0, repeatNoMarks: 0, passOut: 0 };
  for (const p of plan) {
    if (p.action === "PROMOTE") summary.promote += 1;
    else if (p.action === "REPEAT") summary.repeat += 1;
    else if (p.action === "REPEAT_NO_MARKS") summary.repeatNoMarks += 1;
    else summary.passOut += 1;
  }
  return { currentYear, classrooms, plan, summary };
}
router.get("/:schoolId/promotion/preview", requireAuth, requireSchool(WRITE), asyncRoute(async (req, res) => {
  const { currentYear, plan, summary } = await promotionPlan(req.params.schoolId);
  return res.json({ currentYear: currentYear?.name || null, summary, plan });
}));
router.post("/:schoolId/promotion/run", requireAuth, requireSchool(WRITE), asyncRoute(async (req, res) => {
  const schoolId = req.params.schoolId;
  const newYearName = String(req.body?.newYearName || "").trim();
  if (!/^\d{4}-\d{2}$/.test(newYearName)) return res.status(400).json({ error: "INVALID_YEAR_NAME" });
  const { currentYear, classrooms, plan, summary } = await promotionPlan(schoolId);
  if (currentYear?.name === newYearName) return res.status(409).json({ error: "ALREADY_CURRENT_YEAR" });
  const startYear = Number(newYearName.slice(0, 4));
  let newYear = await prisma.academicYear.findFirst({ where: { schoolId, name: newYearName } });
  if (!newYear) {
    newYear = await prisma.academicYear.create({
      data: { schoolId, name: newYearName,
        startsOn: new Date(`${startYear}-04-01T00:00:00.000Z`),
        endsOn: new Date(`${startYear + 1}-03-31T00:00:00.000Z`), isCurrent: false },
    });
  }
  // Nayi classes: har purani class ke liye wahi naam+section, aur
  // promotion ke target naam bhi (jo class pehle thi hi nahi).
  const wanted = new Map();
  for (const c of classrooms) wanted.set(`${c.name}|${c.section || ""}`, { name: c.name, section: c.section });
  for (const p of plan) if (p.action === "PROMOTE") wanted.set(`${p.toClassName}|${p.section || ""}`, { name: p.toClassName, section: p.section });
  const newClassOf = new Map();
  for (const [key, v] of wanted) {
    let room = await prisma.classroom.findFirst({
      where: { schoolId, academicYearId: newYear.id, name: v.name, section: v.section || null },
    });
    if (!room) {
      room = await prisma.classroom.create({
        data: { schoolId, academicYearId: newYear.id, name: v.name, section: v.section || null },
      });
    }
    newClassOf.set(key, room);
  }
  // Fees structure copy: nayi Class X ki fees purani Class X jaisi.
  const oldFees = await prisma.feeStructure.findMany({ where: { schoolId, classroomId: { in: classrooms.map((c) => c.id) } } });
  const oldClassOf = new Map(classrooms.map((c) => [c.id, c]));
  let feesCopied = 0;
  for (const f of oldFees) {
    const oc = oldClassOf.get(f.classroomId);
    const target = newClassOf.get(`${oc.name}|${oc.section || ""}`);
    if (!target) continue;
    const exists = await prisma.feeStructure.findFirst({
      where: { schoolId, classroomId: target.id, feeHeadId: f.feeHeadId, frequency: f.frequency },
    });
    if (exists) continue;
    await prisma.feeStructure.create({
      data: { schoolId, classroomId: target.id, feeHeadId: f.feeHeadId, amountPaise: f.amountPaise, frequency: f.frequency },
    });
    feesCopied += 1;
  }
  // Students move (ek-ek update, list chhoti hoti hai; pass-out LEFT).
  for (const p of plan) {
    if (p.action === "PASS_OUT") {
      await prisma.student.update({ where: { id: p.studentId }, data: { status: "LEFT" } });
    } else {
      const target = newClassOf.get(`${p.toClassName}|${p.section || ""}`);
      await prisma.student.update({
        where: { id: p.studentId },
        data: { classroomId: target.id, academicYearId: newYear.id },
      });
    }
  }
  await prisma.academicYear.updateMany({ where: { schoolId }, data: { isCurrent: false } });
  await prisma.academicYear.update({ where: { id: newYear.id }, data: { isCurrent: true } });
  return res.json({ ok: true, newYear: newYearName, summary, feesCopied, classesCreated: newClassOf.size });
}));

const rooms = simpleCollection("classroom", ["academicYearId", "name"], { createdAt: "asc" }, ["section", "gradeLevel"]);
router.post("/:schoolId/classrooms", requireAuth, requireSchool(WRITE), rooms.create);
router.get("/:schoolId/classrooms", requireAuth, requireSchool(READ), rooms.list);

const subjects = simpleCollection("subject", ["name", "code"]);
router.post("/:schoolId/subjects", requireAuth, requireSchool(WRITE), subjects.create);
router.get("/:schoolId/subjects", requireAuth, requireSchool(READ), subjects.list);

// Phase 71: school office apna PLATFORM DUE khud dekhe —
// dashboard ke upar wali bar ke liye (shakir ki ask: alert ke
// saath-saath dashboard par hamesha dikhe "aapka payment itna
// due hai"). Sirf SCHOOL_ADMIN / PRINCIPAL / STAFF — teacher
// aur parent ko platform ka hisab NAHI dikhta. Rate/payments
// setup na ho to setup:false (bar chhupi rehti hai).
router.get("/:schoolId/platform-due", requireAuth, requireSchool(READ), asyncRoute(async (req, res) => {
  if (!["SCHOOL_ADMIN", "PRINCIPAL", "STAFF"].includes(req.membership.role)) {
    return res.status(403).json({ error: "OFFICE_ONLY" });
  }
  const schoolId = req.params.schoolId;
  let rate;
  try {
    const r = await prisma.$queryRaw`SELECT "perStudentRatePaise" FROM "School" WHERE "id" = ${schoolId}`;
    rate = r[0]?.perStudentRatePaise;
  } catch { return res.json({ setup: false }); }
  if (rate == null) return res.json({ setup: false });
  let receivedPaise;
  try {
    const agg = await prisma.ownerPayment.aggregate({ where: { schoolId }, _sum: { amountPaise: true } });
    receivedPaise = agg._sum.amountPaise || 0;
  } catch { return res.json({ setup: false }); }
  const students = await prisma.student.count({ where: { schoolId, status: "ACTIVE" } });
  const totalChargePaise = students * rate;
  return res.json({
    setup: true, students, perStudentRatePaise: rate,
    totalChargePaise, receivedPaise, duePaise: totalChargePaise - receivedPaise,
  });
}));

// --- Users & memberships ------------------------------------------------------
router.post(
  "/:schoolId/users",
  requireAuth,
  requireSchool(WRITE),
  asyncRoute(async (req, res) => {
    // Phase 86 (shakir ka rule): teacher ki ID/password nahi
    // banti — sirf naam + mobile, login mobile OTP se. Email na
    // diya ho to andar placeholder email + random password ban
    // jata hai (school ko kabhi dikhta hi nahi). Admin/staff ka
    // login email+password hi rehta hai.
    const isTeacher = req.body.role === "TEACHER";
    const missing = requireFields(req.body, isTeacher ? ["fullName", "role", "phone"] : ["email", "fullName", "role"]);
    if (missing) return res.status(400).json({ error: "MISSING_FIELDS", missing });
    // Phase 58 (audit M4+M6): role whitelist (platform wale
    // endpoint jaisi) + naye user ke liye kam se kam 8-aksar
    // password + email lowercase.
    const MEMBER_ROLES = ["SCHOOL_ADMIN", "PRINCIPAL", "TEACHER", "STAFF", "PARENT"];
    if (!MEMBER_ROLES.includes(req.body.role)) return res.status(400).json({ error: "INVALID_ROLE" });
    const schoolId = req.params.schoolId;
    let email = String(req.body.email || "").trim().toLowerCase();
    if (isTeacher && !email) {
      const digits = normalizePhone(req.body.phone);
      if (digits.length !== 10) return res.status(400).json({ error: "INVALID_PHONE" });
      email = `teacher.${digits}@otp.smartschool.app`;
      if (!req.body.password) req.body.password = randomToken() + randomToken();
    }
    let user = await prisma.user.findUnique({ where: { email } });
    if (!user) {
      if (!req.body.password) return res.status(400).json({ error: "PASSWORD_REQUIRED_FOR_NEW_USER" });
      if (String(req.body.password).length < 8) return res.status(400).json({ error: "PASSWORD_TOO_SHORT" });
      user = await prisma.user.create({
        data: {
          email,
          phone: req.body.phone,
          fullName: req.body.fullName,
          passwordHash: await hashPassword(req.body.password),
        },
      });
    }
    const membership = await prisma.schoolMembership.create({
      data: { schoolId, userId: user.id, role: req.body.role },
    });
    // Parent ID/password login: when the school issues a PARENT login
    // and gives the guardian's mobile, link that guardian record to
    // this user so the parent immediately sees their children
    // (same link the OTP flow creates automatically).
    let guardiansLinked = 0;
    if (req.body.role === "PARENT" && req.body.guardianPhone) {
      const phone = normalizePhone(req.body.guardianPhone);
      if (phone) {
        const guardians = await prisma.guardian.findMany({ where: { schoolId } });
        for (const g of guardians) {
          if (normalizePhone(g.phone) === phone && g.userId !== user.id) {
            await prisma.guardian.update({ where: { id: g.id }, data: { userId: user.id } });
            guardiansLinked += 1;
          }
        }
      }
    }
    return res.status(201).json({ userId: user.id, membership, guardiansLinked });
  })
);

router.get(
  "/:schoolId/users",
  requireAuth,
  requireSchool(WRITE),
  asyncRoute(async (req, res) => {
    const memberships = await prisma.schoolMembership.findMany({
      where: { schoolId: req.params.schoolId },
      include: { user: { select: { id: true, email: true, phone: true, fullName: true, isActive: true } } },
    });
    // Parents: attach their linked children (name + class label) so
    // Team page rows show WHO is in which class, not just a count —
    // same batched lookup as the platform console member list.
    // Phase 96: parent count asal guardians se — parent ki koi
    // login ID nahi banti, bacche ke record wala mobile hi OTP
    // login hai. Purana PARENT-membership count hamesha 0 dikhata tha.
    const parentCount = await prisma.guardian.count({
      where: { schoolId: req.params.schoolId, phone: { not: null } },
    });
    const parentUserIds = memberships.filter((m) => m.role === "PARENT").map((m) => m.userId);
    const childrenByUser = await childrenByParentUser(req.params.schoolId, parentUserIds);
    return res.json({
      parentCount,
      memberships: memberships.map((m) =>
        m.role === "PARENT"
          ? { ...m, childrenCount: (childrenByUser[m.userId] || []).length, children: childrenByUser[m.userId] || [] }
          : m
      ),
    });
  })
);

// Edit a member of THIS school (Phase 23 school-side CRUD):
// membership status (activate/suspend) and/or the login profile
// fields — fullName / login email / phone — on the user record.
// Same validation contract as the operator endpoint (platform.js):
// profile fields are validated BEFORE anything is saved — name
// non-empty, email well-formed, an email owned by another user is a
// 409 conflict — and an actual email change revokes the member's
// sessions (the reset-password precedent), since the login ID moved.
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
router.patch(
  "/:schoolId/users/:membershipId",
  requireAuth,
  requireSchool(WRITE),
  asyncRoute(async (req, res) => {
    const { status, fullName, email, phone } = req.body || {};
    const target = await prisma.schoolMembership.findFirst({
      where: { id: req.params.membershipId, schoolId: req.params.schoolId },
    });
    if (!target) return res.status(404).json({ error: "MEMBERSHIP_NOT_FOUND" });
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
      const current = await prisma.user.findUnique({ where: { id: target.userId }, select: { email: true } });
      if (newEmail !== current?.email) {
        const taken = await prisma.user.findUnique({ where: { email: newEmail } });
        if (taken) return res.status(409).json({ error: "EMAIL_ALREADY_IN_USE" });
        userData.email = newEmail;
        emailChanged = true;
      }
    }
    if (status !== undefined) {
      if (!["ACTIVE", "SUSPENDED"].includes(status)) {
        return res.status(400).json({ error: "STATUS_MUST_BE_ACTIVE_OR_SUSPENDED" });
      }
      if (target.id === req.membership.id) return res.status(400).json({ error: "CANNOT_CHANGE_OWN_STATUS" });
      await prisma.schoolMembership.update({ where: { id: target.id }, data: { status } });
    }
    if (Object.keys(userData).length) {
      await prisma.user.update({ where: { id: target.userId }, data: userData });
    }
    if (emailChanged) {
      await prisma.authSession.updateMany({
        where: { userId: target.userId, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }
    const membership = await prisma.schoolMembership.findUnique({
      where: { id: target.id },
      include: { user: { select: { id: true, email: true, phone: true, fullName: true, isActive: true } } },
    });
    return res.json({ membership });
  })
);

// Phase 29 WS2: activity log for THIS school only — SCHOOL_ADMIN /
// PRINCIPAL of this school (WRITE). requireSchool resolves the
// school from :schoolId and 403s non-members / wrong roles and
// 404s an unknown school, per the existing conventions; the query
// is forced to this school's rows regardless of any query params.
// Same item shape + pagination/action filter as /platform/activity.
router.get(
  "/:schoolId/activity",
  requireAuth,
  requireSchool(WRITE),
  asyncRoute(async (req, res) => {
    const { page, pageSize } = parsePagination(req.query);
    const where = { schoolId: req.params.schoolId };
    if (req.query.action) where.action = String(req.query.action);
    const result = await fetchActivityPage({ where, page, pageSize });
    return res.json(result);
  })
);

// Phase 29 WS4: setup-wizard status for THIS school — SCHOOL_ADMIN /
// PRINCIPAL only (WRITE). Six booleans + counts, computed with count
// queries ONLY: no rows are selected, so this stays safe even where
// a list endpoint would trip over pending columns (e.g. students).
// Each count is independent; Promise.all surfaces a real failure to
// the error handler rather than silently ticking a step.
router.get(
  "/:schoolId/setup-status",
  requireAuth,
  requireSchool(WRITE),
  asyncRoute(async (req, res) => {
    const schoolId = req.params.schoolId;
    const [years, classrooms, teachers, students, policies, feeStructures] = await Promise.all([
      prisma.academicYear.count({ where: { schoolId } }),
      prisma.classroom.count({ where: { schoolId } }),
      prisma.schoolMembership.count({ where: { schoolId, role: "TEACHER", status: "ACTIVE" } }),
      prisma.student.count({ where: { schoolId } }),
      prisma.attendancePolicy.count({ where: { schoolId, isActive: true } }),
      prisma.feeStructure.count({ where: { schoolId } }),
    ]);
    const steps = {
      academicYear: { done: years > 0, count: years },
      classes: { done: classrooms > 0, count: classrooms },
      teachers: { done: teachers > 0, count: teachers },
      students: { done: students > 0, count: students },
      attendancePolicy: { done: policies > 0, count: policies },
      feeStructure: { done: feeStructures > 0, count: feeStructures },
    };
    const complete = Object.values(steps).every((s) => s.done);
    return res.json({ steps, complete });
  })
);

// Removed members of THIS school, with their removal records.
router.get(
  "/:schoolId/users/removed",
  requireAuth,
  requireSchool(WRITE),
  asyncRoute(async (req, res) => {
    return res.json({ removed: await removedMembers(req.params.schoolId) });
  })
);

// Remove a member from THIS school (Phase 23): a recorded soft
// removal — reason required ("Other" needs a note). Same shared
// logic as the operator console remove.
router.delete(
  "/:schoolId/users/:membershipId",
  requireAuth,
  requireSchool(WRITE),
  asyncRoute(async (req, res) => {
    const parsed = parseRemoval(req.body);
    if (parsed.error) return res.status(400).json({ error: parsed.error });
    const target = await prisma.schoolMembership.findFirst({
      where: { id: req.params.membershipId, schoolId: req.params.schoolId },
      select: { id: true, userId: true, role: true },
    });
    if (!target) return res.status(404).json({ error: "MEMBERSHIP_NOT_FOUND" });
    if (target.id === req.membership.id) return res.status(400).json({ error: "CANNOT_REMOVE_SELF" });
    const { userDeactivated } = await softRemoveMember({
      schoolId: req.params.schoolId,
      membership: target,
      actorUserId: req.user.id,
      reason: parsed.reason,
      note: parsed.note,
    });
    return res.json({ removed: true, reason: parsed.reason, userDeactivated, role: target.role });
  })
);

// Reset a team member's password (Phase 21): school managers can hand
// a teacher/staff member a fresh password; their old sessions die.
router.post(
  "/:schoolId/users/:membershipId/reset-password",
  requireAuth,
  requireSchool(WRITE),
  asyncRoute(async (req, res) => {
    const missing = requireFields(req.body, ["newPassword"]);
    if (missing) return res.status(400).json({ error: "MISSING_FIELDS", missing });
    if (String(req.body.newPassword).length < 8) return res.status(400).json({ error: "PASSWORD_TOO_SHORT" });
    const target = await prisma.schoolMembership.findFirst({
      where: { id: req.params.membershipId, schoolId: req.params.schoolId },
    });
    if (!target) return res.status(404).json({ error: "MEMBERSHIP_NOT_FOUND" });
    await prisma.user.update({
      where: { id: target.userId },
      data: { passwordHash: await hashPassword(req.body.newPassword) },
    });
    await prisma.authSession.updateMany({
      where: { userId: target.userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    return res.json({ reset: true });
  })
);

// --- Students -------------------------------------------------------------------
router.post(
  "/:schoolId/students",
  requireAuth,
  requireSchool(WRITE),
  asyncRoute(async (req, res) => {
    const missing = requireFields(req.body, ["admissionNo", "fullName"]);
    if (missing) return res.status(400).json({ error: "MISSING_FIELDS", missing });
    // Family details (Phase 27): optional strings, validated the
    // same way as the PATCH endpoint below.
    const family = {};
    for (const f of ["fatherName", "motherName", "address"]) {
      const v = optStr(req.body, f);
      if (v && typeof v === "object") return res.status(400).json({ error: v.error });
      if (v !== undefined) family[f] = v;
    }
    if (!(await familyFieldsReady())) { delete family.fatherName; delete family.motherName; delete family.address; }
    const student = await prisma.student.create({
      data: {
        schoolId: req.params.schoolId,
        admissionNo: req.body.admissionNo,
        fullName: req.body.fullName,
        academicYearId: req.body.academicYearId,
        classroomId: req.body.classroomId,
        dateOfBirth: req.body.dateOfBirth ? new Date(req.body.dateOfBirth) : undefined,
        gender: req.body.gender,
        rollNo: req.body.rollNo || undefined,
        photoUrl: req.body.photoUrl || undefined,
        ...family,
      },
    });
    return res.status(201).json({ student });
  })
);

router.get(
  "/:schoolId/students",
  requireAuth,
  requireSchool(READ),
  asyncRoute(async (req, res) => {
    const schoolId = req.params.schoolId;
    const where = { schoolId };
    if (req.query.classroomId) where.classroomId = req.query.classroomId;
    if (req.membership.role === "TEACHER") {
      // Teachers see only students of classes they are assigned to.
      const profile = await prisma.teacherProfile.findUnique({
        where: { membershipId: req.membership.id },
        include: { classAssignments: { select: { classroomId: true } } },
      });
      const classIds = [...new Set((profile?.classAssignments || []).map((a) => a.classroomId))];
      where.classroomId = where.classroomId
        ? classIds.includes(where.classroomId)
          ? where.classroomId
          : "__none__"
        : { in: classIds };
    }
    if (req.membership.role === "PARENT") {
      const guardianIds = (
        await prisma.guardian.findMany({ where: { schoolId, userId: req.user.id }, select: { id: true } })
      ).map((g) => g.id);
      const links = await prisma.studentGuardian.findMany({
        where: { schoolId, guardianId: { in: guardianIds } },
        select: { studentId: true },
      });
      where.id = { in: links.map((l) => l.studentId) };
    }
    const rows = await prisma.student.findMany({
      where,
      orderBy: { fullName: "asc" },
      // Phase 27: each student carries their primary guardian's
      // name + phone — the "Mobile" on the student detail cards
      // (People page + teacher My Students). One joined query,
      // primary link first; the raw links are not exposed.
      // Phase 32 fix: explicit scalar select (studentScalars) so a
      // pending family-column migration degrades instead of 500ing.
      select: {
        ...(await studentScalars()),
        guardianLinks: {
          include: { guardian: { select: { fullName: true, phone: true, relationship: true } } },
          orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
        },
      },
    });
    // Phase 115: RFID card linked hai ya nahi, card par hi dikhe.
    const cardRows = await prisma.cardCredential.findMany({
      where: { schoolId: req.params.schoolId, kind: "NFC", status: "ACTIVE", studentId: { not: null } },
      select: { studentId: true, uidLast4: true },
    });
    const cardByStudent = Object.fromEntries(cardRows.map((c) => [c.studentId, c.uidLast4]));
    const students = rows.map(({ guardianLinks, ...s }) => ({
      ...s,
      cardLast4: cardByStudent[s.id] || null,
      guardian: guardianLinks?.[0]
        ? {
            name: guardianLinks[0].guardian.fullName,
            phone: guardianLinks[0].guardian.phone,
            relationship: guardianLinks[0].guardian.relationship,
          }
        : null,
    }));
    return res.json({ students });
  })
);

// Phase 29 WS5: Student 360 profile — ONE aggregate read for the
// /students/:studentId page: core + family + guardians + last-30
// attendance + fees + targeted notices. Roles: SCHOOL_ADMIN /
// PRINCIPAL / STAFF may read any student in their school; TEACHER
// only students in classrooms they are assigned to (subject or
// current incharge — services/teacherClasses.js, the same scoping
// roll-call uses); PARENT is excluded by requireSchool below (403
// INSUFFICIENT_ROLE) — parents have their own /parent view.
// Cross-school ids 404 via the schoolId-scoped lookup (and
// requireSchool already 403s non-members of :schoolId).
// Phase-27 guard: the core query uses an EXPLICIT select of
// pre-existing columns ONLY. Family fields (fatherName /
// motherName / address) are fetched in a SEPARATE query wrapped
// in try/catch: until the owner's SQL creates those columns in
// the live DB that query throws, we catch it and return
// family: null (the UI shows "—"); once the columns exist the
// same code starts returning values with no change.
const PROFILE_ROLES = ["SCHOOL_ADMIN", "PRINCIPAL", "TEACHER", "STAFF"];
router.get(
  "/:schoolId/students/:studentId/profile",
  requireAuth,
  requireSchool(PROFILE_ROLES),
  asyncRoute(async (req, res) => {
    const schoolId = req.params.schoolId;
    const studentId = req.params.studentId;
    const core = await prisma.student.findFirst({
      where: { id: studentId, schoolId },
      select: {
        id: true, fullName: true, admissionNo: true, rollNo: true,
        gender: true, dateOfBirth: true, status: true, photoUrl: true,
        classroomId: true, academicYearId: true,
        classroom: { select: { id: true, name: true, section: true } },
        academicYear: { select: { id: true, name: true } },
      },
    });
    if (!core) return res.status(404).json({ error: "STUDENT_NOT_FOUND" });
    if (req.membership.role === "TEACHER") {
      const classIds = await teacherClassIds(schoolId, req.membership.id);
      if (!core.classroomId || !classIds.includes(core.classroomId)) {
        return res.status(403).json({ error: "STUDENT_NOT_IN_YOUR_CLASSES" });
      }
    }
    let family = null;
    try {
      const fam = await prisma.student.findFirst({
        where: { id: studentId, schoolId },
        select: { fatherName: true, motherName: true, address: true },
      });
      if (fam) family = { fatherName: fam.fatherName || null, motherName: fam.motherName || null, address: fam.address || null };
    } catch {
      family = null;
    }
    const [guardianLinks, attendanceRows, invoices, notices] = await Promise.all([
      prisma.studentGuardian.findMany({
        where: { schoolId, studentId },
        select: {
          id: true, relation: true, isPrimary: true,
          guardian: { select: { id: true, fullName: true, phone: true, email: true, relationship: true } },
        },
        orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
      }),
      prisma.studentAttendance.findMany({
        where: { schoolId, studentId },
        select: { id: true, localDate: true, status: true, entryAt: true, exitAt: true, isLate: true, reviewFlag: true },
        orderBy: { localDate: "desc" },
        take: 30,
      }),
      prisma.feeInvoice.findMany({
        where: { schoolId, studentId },
        select: { id: true, periodLabel: true, title: true, totalPaise: true, dueDate: true, status: true, classroomId: true, createdAt: true },
        orderBy: [{ dueDate: "asc" }, { createdAt: "desc" }],
      }),
      // Targeted notices only: NoticeTarget rows pointing at this
      // student or at their classroom (a trivial relation lookup).
      core.classroomId || studentId
        ? prisma.notice.findMany({
            where: {
              schoolId,
              status: { in: ["SENT", "SENDING"] },
              targets: {
                some: {
                  OR: [
                    { studentId },
                    ...(core.classroomId ? [{ classroomId: core.classroomId }] : []),
                  ],
                },
              },
            },
            select: { id: true, title: true, body: true, type: true, status: true, sentAt: true, createdAt: true },
            orderBy: { createdAt: "desc" },
            take: 10,
          })
        : Promise.resolve([]),
    ]);
    const guardians = guardianLinks.map((l) => ({
      id: l.guardian.id,
      linkId: l.id,
      name: l.guardian.fullName,
      phone: l.guardian.phone || null,
      email: l.guardian.email || null,
      relationship: l.relation || l.guardian.relationship || null,
      isPrimary: !!l.isPrimary,
    }));
    const counts = { PRESENT: 0, LATE: 0, ABSENT: 0, ON_LEAVE: 0, HALF_DAY: 0 };
    for (const r of attendanceRows) if (counts[r.status] !== undefined) counts[r.status] += 1;
    const presentCount = counts.PRESENT + counts.LATE;
    const attendance = {
      records: attendanceRows.map((r) => ({
        id: r.id,
        date: r.localDate,
        status: r.status,
        entryAt: r.entryAt,
        exitAt: r.exitAt,
        isLate: r.isLate,
        reviewFlag: r.reviewFlag,
      })),
      summary: {
        total: attendanceRows.length,
        present: presentCount,
        late: counts.LATE,
        absent: counts.ABSENT,
        onLeave: counts.ON_LEAVE,
        halfDay: counts.HALF_DAY,
        counts,
        pctPresent: attendanceRows.length ? Math.round((presentCount / attendanceRows.length) * 100) : 0,
      },
    };
    let paidOf = {};
    if (invoices.length) {
      const paidRows = await prisma.feePayment.groupBy({
        by: ["invoiceId"],
        where: { schoolId, invoiceId: { in: invoices.map((i) => i.id) } },
        _sum: { amountPaise: true },
      });
      paidOf = Object.fromEntries(paidRows.map((r) => [r.invoiceId, r._sum.amountPaise || 0]));
    }
    const feeInvoices = invoices.map((i) => {
      const paidPaise = paidOf[i.id] || 0;
      return {
        id: i.id, periodLabel: i.periodLabel, title: i.title, status: i.status,
        totalPaise: i.totalPaise, paidPaise, balancePaise: i.totalPaise - paidPaise,
        duePaise: i.totalPaise - paidPaise, dueDate: i.dueDate, classroomId: i.classroomId, createdAt: i.createdAt,
      };
    });
    const totalBilled = invoices.filter((i) => i.status !== "WAIVED").reduce((a, i) => a + i.totalPaise, 0);
    const totalPaid = feeInvoices.reduce((a, i) => a + i.paidPaise, 0);
    const totalDue = invoices
      .filter((i) => i.status !== "WAIVED")
      .reduce((a, i) => a + Math.max(0, i.totalPaise - (paidOf[i.id] || 0)), 0);
    const { classroom, academicYear, ...coreFields } = core;
    return res.json({
      student: {
        ...coreFields,
        classroom: classroom ? { id: classroom.id, name: classroom.name, section: classroom.section } : null,
        classLabel: classLabel(classroom),
        academicYear: academicYear ? { id: academicYear.id, name: academicYear.name } : null,
      },
      family,
      guardians,
      attendance,
      fees: { invoices: feeInvoices, totals: { totalBilled, totalPaid, totalDue } },
      notices,
    });
  })
);

// Update a student (Phase 27): profile + family details from the
// People page Edit form (and the seed backfill). Only provided
// fields change; optional strings are trimmed, empty clears.
// Phase 29 WS6 adds two audited manager actions on the same
// endpoint (WRITE = SCHOOL_ADMIN / PRINCIPAL):
//  - classroomId: a real change is a CLASS TRANSFER — the target
//    classroom must belong to the same school (400 otherwise) and
//    an AuditLog STUDENT_TRANSFERRED row records from/to ids +
//    class labels. Attendance / fees history is keyed by student,
//    never by classroom, so history stays attached untouched.
//  - admissionNo: a real change is an ADMISSION CORRECTION —
//    trimmed, must stay unique within the school (409
//    ADMISSION_NO_TAKEN, nothing saved) and an AuditLog
//    STUDENT_ADMISSION_CORRECTED row records old + new. NOTE:
//    parent login IDs derived from the old admission number do
//    NOT change automatically (the UI warns about this).
// Both changes in one PATCH apply together and log two rows.
// All validations run BEFORE the update, so a rejected PATCH
// saves nothing. The update returns an explicit CORE select
// (plus any family fields actually being written): the Phase 27
// family columns do not exist in the live DB yet, and a full-row
// RETURNING would 500 a classroomId/admissionNo-only PATCH.
// Phase 86 (shakir ka rule): parent ki ID/password nahi banti —
// bacche ki profile me parent ka mobile hi whitelist hai, usi par
// OTP jata hai aur parent ko sirf apna baccha dikhta hai. Ye
// endpoint Edit-student form se primary guardian ka mobile
// set/badalta hai (guardian na ho to bana kar link kar deta hai).
router.patch(
  "/:schoolId/students/:studentId/guardian-phone",
  requireAuth,
  requireSchool(WRITE),
  asyncRoute(async (req, res) => {
    const schoolId = req.params.schoolId;
    const phone = normalizePhone(req.body?.phone);
    if (phone.length !== 10) return res.status(400).json({ error: "INVALID_PHONE" });
    const student = await prisma.student.findFirst({
      where: { id: req.params.studentId, schoolId },
      select: { id: true, fatherName: true, motherName: true },
    });
    if (!student) return res.status(404).json({ error: "STUDENT_NOT_FOUND" });
    const links = await prisma.studentGuardian.findMany({
      where: { schoolId, studentId: student.id },
      include: { guardian: true },
      orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
    });
    // Wahi number kisi aur guardian par pehle se hai (bhai-behen
    // ka case) to usi ko link karo — ek number, ek parent.
    const sameNumber = links.find((l) => normalizePhone(l.guardian.phone) === phone);
    if (sameNumber) return res.json({ guardian: sameNumber.guardian, unchanged: true });
    const existing = await prisma.guardian.findMany({ where: { schoolId } });
    const byNumber = existing.find((g) => normalizePhone(g.phone) === phone);
    if (byNumber) {
      await prisma.studentGuardian.upsert({
        where: { schoolId_studentId_guardianId: { schoolId, studentId: student.id, guardianId: byNumber.id } },
        create: { schoolId, studentId: student.id, guardianId: byNumber.id, isPrimary: links.length === 0 },
        update: {},
      });
      return res.json({ guardian: byNumber, linked: true });
    }
    if (links.length) {
      // Primary guardian ka number badlo. Dhyaan: guardian dusre
      // bacche se bhi juda ho sakta hai — number wahan bhi
      // badlega, jo sahi hai (parent ek hi hai).
      const guardian = await prisma.guardian.update({
        where: { id: links[0].guardianId },
        data: { phone },
      });
      return res.json({ guardian, updated: true });
    }
    const guardian = await prisma.guardian.create({
      data: {
        schoolId,
        fullName: String(req.body?.fullName || student.fatherName || student.motherName || "Parent").trim(),
        phone,
      },
    });
    await prisma.studentGuardian.create({
      data: { schoolId, studentId: student.id, guardianId: guardian.id, isPrimary: true },
    });
    return res.status(201).json({ guardian, created: true });
  })
);

// Phase 99: Transfer Certificate — baccha naam katwaye to TC
// yahi se banta hai, number series school-wise apne aap chalti
// hai, aur student LEFT mark ho jata hai (record rehta hai).
async function tcTableReady() {
  try {
    const rows = await prisma.$queryRaw`
      SELECT 1 AS ok FROM information_schema.tables
      WHERE table_name = 'TransferCertificate' LIMIT 1`;
    return rows.length > 0;
  } catch { return false; }
}
router.post(
  "/:schoolId/students/:studentId/tc",
  requireAuth,
  requireSchool(WRITE),
  asyncRoute(async (req, res) => {
    const schoolId = req.params.schoolId;
    const student = await prisma.student.findFirst({
      where: { id: req.params.studentId, schoolId },
      include: { classroom: { select: { name: true, section: true } } },
    });
    if (!student) return res.status(404).json({ error: "STUDENT_NOT_FOUND" });
    if (!(await tcTableReady())) return res.status(503).json({ error: "DB_UPDATE_NEEDED" });
    const existing = await prisma.$queryRaw`
      SELECT "tcNo" FROM "TransferCertificate"
      WHERE "schoolId" = ${schoolId} AND "studentId" = ${student.id} LIMIT 1`;
    if (existing.length) return res.status(409).json({ error: "TC_ALREADY_ISSUED", tcNo: existing[0].tcNo });
    const countRows = await prisma.$queryRaw`
      SELECT COUNT(*)::int AS n FROM "TransferCertificate" WHERE "schoolId" = ${schoolId}`;
    const year = new Date().getFullYear();
    const tcNo = `TC-${year}-${String((countRows[0]?.n || 0) + 1).padStart(3, "0")}`;
    const leavingDate = req.body?.leavingDate || new Date().toISOString().slice(0, 10);
    const classLabel = student.classroom
      ? `${student.classroom.name}${student.classroom.section ? "-" + student.classroom.section : ""}` : null;
    const id = `tc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
    await prisma.$executeRaw`
      INSERT INTO "TransferCertificate"
        ("id", "schoolId", "studentId", "tcNo", "leavingDate", "reason", "conduct", "duesClear", "classLabel")
      VALUES (${id}, ${schoolId}, ${student.id}, ${tcNo}, ${leavingDate}::date,
        ${req.body?.reason || null}, ${req.body?.conduct || "Good"},
        ${req.body?.duesClear !== false}, ${classLabel})`;
    await prisma.student.update({ where: { id: student.id }, data: { status: "LEFT" } });
    return res.status(201).json({
      tc: { id, tcNo, leavingDate, reason: req.body?.reason || null,
        conduct: req.body?.conduct || "Good", duesClear: req.body?.duesClear !== false, classLabel },
    });
  })
);
router.get(
  "/:schoolId/students/:studentId/tc",
  requireAuth,
  requireSchool(WRITE),
  asyncRoute(async (req, res) => {
    if (!(await tcTableReady())) return res.json({ tc: null });
    const rows = await prisma.$queryRaw`
      SELECT "id", "tcNo", "leavingDate"::text AS "leavingDate", "reason", "conduct",
             "duesClear", "classLabel", "createdAt"
      FROM "TransferCertificate"
      WHERE "schoolId" = ${req.params.schoolId} AND "studentId" = ${req.params.studentId}
      ORDER BY "createdAt" DESC LIMIT 1`;
    return res.json({ tc: rows[0] || null });
  })
);

// Phase 108: TC galti se issue ho jaye to wapas — TC record
// delete, student dobara ACTIVE. Sirf admin.
router.delete(
  "/:schoolId/students/:studentId/tc",
  requireAuth,
  requireSchool(WRITE),
  asyncRoute(async (req, res) => {
    const schoolId = req.params.schoolId;
    const student = await prisma.student.findFirst({
      where: { id: req.params.studentId, schoolId }, select: { id: true, status: true },
    });
    if (!student) return res.status(404).json({ error: "STUDENT_NOT_FOUND" });
    if (!(await tcTableReady())) return res.status(503).json({ error: "DB_UPDATE_NEEDED" });
    await prisma.$executeRaw`
      DELETE FROM "TransferCertificate"
      WHERE "schoolId" = ${schoolId} AND "studentId" = ${student.id}`;
    if (student.status === "LEFT") {
      await prisma.student.update({ where: { id: student.id }, data: { status: "ACTIVE" } });
    }
    return res.json({ ok: true });
  })
);

router.patch(
  "/:schoolId/students/:studentId",
  requireAuth,
  requireSchool(WRITE),
  asyncRoute(async (req, res) => {
    const schoolId = req.params.schoolId;
    const target = await prisma.student.findFirst({
      where: { id: req.params.studentId, schoolId },
      select: {
        id: true, fullName: true, admissionNo: true, classroomId: true,
        classroom: { select: { id: true, name: true, section: true } },
      },
    });
    if (!target) return res.status(404).json({ error: "STUDENT_NOT_FOUND" });
    const body = req.body || {};
    const data = {};
    if (body.fullName !== undefined) {
      const name = typeof body.fullName === "string" ? body.fullName.trim() : "";
      if (!name) return res.status(400).json({ error: "FULL_NAME_REQUIRED" });
      data.fullName = name;
    }
    for (const f of ["gender", "fatherName", "motherName", "address", "rollNo", "photoUrl"]) {
      const v = optStr(body, f);
      if (v && typeof v === "object") return res.status(400).json({ error: v.error });
      if (v !== undefined) data[f] = v;
    }
    if (!(await familyFieldsReady())) { delete data.fatherName; delete data.motherName; delete data.address; }
    // Class transfer (WS6): validate the destination classroom
    // belongs to THIS school before anything is written.
    let transfer = null;
    if (body.classroomId !== undefined) {
      const nextClassroomId = body.classroomId || null;
      data.classroomId = nextClassroomId;
      if (nextClassroomId !== target.classroomId) {
        let toClassroom = null;
        if (nextClassroomId) {
          toClassroom = await prisma.classroom.findFirst({
            where: { id: nextClassroomId, schoolId },
            select: { id: true, name: true, section: true },
          });
          if (!toClassroom) return res.status(400).json({ error: "CLASSROOM_NOT_IN_SCHOOL" });
        }
        transfer = { toClassroom };
      }
    }
    // Admission correction (WS6): trimmed + unique within school.
    let admissionChange = null;
    if (body.admissionNo !== undefined) {
      if (typeof body.admissionNo !== "string") {
        return res.status(400).json({ error: "ADMISSION_NO_MUST_BE_A_STRING" });
      }
      const nextAdmissionNo = body.admissionNo.trim();
      if (!nextAdmissionNo) return res.status(400).json({ error: "ADMISSION_NO_REQUIRED" });
      if (nextAdmissionNo !== target.admissionNo) {
        const clash = await prisma.student.findFirst({
          where: { schoolId, admissionNo: nextAdmissionNo, id: { not: target.id } },
          select: { id: true },
        });
        if (clash) return res.status(409).json({ error: "ADMISSION_NO_TAKEN" });
        admissionChange = { from: target.admissionNo, to: nextAdmissionNo };
        data.admissionNo = nextAdmissionNo;
      }
    }
    if (body.academicYearId !== undefined) data.academicYearId = body.academicYearId || null;
    if (body.dateOfBirth !== undefined) {
      if (!body.dateOfBirth) data.dateOfBirth = null;
      else {
        const d = new Date(body.dateOfBirth);
        if (Number.isNaN(d.getTime())) return res.status(400).json({ error: "INVALID_DATE_OF_BIRTH" });
        data.dateOfBirth = d;
      }
    }
    if (body.status !== undefined) {
      if (!["ACTIVE", "INACTIVE", "LEFT", "SUSPENDED"].includes(body.status)) {
        return res.status(400).json({ error: "INVALID_STATUS" });
      }
      data.status = body.status;
    }
    const select = {
      id: true, schoolId: true, fullName: true, admissionNo: true, rollNo: true,
      photoUrl: true, gender: true, dateOfBirth: true, status: true,
      classroomId: true, academicYearId: true, createdAt: true, updatedAt: true,
    };
    for (const f of ["fatherName", "motherName", "address"]) if (f in data) select[f] = true;
    const student = await prisma.student.update({ where: { id: target.id }, data, select });
    // Audit AFTER the update (sequential awaits, no transaction —
    // pooler connection_limit=1 discipline, same as memberRemoval).
    if (transfer) {
      await prisma.auditLog.create({
        data: {
          schoolId,
          actorUserId: req.user.id,
          action: "STUDENT_TRANSFERRED",
          entityType: "Student",
          entityId: target.id,
          metadata: {
            studentName: target.fullName,
            fromClassroomId: target.classroomId || null,
            fromClassLabel: target.classroom ? classLabel(target.classroom) : null,
            toClassroomId: data.classroomId || null,
            toClassLabel: transfer.toClassroom ? classLabel(transfer.toClassroom) : null,
          },
        },
      });
    }
    if (admissionChange) {
      await prisma.auditLog.create({
        data: {
          schoolId,
          actorUserId: req.user.id,
          action: "STUDENT_ADMISSION_CORRECTED",
          entityType: "Student",
          entityId: target.id,
          metadata: {
            studentName: target.fullName,
            oldAdmissionNo: admissionChange.from,
            newAdmissionNo: admissionChange.to,
          },
        },
      });
    }
    return res.json({ student });
  })
);

// --- Guardians --------------------------------------------------------------------
router.post(
  "/:schoolId/guardians",
  requireAuth,
  requireSchool(WRITE),
  asyncRoute(async (req, res) => {
    const missing = requireFields(req.body, ["fullName"]);
    if (missing) return res.status(400).json({ error: "MISSING_FIELDS", missing });
    const guardian = await prisma.guardian.create({
      data: {
        schoolId: req.params.schoolId,
        fullName: req.body.fullName,
        phone: req.body.phone,
        email: req.body.email,
        relationship: req.body.relationship,
        userId: req.body.userId,
      },
    });
    return res.status(201).json({ guardian });
  })
);

router.post(
  "/:schoolId/students/:studentId/guardians",
  requireAuth,
  requireSchool(WRITE),
  asyncRoute(async (req, res) => {
    const missing = requireFields(req.body, ["guardianId"]);
    if (missing) return res.status(400).json({ error: "MISSING_FIELDS", missing });
    // Composite FKs in the DB also reject cross-school links (P2003 -> 409).
    const link = await prisma.studentGuardian.create({
      data: {
        schoolId: req.params.schoolId,
        studentId: req.params.studentId,
        guardianId: req.body.guardianId,
        relation: req.body.relation,
        isPrimary: !!req.body.isPrimary,
      },
    });
    return res.status(201).json({ link });
  })
);

router.get(
  "/:schoolId/guardians",
  requireAuth,
  requireSchool(WRITE),
  asyncRoute(async (req, res) => {
    const guardians = await prisma.guardian.findMany({
      where: { schoolId: req.params.schoolId },
      include: { studentLinks: { select: { studentId: true, isPrimary: true, student: { select: { fullName: true, admissionNo: true, classroom: { select: { name: true, section: true } } } } } } },
      orderBy: { fullName: "asc" },
    });
    return res.json({ guardians });
  })
);

// --- Parent self-service -----------------------------------------------------------
router.get(
  "/:schoolId/my-children",
  requireAuth,
  requireSchool(["PARENT"]),
  asyncRoute(async (req, res) => {
    const schoolId = req.params.schoolId;
    const guardians = await prisma.guardian.findMany({
      where: { schoolId, userId: req.user.id },
      select: {
        id: true,
        studentLinks: {
          select: {
            student: {
              select: {
                ...(await studentScalars()),
                classroom: true,
                attendances: { orderBy: { localDate: "desc" }, take: 30 },
              },
            },
          },
        },
      },
    });
    const children = guardians.flatMap((g) => g.studentLinks.map((l) => l.student));
    return res.json({ children });
  })
);

// Phase 48: parent apne bacche ki ID-card wali jaankari KHUD bhar /
// badal sakta hai (shakir: 'parent apne child ki information khud
// fill kre — name, class, address, blood group, etc jo bhi unke ID
// card pr hota h'). Sirf whitelist fields; admission no. aur IDs
// band. Baccha caller ki guardian-link se juda hona chahiye.
router.patch(
  "/:schoolId/my-children/:studentId",
  requireAuth,
  requireSchool(["PARENT"]),
  asyncRoute(async (req, res) => {
    const { schoolId, studentId } = req.params;
    const guardians = await prisma.guardian.findMany({
      where: { schoolId, userId: req.user.id },
      select: { studentLinks: { select: { studentId: true } } },
    });
    const linked = new Set(guardians.flatMap((g) => g.studentLinks.map((l) => l.studentId)));
    if (!linked.has(studentId)) return res.status(404).json({ error: "CHILD_NOT_FOUND" });
    const b = req.body || {};
    const data = {};
    const str = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : undefined);
    if (b.fullName !== undefined) {
      const v = str(b.fullName, 80);
      if (!v || v.length < 2) return res.status(400).json({ error: "NAME_REQUIRED" });
      data.fullName = v;
    }
    if (b.classroomId !== undefined) {
      if (b.classroomId === null || b.classroomId === "") data.classroomId = null;
      else {
        const room = await prisma.classroom.findFirst({ where: { id: b.classroomId, schoolId }, select: { id: true } });
        if (!room) return res.status(400).json({ error: "CLASS_NOT_FOUND" });
        data.classroomId = room.id;
      }
    }
    if (b.dateOfBirth !== undefined) {
      if (!b.dateOfBirth) data.dateOfBirth = null;
      else {
        const d = new Date(b.dateOfBirth);
        if (Number.isNaN(d.getTime())) return res.status(400).json({ error: "BAD_DOB" });
        data.dateOfBirth = d;
      }
    }
    if (b.gender !== undefined) data.gender = str(b.gender, 20) || null;
    if (b.bloodGroup !== undefined) {
      const v = str(b.bloodGroup, 4);
      if (v && !["A+", "A-", "B+", "B-", "O+", "O-", "AB+", "AB-"].includes(v)) return res.status(400).json({ error: "BAD_BLOOD_GROUP" });
      if (v && !(await bloodGroupReady())) return res.status(503).json({ error: "SETUP_PENDING" });
      data.bloodGroup = v || null;
    }
    if (b.fatherName !== undefined) data.fatherName = str(b.fatherName, 80) || null;
    if (b.motherName !== undefined) data.motherName = str(b.motherName, 80) || null;
    if (b.address !== undefined) data.address = str(b.address, 300) || null;
    if (b.photoUrl !== undefined) {
      if (!b.photoUrl) data.photoUrl = null;
      else if (typeof b.photoUrl === "string" && (/^https:\/\//.test(b.photoUrl) || /^data:image\/(png|jpeg|webp);base64,/.test(b.photoUrl)) && b.photoUrl.length <= 350000) data.photoUrl = b.photoUrl;
      else return res.status(400).json({ error: "BAD_PHOTO" });
    }
    if (!Object.keys(data).length) return res.status(400).json({ error: "NOTHING_TO_UPDATE" });
    const student = await prisma.student.update({
      where: { id: studentId },
      data,
      select: { ...(await studentScalars()), classroom: true },
    });
    return res.json({ student });
  })
);

// Parent communication preferences (consent per channel).
router.put(
  "/:schoolId/my-consents",
  requireAuth,
  requireSchool(["PARENT"]),
  asyncRoute(async (req, res) => {
    const missing = requireFields(req.body, ["channel"]);
    if (missing) return res.status(400).json({ error: "MISSING_FIELDS", missing });
    const guardians = await prisma.guardian.findMany({
      where: { schoolId: req.params.schoolId, userId: req.user.id },
      select: { id: true },
    });
    if (!guardians.length) return res.status(404).json({ error: "NO_GUARDIAN_PROFILE" });
    const results = [];
    for (const g of guardians) {
      results.push(
        await prisma.communicationConsent.upsert({
          where: { schoolId_guardianId_channel: { schoolId: req.params.schoolId, guardianId: g.id, channel: req.body.channel } },
          create: { schoolId: req.params.schoolId, guardianId: g.id, channel: req.body.channel, optedIn: req.body.optedIn !== false, source: "app-settings" },
          update: { optedIn: req.body.optedIn !== false, source: "app-settings" },
        })
      );
    }
    return res.json({ consents: results });
  })
);

// Phase 139: father name khaali ho to guardian hi father mana
// jata hai (shakir ka niyam) — ek click me sab bhar do, jo pehle
// se bhara hai use haath nahi lagta.
router.post(
  "/:schoolId/students/father-from-guardian",
  requireAuth,
  requireSchool(WRITE),
  asyncRoute(async (req, res) => {
    const schoolId = req.params.schoolId;
    const students = await prisma.student.findMany({
      where: { schoolId, OR: [{ fatherName: null }, { fatherName: "" }] },
      select: { id: true, guardianLinks: { select: { guardian: { select: { fullName: true } } }, take: 1 } },
    });
    let filled = 0;
    for (const st of students) {
      const name = st.guardianLinks[0]?.guardian?.fullName;
      if (!name) continue;
      await prisma.student.update({ where: { id: st.id }, data: { fatherName: name } });
      filled++;
    }
    return res.json({ ok: true, filled });
  })
);

// --- Teachers, assignments, incharge -------------------------------------------------
router.post(
  "/:schoolId/teachers",
  requireAuth,
  requireSchool(WRITE),
  asyncRoute(async (req, res) => {
    const missing = requireFields(req.body, ["membershipId", "displayName"]);
    if (missing) return res.status(400).json({ error: "MISSING_FIELDS", missing });
    const membership = await prisma.schoolMembership.findFirst({
      where: { id: req.body.membershipId, schoolId: req.params.schoolId },
    });
    if (!membership) return res.status(404).json({ error: "MEMBERSHIP_NOT_FOUND_IN_SCHOOL" });
    const teacher = await prisma.teacherProfile.create({
      data: {
        schoolId: req.params.schoolId,
        membershipId: req.body.membershipId,
        displayName: req.body.displayName,
        photoUrl: req.body.photoUrl,
        approvedContactChannel: req.body.approvedContactChannel,
        isVisibleToParents: req.body.isVisibleToParents !== false,
      },
    });
    const memberUser = await prisma.user.findFirst({ where: { memberships: { some: { id: membership.id } } }, select: { phone: true } });
    await ensureMobilePin(req.params.schoolId, teacher, memberUser?.phone);
    return res.status(201).json({ teacher });
  })
);

// Phase 96: teacher/staff detail (address, father/husband name)
// raw columns me; columns live na hon to saaf error, data nahi girta.
router.patch(
  "/:schoolId/teachers/:teacherProfileId/detail",
  requireAuth,
  requireSchool(WRITE),
  asyncRoute(async (req, res) => {
    const teacher = await prisma.teacherProfile.findFirst({
      where: { id: req.params.teacherProfileId, schoolId: req.params.schoolId },
    });
    if (!teacher) return res.status(404).json({ error: "TEACHER_NOT_FOUND" });
    if (req.body?.dateOfBirth !== undefined && await teacherDobReady()) {
      const dob = req.body.dateOfBirth ? new Date(req.body.dateOfBirth) : null;
      await prisma.$executeRaw`UPDATE "TeacherProfile" SET "dateOfBirth" = ${dob} WHERE "id" = ${teacher.id}`;
      if (req.body.address === undefined && req.body.guardianName === undefined && !req.body.photoUrl) return res.json({ ok: true, dateOfBirth: req.body.dateOfBirth || null });
    }
    if (typeof req.body?.photoUrl === "string" && req.body.photoUrl) {
      if (req.body.photoUrl.length > 350000) return res.status(400).json({ error: "PHOTO_TOO_LARGE" });
      await prisma.teacherProfile.update({ where: { id: teacher.id }, data: { photoUrl: req.body.photoUrl } });
      if (req.body.address === undefined && req.body.guardianName === undefined) return res.json({ ok: true, photoUrl: true });
    }
    if (req.body?.designation !== undefined && await designationReady()) {
      const desig = typeof req.body.designation === "string" ? req.body.designation.trim() || null : null;
      await prisma.$executeRaw`UPDATE "TeacherProfile" SET "designation" = ${desig} WHERE "id" = ${teacher.id}`;
      if (req.body.address === undefined && req.body.guardianName === undefined) return res.json({ ok: true, designation: desig });
    }
    if (!(await teacherDetailReady())) return res.status(503).json({ error: "DB_UPDATE_NEEDED" });
    const address = typeof req.body?.address === "string" ? req.body.address.trim() || null : null;
    const guardianName = typeof req.body?.guardianName === "string" ? req.body.guardianName.trim() || null : null;
    await prisma.$executeRaw`
      UPDATE "TeacherProfile" SET "address" = ${address}, "guardianName" = ${guardianName}
      WHERE "id" = ${teacher.id}`;
    return res.json({ ok: true, address, guardianName });
  })
);

// Phase 96: staff helper — koi login/access nahi, sirf naam +
// detail + machine PIN. Machine se PIN number aata hai, app usi
// se match karke attendance lagati hai (teacher wala hi raasta).
router.post(
  "/:schoolId/staff-helpers",
  requireAuth,
  requireSchool(WRITE),
  asyncRoute(async (req, res) => {
    const fullName = String(req.body?.fullName || "").trim();
    if (!fullName) return res.status(400).json({ error: "MISSING_FIELDS", missing: ["fullName"] });
    const schoolId = req.params.schoolId;
    const phoneDigits = String(req.body?.phone || "").replace(/\D/g, "").slice(-10);
    const phoneTaken = phoneDigits.length === 10
      ? await prisma.user.findFirst({ where: { phone: phoneDigits }, select: { id: true } }) : null;
    const user = await prisma.user.create({
      data: {
        email: `helper.${randomToken(8).toLowerCase()}@otp.smartschool.app`,
        phone: phoneDigits.length === 10 && !phoneTaken ? phoneDigits : undefined,
        fullName,
        passwordHash: await hashPassword(randomToken(24)),
      },
    });
    const membership = await prisma.schoolMembership.create({
      data: { schoolId, userId: user.id, role: "STAFF" },
    });
    const teacher = await prisma.teacherProfile.create({
      data: { schoolId, membershipId: membership.id, displayName: fullName, isVisibleToParents: false },
    });
    if (await teacherDetailReady()) {
      const address = typeof req.body?.address === "string" ? req.body.address.trim() || null : null;
      const guardianName = typeof req.body?.guardianName === "string" ? req.body.guardianName.trim() || null : null;
      await prisma.$executeRaw`
        UPDATE "TeacherProfile" SET "address" = ${address}, "guardianName" = ${guardianName}
        WHERE "id" = ${teacher.id}`;
    }
    const designation = typeof req.body?.designation === "string" ? req.body.designation.trim() || null : null;
    if (designation && await designationReady()) {
      await prisma.$executeRaw`UPDATE "TeacherProfile" SET "designation" = ${designation} WHERE "id" = ${teacher.id}`;
    }
    await ensureMobilePin(schoolId, teacher, req.body?.phone);
    return res.status(201).json({ teacher: { id: teacher.id, displayName: fullName, role: "STAFF", designation } });
  })
);

router.get(
  "/:schoolId/teachers",
  requireAuth,
  requireSchool(READ),
  asyncRoute(async (req, res) => {
    const where = { schoolId: req.params.schoolId, status: "ACTIVE" };
    // Parents only ever see school-approved, visible profiles.
    if (req.membership.role === "PARENT") where.isVisibleToParents = true;
    const teachers = await prisma.teacherProfile.findMany({
      where,
      include: {
        classAssignments: { include: { classroom: true, subject: true } },
        inchargeAssignments: { where: { effectiveTo: null }, include: { classroom: true } },
        // Phase 86: teacher ka mobile OTP-login ki chabi hai —
        // staff ko card par dikhe/edit ho. Parent ko kabhi nahi.
        membership: { select: { role: true, user: { select: { phone: true } } } },
      },
      orderBy: { displayName: "asc" },
    });
    const isParent = req.membership.role === "PARENT";
    // Phase 87: fingerprint PIN / RFID card hai ya nahi (sirf
    // last-4, staff ko) — teacher card par status dikhane ke liye.
    const credByTeacher = new Map();
    if (!isParent && (await cardUidValueReady())) {
      const withPurpose = await cardPurposeReady();
      const rows = withPurpose
        ? await prisma.$queryRaw`
            SELECT "teacherProfileId" AS tid, "uidLast4" AS last4, "purpose" AS p
            FROM "CardCredential"
            WHERE "schoolId" = ${req.params.schoolId} AND "ownerType" = 'STAFF'
              AND "kind" = 'NFC' AND "status" = 'ACTIVE'`
        : await prisma.$queryRaw`
            SELECT "teacherProfileId" AS tid, "uidLast4" AS last4, NULL AS p
            FROM "CardCredential"
            WHERE "schoolId" = ${req.params.schoolId} AND "ownerType" = 'STAFF'
              AND "kind" = 'NFC' AND "status" = 'ACTIVE'`;
      for (const r of rows) {
        const cur = credByTeacher.get(r.tid) || {};
        if (r.p === "CARD") cur.cardLast4 = r.last4;
        else cur.pinLast4 = r.last4;
        credByTeacher.set(r.tid, cur);
      }
    }
    // Phase 96: address + father/husband name (raw columns, sirf staff ko)
    const detailByTeacher = new Map();
    if (!isParent && (await teacherDetailReady())) {
      const rows = await prisma.$queryRaw`
        SELECT "id" AS tid, "address" AS addr, "guardianName" AS gname
        FROM "TeacherProfile" WHERE "schoolId" = ${req.params.schoolId}`;
      for (const r of rows) detailByTeacher.set(r.tid, r);
    }
    if (!isParent && (await teacherDobReady())) {
      const rows = await prisma.$queryRaw`
        SELECT "id" AS tid, "dateOfBirth" AS dob
        FROM "TeacherProfile" WHERE "schoolId" = ${req.params.schoolId}`;
      for (const r of rows) detailByTeacher.set(r.tid, { ...(detailByTeacher.get(r.tid) || {}), dob: r.dob });
    }
    if (!isParent && (await designationReady())) {
      const rows = await prisma.$queryRaw`
        SELECT "id" AS tid, "designation" AS desig
        FROM "TeacherProfile" WHERE "schoolId" = ${req.params.schoolId}`;
      for (const r of rows) detailByTeacher.set(r.tid, { ...(detailByTeacher.get(r.tid) || {}), desig: r.desig });
    }
    return res.json({
      teachers: teachers.map(({ membership, ...t }) => ({
        ...t,
        role: membership?.role || "TEACHER",
        address: detailByTeacher.get(t.id)?.addr || null,
        designation: detailByTeacher.get(t.id)?.desig || null,
        dateOfBirth: detailByTeacher.get(t.id)?.dob || null,
        guardianName: detailByTeacher.get(t.id)?.gname || null,
        phone: isParent ? null : membership?.user?.phone || null,
        pinLast4: credByTeacher.get(t.id)?.pinLast4 || null,
        cardLast4: credByTeacher.get(t.id)?.cardLast4 || null,
      })),
    });
  })
);

router.post(
  "/:schoolId/teacher-assignments",
  requireAuth,
  requireSchool(WRITE),
  asyncRoute(async (req, res) => {
    const missing = requireFields(req.body, ["teacherId", "classroomId", "subjectId", "academicYearId"]);
    if (missing) return res.status(400).json({ error: "MISSING_FIELDS", missing });
    const assignment = await prisma.teacherClassAssignment.create({
      data: { schoolId: req.params.schoolId, ...pick(req.body, ["teacherId", "classroomId", "subjectId", "academicYearId"]) },
    });
    return res.status(201).json({ assignment });
  })
);

router.post(
  "/:schoolId/class-incharge",
  requireAuth,
  requireSchool(WRITE),
  asyncRoute(async (req, res) => {
    const missing = requireFields(req.body, ["teacherId", "classroomId", "academicYearId", "effectiveFrom"]);
    if (missing) return res.status(400).json({ error: "MISSING_FIELDS", missing });
    // Phase 134: ek teacher ek hi class ka incharge — purani
    // assignment band karke nayi lagti hai (edit se badal sakte hain).
    await prisma.classInchargeAssignment.updateMany({
      where: { schoolId: req.params.schoolId, teacherId: req.body.teacherId, effectiveTo: null },
      data: { effectiveTo: new Date() },
    });
    const assignment = await prisma.classInchargeAssignment.create({
      data: {
        schoolId: req.params.schoolId,
        teacherId: req.body.teacherId,
        classroomId: req.body.classroomId,
        academicYearId: req.body.academicYearId,
        effectiveFrom: new Date(req.body.effectiveFrom),
        effectiveTo: req.body.effectiveTo ? new Date(req.body.effectiveTo) : null,
      },
    });
    return res.status(201).json({ assignment });
  })
);

// --- Devices (gate scanners) ---------------------------------------------------------
router.post(
  "/:schoolId/devices",
  requireAuth,
  requireSchool(WRITE),
  asyncRoute(async (req, res) => {
    const missing = requireFields(req.body, ["name"]);
    if (missing) return res.status(400).json({ error: "MISSING_FIELDS", missing });
    const deviceKey = randomToken();
    const device = await prisma.device.create({
      data: { schoolId: req.params.schoolId, name: req.body.name, deviceKeyHash: hashToken(deviceKey) },
    });
    // The raw key is shown exactly once; only its hash is stored.
    return res.status(201).json({ device: { id: device.id, name: device.name, status: device.status }, deviceKey });
  })
);

router.get(
  "/:schoolId/devices",
  requireAuth,
  requireSchool(WRITE),
  asyncRoute(async (req, res) => {
    const devices = await prisma.device.findMany({
      where: { schoolId: req.params.schoolId },
      select: { id: true, name: true, status: true, lastSeenAt: true },
    });
    if (await deviceSerialReady()) {
      try {
        const rows = await prisma.$queryRaw`SELECT "id", "serialNo" FROM "Device" WHERE "schoolId" = ${req.params.schoolId}`;
        const byId = Object.fromEntries(rows.map((r) => [r.id, r.serialNo]));
        for (const d of devices) d.serialNo = byId[d.id] || null;
      } catch { /* serial display only */ }
    }
    return res.json({ devices });
  })
);

// Phase 78: bind a gate machine to this school by its serial number (the
// SN printed on the device / shown in its menu), and push the app's card
// list to it (sync).
router.patch(
  "/:schoolId/devices/:deviceId/serial",
  requireAuth,
  requireSchool(WRITE),
  asyncRoute(async (req, res) => {
    if (!(await deviceSerialReady())) return res.status(503).json({ error: "DEVICE_SYNC_NOT_READY" });
    const serialNo = String(req.body?.serialNo || "").trim();
    // Phase 110: khaali serial = machine unbind (dusri school me
    // lagane ke liye pehle yahan se hatana padta hai).
    if (serialNo && !/^[A-Za-z0-9-]{4,32}$/.test(serialNo)) return res.status(400).json({ error: "INVALID_SERIAL" });
    const device = await prisma.device.findFirst({ where: { id: req.params.deviceId, schoolId: req.params.schoolId }, select: { id: true } });
    if (!device) return res.status(404).json({ error: "DEVICE_NOT_FOUND" });
    if (!serialNo) {
      await prisma.$executeRaw`UPDATE "Device" SET "serialNo" = NULL WHERE "id" = ${device.id}`;
      return res.json({ ok: true, serialNo: null });
    }
    try {
      await prisma.$executeRaw`UPDATE "Device" SET "serialNo" = ${serialNo} WHERE "id" = ${device.id}`;
    } catch (e) {
      if (String(e?.message || "").includes("Device_serialNo_key") || String(e?.message || "").includes("duplicate key")) {
        return res.status(409).json({ error: "SERIAL_IN_USE" });
      }
      throw e;
    }
    return res.json({ ok: true, serialNo });
  })
);

router.post(
  "/:schoolId/devices/:deviceId/sync",
  requireAuth,
  requireSchool(WRITE),
  asyncRoute(async (req, res) => {
    const device = await prisma.device.findFirst({ where: { id: req.params.deviceId, schoolId: req.params.schoolId }, select: { id: true } });
    if (!device) return res.status(404).json({ error: "DEVICE_NOT_FOUND" });
    const r = await queueFullSync(req.params.schoolId, device.id);
    if (!r.ready) return res.status(503).json({ error: "DEVICE_SYNC_NOT_READY" });
    return res.json({ ok: true, queued: r.queued, skipped: r.skipped });
  })
);

router.post(
  "/:schoolId/devices/:deviceId/clear-foreign",
  requireAuth,
  requireSchool(WRITE),
  asyncRoute(async (req, res) => {
    const device = await prisma.device.findFirst({ where: { id: req.params.deviceId, schoolId: req.params.schoolId }, select: { id: true } });
    if (!device) return res.status(404).json({ error: "DEVICE_NOT_FOUND" });
    const cleared = await queueClearForeignUsers(req.params.schoolId, device.id);
    if (!cleared.ready) return res.status(503).json({ error: "DEVICE_SYNC_NOT_READY" });
    return res.json({ ok: true, deleted: cleared.deleted });
  })
);

// --- ID cards (QR) ---------------------------------------------------------------------
router.post(
  "/:schoolId/cards",
  requireAuth,
  requireSchool(WRITE),
  asyncRoute(async (req, res) => {
    const missing = requireFields(req.body, ["ownerType"]);
    if (missing) return res.status(400).json({ error: "MISSING_FIELDS", missing });
    if (req.body.ownerType === "STUDENT" && !req.body.studentId)
      return res.status(400).json({ error: "STUDENT_ID_REQUIRED" });
    if (req.body.ownerType === "STAFF" && !req.body.teacherProfileId)
      return res.status(400).json({ error: "TEACHER_PROFILE_ID_REQUIRED" });
    const token = randomToken();
    const card = await prisma.cardCredential.create({
      data: {
        schoolId: req.params.schoolId,
        ownerType: req.body.ownerType,
        studentId: req.body.studentId,
        teacherProfileId: req.body.teacherProfileId,
        tokenHash: hashToken(token),
      },
    });
    // QR payload = this opaque token only. Shown once at issuance; DB holds its hash.
    return res.status(201).json({ card: { id: card.id, ownerType: card.ownerType, status: card.status }, qrToken: token });
  })
);

router.post(
  "/:schoolId/cards/:cardId/revoke",
  requireAuth,
  requireSchool(WRITE),
  asyncRoute(async (req, res) => {
    const before = await prisma.cardCredential.findFirst({
      where: { id: req.params.cardId, schoolId: req.params.schoolId, status: "ACTIVE" },
      select: { id: true, kind: true },
    });
    const card = await prisma.cardCredential.updateMany({
      where: { id: req.params.cardId, schoolId: req.params.schoolId, status: "ACTIVE" },
      data: { status: "REVOKED", revokedAt: new Date(), revokeReason: req.body?.reason || "revoked" },
    });
    if (!card.count) return res.status(404).json({ error: "ACTIVE_CARD_NOT_FOUND" });
    if (before?.kind === "NFC") {
      const pin = await readCardUidValue(before.id);
      if (pin) await queueUserDelete(req.params.schoolId, pin);
    }
    return res.json({ ok: true });
  })
);

router.post(
  "/:schoolId/cards/:cardId/replace",
  requireAuth,
  requireSchool(WRITE),
  asyncRoute(async (req, res) => {
    const old = await prisma.cardCredential.findFirst({
      where: { id: req.params.cardId, schoolId: req.params.schoolId },
    });
    if (!old) return res.status(404).json({ error: "CARD_NOT_FOUND" });
    const token = randomToken();
    const [card] = await prisma.$transaction([
      prisma.cardCredential.update({
        where: { id: old.id },
        data: { status: "REPLACED", revokedAt: new Date(), revokeReason: req.body?.reason || "replaced" },
      }),
      prisma.cardCredential.create({
        data: {
          schoolId: old.schoolId,
          ownerType: old.ownerType,
          studentId: old.studentId,
          teacherProfileId: old.teacherProfileId,
          tokenHash: hashToken(token),
        },
      }),
    ]).then((r) => [r[1]]);
    return res.status(201).json({ card: { id: card.id, status: card.status }, qrToken: token });
  })
);

// --- NFC cards (Phase 74) -------------------------------------------------------------
// A student's NFC card is a CardCredential of kind NFC whose token is the
// hash of "nfc:<UID>". One row per physical card, forever: re-issuing a found
// card reactivates its row; linking a NEW card replaces the student's other
// active NFC cards. The UID itself is never stored — only its hash + last 4.
router.post(
  "/:schoolId/nfc-cards",
  requireAuth,
  requireSchool(WRITE),
  asyncRoute(async (req, res) => {
    const missing = requireFields(req.body, ["studentId", "uid"]);
    if (missing) return res.status(400).json({ error: "MISSING_FIELDS", missing });
    const uid = normalizeNfcUid(req.body.uid);
    if (!uid) return res.status(400).json({ error: "INVALID_NFC_UID" });
    const schoolId = req.params.schoolId;
    const student = await prisma.student.findFirst({ where: { id: req.body.studentId, schoolId } });
    if (!student) return res.status(404).json({ error: "STUDENT_NOT_FOUND" });
    const tokenHash = hashToken(nfcToken(uid));
    const existing = await prisma.cardCredential.findUnique({ where: { tokenHash } });
    // Phase 113: revoke ho chuka card dusri school me link ho sakta
    // hai (machine/card school badle to). Sirf ACTIVE card rokta hai.
    if (existing && existing.schoolId !== schoolId && existing.status === "ACTIVE") return res.status(409).json({ error: "NFC_CARD_IN_USE" });
    if (existing && existing.status === "ACTIVE") {
      if (existing.studentId !== student.id) return res.status(409).json({ error: "NFC_CARD_IN_USE" });
      await storeCardUidValue(existing.id, uid);
      await queueUserUpsert(schoolId, { pin: uid, name: student.fullName, cardNo: uid });
      return res.json({ card: { id: existing.id, kind: "NFC", status: existing.status, uidLast4: existing.uidLast4, issuedAt: existing.issuedAt }, alreadyLinked: true });
    }
    // Resolve the student's other active NFC cards BEFORE the transaction
    // (pooler rule: no global queries inside a tx callback).
    const others = await prisma.cardCredential.findMany({
      where: { schoolId, studentId: student.id, kind: "NFC", status: "ACTIVE", ...(existing ? { NOT: { id: existing.id } } : {}) },
      select: { id: true },
    });
    const card = await prisma.$transaction(async (tx) => {
      if (others.length) {
        await tx.cardCredential.updateMany({
          where: { id: { in: others.map((c) => c.id) } },
          data: { status: "REPLACED", revokedAt: new Date(), revokeReason: "replaced by a new NFC card" },
        });
      }
      if (existing) {
        return tx.cardCredential.update({
          where: { id: existing.id },
          data: { schoolId, studentId: student.id, teacherProfileId: null, ownerType: "STUDENT", status: "ACTIVE", issuedAt: new Date(), revokedAt: null, revokeReason: null, uidLast4: uid.slice(-4) },
        });
      }
      return tx.cardCredential.create({
        data: { schoolId, ownerType: "STUDENT", studentId: student.id, tokenHash, kind: "NFC", uidLast4: uid.slice(-4) },
      });
    });
    await storeCardUidValue(card.id, uid);
    await queueUserUpsert(schoolId, { pin: uid, name: student.fullName, cardNo: uid });
    return res.status(201).json({ card: { id: card.id, kind: "NFC", status: card.status, uidLast4: card.uidLast4, issuedAt: card.issuedAt } });
  })
);

router.get(
  "/:schoolId/students/:studentId/cards",
  requireAuth,
  requireSchool(WRITE),
  asyncRoute(async (req, res) => {
    const cards = await prisma.cardCredential.findMany({
      where: { schoolId: req.params.schoolId, studentId: req.params.studentId },
      orderBy: { createdAt: "desc" },
      select: { id: true, kind: true, status: true, uidLast4: true, issuedAt: true, lastUsedAt: true, revokedAt: true },
    });
    return res.json({ cards });
  })
);

// --- Staff fingerprint PIN (Phase 78) -------------------------------------------------
// Staff enter by fingerprint on the gate machine. The fingerprint itself is
// enrolled ON the device under a numeric PIN; the app stores that PIN as an
// NFC-kind staff credential so a device log line with this PIN resolves to
// the teacher, exactly like a card tap.
// Phase 135: pehle se added sab teachers/staff ka PIN unke mobile
// number par set karo — ek click.
router.post(
  "/:schoolId/staff-pin-from-mobile",
  requireAuth,
  requireSchool(WRITE),
  asyncRoute(async (req, res) => {
    const schoolId = req.params.schoolId;
    const teachers = await prisma.teacherProfile.findMany({
      where: { schoolId },
      include: { membership: { include: { user: { select: { phone: true } } } } },
    });
    let set = 0, skipped = 0;
    for (const t of teachers) {
      const pin = await ensureMobilePin(schoolId, t, t.membership?.user?.phone);
      if (pin) set++; else skipped++;
    }
    return res.json({ ok: true, set, skipped, total: teachers.length });
  })
);

router.post(
  "/:schoolId/staff-device-pin",
  requireAuth,
  requireSchool(WRITE),
  asyncRoute(async (req, res) => {
    const missing = requireFields(req.body, ["teacherProfileId", "pin"]);
    if (missing) return res.status(400).json({ error: "MISSING_FIELDS", missing });
    const pin = String(req.body.pin || "").trim();
    if (!/^\d{8,10}$/.test(pin)) return res.status(400).json({ error: "INVALID_PIN" });
    const schoolId = req.params.schoolId;
    const teacher = await prisma.teacherProfile.findFirst({ where: { id: req.body.teacherProfileId, schoolId } });
    if (!teacher) return res.status(404).json({ error: "TEACHER_NOT_FOUND" });
    const tokenHash = hashToken(nfcToken(pin));
    const existing = await prisma.cardCredential.findUnique({ where: { tokenHash } });
    if (existing && existing.schoolId !== schoolId) return res.status(409).json({ error: "PIN_IN_USE" });
    // Phase 87: teacher ka RFID card alag row hai — PIN badalne se
    // card nahi marna chahiye, aur sync me card number saath jaye.
    const creds = await teacherDeviceCreds(schoolId, teacher.id);
    if (existing && existing.status === "ACTIVE") {
      if (existing.teacherProfileId !== teacher.id) return res.status(409).json({ error: "PIN_IN_USE" });
      await storeCardUidValue(existing.id, pin);
      await setCardPurpose(existing.id, "PIN");
      await queueUserUpsert(schoolId, { pin, name: teacher.displayName, cardNo: creds.cardNo || "" });
      return res.json({ card: { id: existing.id, kind: "NFC", status: existing.status, uidLast4: existing.uidLast4 }, alreadySet: true });
    }
    const oldPinRowId = creds.pinCardId && creds.pinCardId !== existing?.id ? creds.pinCardId : null;
    const othersPins = oldPinRowId && creds.pin ? [creds.pin] : [];
    const card = await prisma.$transaction(async (tx) => {
      if (oldPinRowId) {
        await tx.cardCredential.updateMany({
          where: { id: oldPinRowId },
          data: { status: "REPLACED", revokedAt: new Date(), revokeReason: "replaced by a new fingerprint PIN" },
        });
      }
      if (existing) {
        return tx.cardCredential.update({
          where: { id: existing.id },
          data: { studentId: null, teacherProfileId: teacher.id, ownerType: "STAFF", status: "ACTIVE", issuedAt: new Date(), revokedAt: null, revokeReason: null, uidLast4: pin.slice(-4) },
        });
      }
      return tx.cardCredential.create({
        data: { schoolId, ownerType: "STAFF", teacherProfileId: teacher.id, tokenHash, kind: "NFC", uidLast4: pin.slice(-4) },
      });
    });
    await storeCardUidValue(card.id, pin);
    await setCardPurpose(card.id, "PIN");
    for (const p of othersPins) await queueUserDelete(schoolId, p);
    await queueUserUpsert(schoolId, { pin, name: teacher.displayName, cardNo: creds.cardNo || "" });
    return res.status(201).json({ card: { id: card.id, kind: "NFC", status: card.status, uidLast4: card.uidLast4 } });
  })
);

// Phase 87: teacher ka RFID card bhi — fingerprint ke saath-saath.
// School jo best lage wo use kare: card tap ya ungli, dono se
// entry/exit record hota hai. Card printed ID card par chhapa
// number hai (baccho jaisa hi).
router.post(
  "/:schoolId/staff-card",
  requireAuth,
  requireSchool(WRITE),
  asyncRoute(async (req, res) => {
    const missing = requireFields(req.body, ["teacherProfileId", "cardNo"]);
    if (missing) return res.status(400).json({ error: "MISSING_FIELDS", missing });
    if (!(await cardPurposeReady())) {
      return res.status(503).json({ error: "DB_UPDATE_NEEDED", message: "Run the Database Update from the Console first, then link the card." });
    }
    const cardNo = String(req.body.cardNo || "").trim();
    if (!/^\d{6,12}$/.test(cardNo)) return res.status(400).json({ error: "INVALID_CARD_NO" });
    const schoolId = req.params.schoolId;
    const teacher = await prisma.teacherProfile.findFirst({ where: { id: req.body.teacherProfileId, schoolId } });
    if (!teacher) return res.status(404).json({ error: "TEACHER_NOT_FOUND" });
    const tokenHash = hashToken(nfcToken(cardNo));
    const existing = await prisma.cardCredential.findUnique({ where: { tokenHash } });
    if (existing && existing.schoolId !== schoolId) return res.status(409).json({ error: "CARD_IN_USE" });
    const creds = await teacherDeviceCreds(schoolId, teacher.id);
    if (existing && existing.status === "ACTIVE") {
      if (existing.teacherProfileId !== teacher.id) return res.status(409).json({ error: "CARD_IN_USE" });
      await storeCardUidValue(existing.id, cardNo);
      await setCardPurpose(existing.id, "CARD");
      await queueUserUpsert(schoolId, { pin: creds.pin || cardNo, name: teacher.displayName, cardNo });
      return res.json({ card: { id: existing.id, kind: "NFC", status: existing.status, uidLast4: existing.uidLast4 }, alreadyLinked: true });
    }
    const oldCardRowId = creds.cardId && creds.cardId !== existing?.id ? creds.cardId : null;
    const card = await prisma.$transaction(async (tx) => {
      if (oldCardRowId) {
        await tx.cardCredential.updateMany({
          where: { id: oldCardRowId },
          data: { status: "REPLACED", revokedAt: new Date(), revokeReason: "replaced by a new staff card" },
        });
      }
      if (existing) {
        return tx.cardCredential.update({
          where: { id: existing.id },
          data: { studentId: null, teacherProfileId: teacher.id, ownerType: "STAFF", status: "ACTIVE", issuedAt: new Date(), revokedAt: null, revokeReason: null, uidLast4: cardNo.slice(-4) },
        });
      }
      return tx.cardCredential.create({
        data: { schoolId, ownerType: "STAFF", teacherProfileId: teacher.id, tokenHash, kind: "NFC", uidLast4: cardNo.slice(-4) },
      });
    });
    await storeCardUidValue(card.id, cardNo);
    await setCardPurpose(card.id, "CARD");
    // PIN hai to machine-user PIN par hi rahega, card usi par
    // judega. PIN nahi hai to card number hi machine identity hai
    // (baccho jaisa) — baad me PIN set ho to purana user hat jayega.
    if (creds.pin) {
      await queueUserUpsert(schoolId, { pin: creds.pin, name: teacher.displayName, cardNo });
    } else {
      if (creds.cardNo && creds.cardNo !== cardNo) await queueUserDelete(schoolId, creds.cardNo);
      await queueUserUpsert(schoolId, { pin: cardNo, name: teacher.displayName, cardNo });
    }
    return res.status(201).json({ card: { id: card.id, kind: "NFC", status: card.status, uidLast4: card.uidLast4 } });
  })
);

router.get(
  "/:schoolId/teachers/:teacherProfileId/cards",
  requireAuth,
  requireSchool(WRITE),
  asyncRoute(async (req, res) => {
    const cards = await prisma.cardCredential.findMany({
      where: { schoolId: req.params.schoolId, teacherProfileId: req.params.teacherProfileId },
      orderBy: { createdAt: "desc" },
      select: { id: true, kind: true, status: true, uidLast4: true, issuedAt: true, lastUsedAt: true, revokedAt: true },
    });
    return res.json({ cards });
  })
);

function pick(obj, keys) {
  return Object.fromEntries(keys.map((k) => [k, obj[k]]));
}

export default router;
