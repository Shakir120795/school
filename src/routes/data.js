// Bulk import + report exports (Phase 19, PDF §16/§21).
// Students import from CSV with per-row results (good rows import,
// bad rows are reported, never silently dropped). Missing classes
// are created under the school's current academic year and reported.
// Exports are plain CSV downloads.
import { Router } from "express";
import { prisma } from "../db.js";
import { requireAuth, requireSchool } from "../middleware/auth.js";
import { asyncRoute } from "../utils/http.js";
import { parseCsv, toCsv } from "../utils/csv.js";
import { hashPassword, randomToken } from "../utils/security.js";
import { teacherDetailReady, designationReady } from "../utils/deviceCompat.js";
import { ensureMobilePin } from "../services/staffPin.js";
import { randomInt } from "node:crypto";

const router = Router();
const MANAGERS = ["SCHOOL_ADMIN", "PRINCIPAL"];
const MAX_ROWS = 1000;

function sendCsv(res, filename, csv) {
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
  return res.send(csv);
}

function pick(row, names) {
  const lower = {};
  for (const k of Object.keys(row)) lower[k.toLowerCase().replace(/[\s_]/g, "")] = row[k];
  for (const n of names) {
    const v = lower[n.toLowerCase().replace(/[\s_]/g, "")];
    if (v !== undefined && v !== "") return v;
  }
  return undefined;
}

// Phase 126: school ki apni CSV me header kuch bhi ho sakta hai —
// "Mobile Number", "Contact No.", "WhatsApp" — shabd dekh kar
// column pehchano, exact naam par mat atko.
function pickLoose(row, words) {
  for (const k of Object.keys(row)) {
    const key = k.toLowerCase().replace(/[^a-z]/g, "");
    if (words.some((w) => key.includes(w)) && row[k] !== "") return row[k];
  }
  return undefined;
}

router.post("/schools/:schoolId/import/students", requireAuth, requireSchool(MANAGERS), asyncRoute(async (req, res) => {
  const schoolId = req.params.schoolId;
  const csvText = req.body?.csv;
  if (!csvText || typeof csvText !== "string") return res.status(400).json({ error: "CSV_REQUIRED" });
  const rows = parseCsv(csvText);
  if (!rows.length) return res.status(400).json({ error: "CSV_EMPTY_OR_HEADER_ONLY" });
  if (rows.length > MAX_ROWS) return res.status(400).json({ error: "TOO_MANY_ROWS", max: MAX_ROWS });

  let year = await prisma.academicYear.findFirst({ where: { schoolId, isCurrent: true } })
    || await prisma.academicYear.findFirst({ where: { schoolId }, orderBy: { createdAt: "desc" } });
  if (!year) {
    // A brand-new school importing its first students gets a current
    // session automatically (Apr–Mar, the usual Indian school year).
    const now = new Date();
    const startYear = now.getUTCMonth() >= 3 ? now.getUTCFullYear() : now.getUTCFullYear() - 1;
    year = await prisma.academicYear.create({
      data: {
        schoolId, name: `${startYear}-${String(startYear + 1).slice(2)}`, isCurrent: true,
        startsOn: new Date(`${startYear}-04-01T00:00:00.000Z`),
        endsOn: new Date(`${startYear + 1}-03-31T00:00:00.000Z`),
      },
    });
  }

  const classCache = new Map();
  const createdClasses = [];
  async function resolveClass(className, section) {
    if (!className) return null;
    const key = `${className}|${section || ""}`;
    if (classCache.has(key)) return classCache.get(key);
    let cls = await prisma.classroom.findFirst({ where: { schoolId, name: className, section: section || null } });
    if (!cls) {
      cls = await prisma.classroom.create({ data: { schoolId, academicYearId: year.id, name: className, section: section || null } });
      createdClasses.push(`${className}${section ? "-" + section : ""}`);
    }
    classCache.set(key, cls);
    return cls;
  }

  const result = { created: 0, guardiansLinked: 0, createdClasses, errors: [] };
  const seenInFile = new Set();
  let rowNo = 1; // header is row 1
  for (const raw of rows) {
    rowNo++;
    const fullName = pick(raw, ["fullName", "name", "studentName"]);
    const admissionNo = pick(raw, ["admissionNo", "admission", "admNo"]);
    if (!fullName || !admissionNo) {
      result.errors.push({ row: rowNo, admissionNo: admissionNo || null, error: "MISSING_NAME_OR_ADMISSION_NO" });
      continue;
    }
    if (seenInFile.has(admissionNo)) {
      result.errors.push({ row: rowNo, admissionNo, error: "DUPLICATE_IN_FILE" });
      continue;
    }
    seenInFile.add(admissionNo);
    const existing = await prisma.student.findFirst({ where: { schoolId, admissionNo }, select: { id: true, dateOfBirth: true } });
    if (existing) {
      // Phase 95: wahi file dobara import karne par khaali DOB
      // bhar jata hai (baaki kuch nahi badalta) — galat format se
      // chhooti hui DOB theek karne ka raasta.
      const dobRaw2 = pick(raw, ["dob", "dateOfBirth"]);
      const m2 = dobRaw2 && String(dobRaw2).trim().match(/^(\d{1,2})[.\/-](\d{1,2})[.\/-](\d{4})$/);
      const iso2 = dobRaw2 && String(dobRaw2).trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
      const dob2 = iso2 ? new Date(`${iso2[1]}-${iso2[2]}-${iso2[3]}T00:00:00.000Z`)
        : m2 ? new Date(`${m2[3]}-${m2[2].padStart(2, "0")}-${m2[1].padStart(2, "0")}T00:00:00.000Z`) : null;
      if (dob2 && !existing.dateOfBirth) {
        await prisma.student.update({ where: { id: existing.id }, data: { dateOfBirth: dob2 } });
        result.dobUpdated = (result.dobUpdated || 0) + 1;
        continue;
      }
      result.errors.push({ row: rowNo, admissionNo, error: "ALREADY_EXISTS" });
      continue;
    }
    try {
      const cls = await resolveClass(pick(raw, ["className", "class"]), pick(raw, ["section"]));
      const dobRaw = pick(raw, ["dob", "dateOfBirth"]);
      // Phase 95: school ki list me DOB aksar DD.MM.YYYY hota hai
      // (Chaudhary C.M. ke 214 DOB isi format me thay aur purana
      // parser sirf YYYY-MM-DD leta tha — saare chhoot gaye).
      const parseDob = (v) => {
        if (!v) return null;
        const t = String(v).trim();
        let m = t.match(/^(\d{4})-(\d{2})-(\d{2})/);
        if (m) return new Date(`${m[1]}-${m[2]}-${m[3]}T00:00:00.000Z`);
        m = t.match(/^(\d{1,2})[.\/-](\d{1,2})[.\/-](\d{4})$/);
        if (m) return new Date(`${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}T00:00:00.000Z`);
        return null;
      };
      const student = await prisma.student.create({
        data: {
          schoolId, admissionNo, fullName,
          classroomId: cls?.id || null,
          academicYearId: year.id,
          rollNo: pick(raw, ["rollNo", "roll"]),
          gender: pick(raw, ["gender"]),
          fatherName: pick(raw, ["fatherName", "father"]) || pick(raw, ["guardianName", "parentName"]) || null,
          motherName: pick(raw, ["motherName", "mother"]),
          address: pick(raw, ["address"]),
          dateOfBirth: parseDob(dobRaw),
        },
      });
      result.created++;
      const phone = (pick(raw, ["guardianPhone", "parentPhone", "phone", "mobile"]) || "").replace(/\D/g, "").slice(-10);
      if (phone.length === 10) {
        let guardian = await prisma.guardian.findFirst({ where: { schoolId, phone } });
        if (!guardian) {
          guardian = await prisma.guardian.create({
            data: {
              schoolId, phone,
              fullName: pick(raw, ["guardianName", "parentName"]) || "Guardian",
              relationship: pick(raw, ["guardianRelation", "relation", "relationship"]),
            },
          });
        }
        const already = await prisma.studentGuardian.findFirst({ where: { schoolId, studentId: student.id, guardianId: guardian.id } });
        if (!already) {
          const anyPrimary = await prisma.studentGuardian.findFirst({ where: { schoolId, studentId: student.id, isPrimary: true } });
          await prisma.studentGuardian.create({
            data: { schoolId, studentId: student.id, guardianId: guardian.id, isPrimary: !anyPrimary },
          });
          result.guardiansLinked++;
        }
      }
    } catch (e) {
      result.errors.push({ row: rowNo, admissionNo, error: "CREATE_FAILED" });
      console.error("[import-students] row failed:", e?.message || e);
    }
  }
  return res.status(201).json({ import: result, totalRows: rows.length });
}));

// Teachers import (Phase 29 WS7) — same conventions as the student
// import above: CSV text in { csv }, per-row results, bad rows are
// reported and never fatal. Each good row mirrors the Team page's
// add-member flow exactly: reuse-or-create the User by email
// (password hashed), then a TEACHER SchoolMembership in this school.
// A row whose email already has a membership in THIS school (or is
// repeated inside the file) is a per-row error. Password is optional
// per row; when blank a RANDOM one is generated per teacher and
// returned once in that row's import result (Phase 58, audit M3 —
// the old fixed default "Welcome@123" was published in the UI, so
// every imported teacher shared one publicly-known password).
function genImportPassword() {
  const chars = "ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz23456789";
  let out = "";
  for (let i = 0; i < 10; i++) out += chars[randomInt(chars.length)];
  return out;
}
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

router.post("/schools/:schoolId/teachers/import", requireAuth, requireSchool(MANAGERS), asyncRoute(async (req, res) => {
  const schoolId = req.params.schoolId;
  const csvText = req.body?.csv;
  if (!csvText || typeof csvText !== "string") return res.status(400).json({ error: "CSV_REQUIRED" });
  const rows = parseCsv(csvText);
  if (!rows.length) return res.status(400).json({ error: "CSV_EMPTY_OR_HEADER_ONLY" });
  if (rows.length > MAX_ROWS) return res.status(400).json({ error: "TOO_MANY_ROWS", max: MAX_ROWS });
  const detailReady = await teacherDetailReady();
  const desigReady = await designationReady();
  const results = [];
  const seenInFile = new Set();
  let created = 0;
  let rowNo = 1;
  for (const raw of rows) {
    rowNo++;
    const name = pick(raw, ["name", "fullName", "teacherName"]) || pickLoose(raw, ["name"]);
    const roleRaw = String(pick(raw, ["role", "type"]) || pickLoose(raw, ["role", "designation", "post"]) || "teacher").trim().toLowerCase();
    const role = roleRaw.startsWith("staff") ? "STAFF" : "TEACHER";
    let phoneDigits = String(pick(raw, ["phone", "mobile"]) || pickLoose(raw, ["phone", "mobile", "contact", "whatsapp", "number"]) || "").replace(/\D/g, "").slice(-10);
    if (phoneDigits.length !== 10) {
      // Aakhri raasta: row ke kisi bhi cell me 10-digit number hai
      // to wahi mobile hai.
      for (const v of Object.values(raw)) {
        const d = String(v).replace(/\D/g, "").slice(-10);
        if (d.length === 10 && /^[6-9]/.test(d)) { phoneDigits = d; break; }
      }
    }
    const address = pick(raw, ["address"]) || pickLoose(raw, ["address"]) || null;
    const guardianName = pick(raw, ["guardianName", "fatherName", "husbandName", "fatherHusbandName"]) || pickLoose(raw, ["father", "husband", "guardian"]) || null;
    const fail = (error) => results.push({ row: rowNo, name: name || null, role, ok: false, error });
    if (!name) { fail("MISSING_NAME"); continue; }
    if (role === "TEACHER" && phoneDigits.length !== 10) { fail("MISSING_PHONE"); continue; }
    const dedupeKey = role === "TEACHER" ? `T:${phoneDigits}` : `S:${name.trim().toLowerCase()}:${phoneDigits}`;
    if (seenInFile.has(dedupeKey)) { fail("DUPLICATE_IN_FILE"); continue; }
    seenInFile.add(dedupeKey);
    try {
      let user = null;
      if (role === "TEACHER") {
        const email = `teacher.${phoneDigits}@otp.smartschool.app`;
        user = await prisma.user.findFirst({ where: { OR: [{ email }, { phone: phoneDigits }] } });
        if (user) {
          const existing = await prisma.schoolMembership.findFirst({ where: { schoolId, userId: user.id } });
          if (existing) {
            const profile = await prisma.teacherProfile.findFirst({ where: { schoolId, membershipId: existing.id } });
            if (!profile) {
              await prisma.teacherProfile.create({ data: { schoolId, membershipId: existing.id, displayName: name, isVisibleToParents: existing.role === "TEACHER" } });
              results.push({ row: rowNo, name, role, ok: true, repaired: true }); created++; continue;
            }
            fail("ALREADY_A_MEMBER"); continue;
          }
        } else {
          user = await prisma.user.create({ data: { email, phone: phoneDigits, fullName: name, passwordHash: await hashPassword(randomToken(24)) } });
        }
      } else {
        const phoneTaken = phoneDigits.length === 10 ? await prisma.user.findFirst({ where: { phone: phoneDigits }, select: { id: true } }) : null;
        user = await prisma.user.create({ data: { email: `helper.${randomToken(8).toLowerCase()}@otp.smartschool.app`, phone: phoneDigits.length === 10 && !phoneTaken ? phoneDigits : undefined, fullName: name, passwordHash: await hashPassword(randomToken(24)) } });
      }
      const membership = await prisma.schoolMembership.create({ data: { schoolId, userId: user.id, role } });
      const teacher = await prisma.teacherProfile.create({ data: { schoolId, membershipId: membership.id, displayName: name, isVisibleToParents: role === "TEACHER" } });
      // Phase 134: CSV me incharge column (jaise 7-A) ho to class
      // incharge apne aap assign — ek-ek karke nahi karna padega.
      const inchargeRaw = pick(raw, ["incharge", "inchargeOf", "classIncharge", "inchargeClass"]) || pickLoose(raw, ["incharge"]);
      if (inchargeRaw && role === "TEACHER") {
        const want = String(inchargeRaw).trim().toLowerCase().replace(/^class\s*/, "");
        const rooms = await prisma.classroom.findMany({ where: { schoolId }, select: { id: true, name: true, section: true, academicYearId: true } });
        const room = rooms.find((r) => `${r.name}-${r.section}`.toLowerCase() === want)
          || rooms.find((r) => String(r.name).toLowerCase() === want)
          || rooms.find((r) => `${r.name} ${r.section}`.toLowerCase() === want);
        if (room) {
          await prisma.classInchargeAssignment.updateMany({
            where: { schoolId, teacherId: teacher.id, effectiveTo: null }, data: { effectiveTo: new Date() },
          });
          await prisma.classInchargeAssignment.create({
            data: { schoolId, teacherId: teacher.id, classroomId: room.id, academicYearId: room.academicYearId, effectiveFrom: new Date() },
          });
        }
      }
      await ensureMobilePin(schoolId, teacher, phoneDigits);
      const designation = pick(raw, ["designation"]) || pickLoose(raw, ["designation"]) || (role === "STAFF" ? "Staff" : null);
      if (desigReady && designation) {
        await prisma.$executeRaw`UPDATE "TeacherProfile" SET "designation" = ${designation} WHERE "id" = ${teacher.id}`;
      }
      if (detailReady && (address || guardianName)) {
        await prisma.$executeRaw`UPDATE "TeacherProfile" SET "address" = ${address}, "guardianName" = ${guardianName} WHERE "id" = ${teacher.id}`;
      }
      created++;
      results.push({ row: rowNo, name, role, ok: true });
    } catch (e) {
      fail("CREATE_FAILED");
      console.error("[import-teachers] row failed:", e?.message || e);
    }
  }
  return res.status(201).json({ created, failed: results.length - created, results, totalRows: rows.length });
}));

router.get("/schools/:schoolId/exports/students.csv", requireAuth, requireSchool(MANAGERS), asyncRoute(async (req, res) => {
  const schoolId = req.params.schoolId;
  const students = await prisma.student.findMany({
    where: { schoolId, status: "ACTIVE" },
    include: { classroom: true, guardianLinks: { include: { guardian: true } } },
    orderBy: [{ classroom: { name: "asc" } }, { rollNo: "asc" }, { fullName: "asc" }],
  });
  const csv = toCsv(
    ["admissionNo", "fullName", "className", "section", "rollNo", "gender", "dob", "guardianName", "guardianPhone"],
    students.map((s) => {
      const primary = s.guardianLinks.find((l) => l.isPrimary) || s.guardianLinks[0];
      return [
        s.admissionNo, s.fullName, s.classroom?.name || "", s.classroom?.section || "", s.rollNo || "",
        s.gender || "", s.dateOfBirth ? s.dateOfBirth.toISOString().slice(0, 10) : "",
        primary?.guardian.fullName || "", primary?.guardian.phone || "",
      ];
    })
  );
  return sendCsv(res, "students.csv", csv);
}));

router.get("/schools/:schoolId/exports/attendance.csv", requireAuth, requireSchool(MANAGERS), asyncRoute(async (req, res) => {
  const schoolId = req.params.schoolId;
  const today = new Date().toISOString().slice(0, 10);
  const from = /^\d{4}-\d{2}-\d{2}$/.test(req.query.from || "") ? req.query.from : `${today.slice(0, 7)}-01`;
  const to = /^\d{4}-\d{2}-\d{2}$/.test(req.query.to || "") ? req.query.to : today;
  const rows = await prisma.studentAttendance.findMany({
    where: { schoolId, localDate: { gte: new Date(`${from}T00:00:00.000Z`), lte: new Date(`${to}T00:00:00.000Z`) } },
    include: { student: { include: { classroom: true } } },
    orderBy: [{ localDate: "asc" }, { student: { fullName: "asc" } }],
    take: 20000,
  });
  const csv = toCsv(
    ["date", "admissionNo", "student", "class", "status", "entryAt", "exitAt"],
    rows.map((r) => [
      r.localDate.toISOString().slice(0, 10), r.student.admissionNo, r.student.fullName,
      `${r.student.classroom?.name || ""}${r.student.classroom?.section ? "-" + r.student.classroom.section : ""}`,
      r.status, r.entryAt ? r.entryAt.toISOString() : "", r.exitAt ? r.exitAt.toISOString() : "",
    ])
  );
  return sendCsv(res, `attendance-${from}-to-${to}.csv`, csv);
}));

router.get("/schools/:schoolId/exports/fees.csv", requireAuth, requireSchool(MANAGERS), asyncRoute(async (req, res) => {
  const schoolId = req.params.schoolId;
  const invoices = await prisma.feeInvoice.findMany({
    where: { schoolId },
    include: { student: { include: { classroom: true } } },
    orderBy: [{ createdAt: "desc" }],
    take: 20000,
  });
  const csv = toCsv(
    ["invoiceNo", "admissionNo", "student", "class", "period", "totalRupees", "paidRupees", "balanceRupees", "status", "dueDate"],
    invoices.map((i) => [
      i.invoiceNo, i.student.admissionNo, i.student.fullName,
      `${i.student.classroom?.name || ""}${i.student.classroom?.section ? "-" + i.student.classroom.section : ""}`,
      i.periodLabel, i.totalPaise / 100, i.paidPaise / 100, (i.totalPaise - i.paidPaise) / 100,
      i.status, i.dueDate ? i.dueDate.toISOString().slice(0, 10) : "",
    ])
  );
  return sendCsv(res, "fees.csv", csv);
}));

export default router;
