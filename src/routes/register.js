// Register (Phase 66) — shakir ki "register book": class-wise har
// bacche ki (a) fees ki haalat — asal FeeInvoice ledger se derived
// (kul + Tuition + Exam alag-alag) aur (b) school kit — ID card,
// tie, belt, cap, bag mila ya nahi. Fees yahan sirf DIKHAYI jati
// hai; paisa Fees page se hi bharta hai (ek hi ledger, do jagah
// entry nahi). Kit ke columns Prisma schema me NAHI hain — raw
// SQL (studentCompat.kitReady probe), taaki live columns aane se
// pehle koi purana Student read na gire.
import { Router } from "express";
import { prisma } from "../db.js";
import { requireAuth, requireSchool } from "../middleware/auth.js";
import { asyncRoute } from "../utils/http.js";
import { teacherClassIds } from "../services/teacherClasses.js";
import { kitReady, kitExtraReady, KIT_FIELDS, KIT_EXTRA_FIELDS } from "../utils/studentCompat.js";
import { classLabel } from "../utils/parentChildren.js";
import { alertGuardians } from "../services/guardianAlerts.js";

const router = Router();
const VIEW = ["SCHOOL_ADMIN", "PRINCIPAL", "STAFF", "TEACHER"];

const bucketStatus = (billed, paid) =>
  billed <= 0 ? "NONE" : paid >= billed ? "PAID" : paid > 0 ? "PARTIAL" : "DUE";

// Diye gaye students ke liye fees rollup: overall + tuition +
// exam. Payment invoice par lagta hai, isliye kisi head ka paid
// usi invoice ke paid share ke hisaab se banta hai.
export async function feeRollups(schoolId, studentIds) {
  const out = new Map();
  if (!studentIds.length) return out;
  const invoices = await prisma.feeInvoice.findMany({
    where: { schoolId, studentId: { in: studentIds }, status: { not: "WAIVED" } },
    select: {
      id: true, studentId: true, totalPaise: true,
      feeInvoiceItems: { select: { label: true, amountPaise: true } },
    },
  });
  if (invoices.length) {
    const paidRows = await prisma.feePayment.groupBy({
      by: ["invoiceId"],
      where: { schoolId, invoiceId: { in: invoices.map((i) => i.id) } },
      _sum: { amountPaise: true },
    });
    const paidOf = Object.fromEntries(paidRows.map((r) => [r.invoiceId, r._sum.amountPaise || 0]));
    for (const inv of invoices) {
      const paid = Math.min(paidOf[inv.id] || 0, inv.totalPaise);
      const share = inv.totalPaise > 0 ? paid / inv.totalPaise : 0;
      let r = out.get(inv.studentId);
      if (!r) {
        r = { billed: 0, paid: 0, tuition: { billed: 0, paid: 0 }, exam: { billed: 0, paid: 0 } };
        out.set(inv.studentId, r);
      }
      r.billed += inv.totalPaise; r.paid += paid;
      for (const it of inv.feeInvoiceItems) {
        const b = /exam/i.test(it.label) ? r.exam : /tuition/i.test(it.label) ? r.tuition : null;
        if (b) { b.billed += it.amountPaise; b.paid += Math.round(it.amountPaise * share); }
      }
    }
  }
  for (const [id, r] of out) {
    out.set(id, {
      status: bucketStatus(r.billed, r.paid),
      balancePaise: r.billed - r.paid,
      tuitionStatus: bucketStatus(r.tuition.billed, r.tuition.paid),
      examStatus: bucketStatus(r.exam.billed, r.exam.paid),
    });
  }
  return out;
}

const NO_FEES = { status: "NONE", balancePaise: 0, tuitionStatus: "NONE", examStatus: "NONE" };
const NO_KIT = { idCard: false, tie: false, belt: false, cap: false, bag: false, books: false, dress: false };

// Kit ki haalat raw SQL se; columns live na hon to null. Phase 77:
// Books/Dress ke columns alag probe se — wo na lage hon to sirf wahi
// do false rahte hain, purane 5 chalte rahte hain.
export async function kitMap(studentIds) {
  if (!studentIds.length || !(await kitReady())) return null;
  const extra = await kitExtraReady();
  const cols = ['"idCardIssued"', '"tieIssued"', '"beltIssued"', '"capIssued"', '"bagIssued"'];
  if (extra) cols.push('"booksIssued"', '"dressIssued"');
  const ph = studentIds.map((_, i) => `$${i + 1}`).join(",");
  const rows = await prisma.$queryRawUnsafe(
    `SELECT "id", ${cols.join(", ")} FROM "Student" WHERE "id" IN (${ph})`,
    ...studentIds
  );
  const m = new Map();
  for (const r of rows) {
    m.set(r.id, {
      idCard: !!r.idCardIssued, tie: !!r.tieIssued, belt: !!r.beltIssued,
      cap: !!r.capIssued, bag: !!r.bagIssued,
      books: !!r.booksIssued, dress: !!r.dressIssued,
    });
  }
  return m;
}

// Kit field dhoondho — purane 5 ya naye 2; naye wala ho aur uske
// columns live na hon to caller ko 503 dena hai.
async function kitField(key) {
  const core = KIT_FIELDS.find((f) => f.key === key);
  if (core) return { field: core, blocked: false };
  const extra = KIT_EXTRA_FIELDS.find((f) => f.key === key);
  if (extra) return { field: extra, blocked: !(await kitExtraReady()) };
  return { field: null, blocked: false };
}

// --- Office + teacher: poora register -----------------------------------------
router.get("/schools/:schoolId/register", requireAuth, requireSchool(VIEW), asyncRoute(async (req, res) => {
  const schoolId = req.params.schoolId;
  const where = { schoolId, status: "ACTIVE" };
  if (req.membership.role === "TEACHER") {
    const ids = await teacherClassIds(schoolId, req.membership.id);
    where.classroomId = req.query.classroomId && ids.includes(req.query.classroomId)
      ? req.query.classroomId : { in: ids };
  } else if (req.query.classroomId) {
    where.classroomId = req.query.classroomId;
  }
  const students = await prisma.student.findMany({
    where,
    select: {
      id: true, fullName: true, admissionNo: true, classroomId: true,
      classroom: { select: { name: true, section: true } },
    },
    orderBy: [{ fullName: "asc" }],
    take: 1000,
  });
  const ids = students.map((s) => s.id);
  const [fees, kit] = await Promise.all([feeRollups(schoolId, ids), kitMap(ids)]);
  let prices = {}; let paidOf = new Map();
  try {
    const rows = await prisma.$queryRaw`SELECT "item", "pricePaise" FROM "KitPrice" WHERE "schoolId" = ${schoolId}`;
    prices = Object.fromEntries(rows.map((r) => [r.item, r.pricePaise]));
    const paid = await prisma.$queryRaw`SELECT "id", "kitPaidPaise", "kitExtraPaise" FROM "Student" WHERE "schoolId" = ${schoolId}`;
    paidOf = new Map(paid.map((r) => [r.id, r]));
  } catch { /* pending */ }
  return res.json({
    kitReady: kit !== null,
    prices,
    students: students.map((s) => ({
      id: s.id, fullName: s.fullName, admissionNo: s.admissionNo,
      classroomId: s.classroomId, classLabel: classLabel(s.classroom),
      fees: fees.get(s.id) || NO_FEES,
      kit: kit ? kit.get(s.id) || NO_KIT : null,
      kitPaidPaise: paidOf.get(s.id)?.kitPaidPaise || 0,
      kitExtraPaise: paidOf.get(s.id)?.kitExtraPaise || 0,
    })),
  });
}));

// --- Kit tick lagana / hatana ---------------------------------------------------
router.patch("/schools/:schoolId/register/:studentId/kit", requireAuth, requireSchool(VIEW), asyncRoute(async (req, res) => {
  if (!(await kitReady())) return res.status(503).json({ error: "KIT_NOT_READY" });
  const { field, blocked } = await kitField(String(req.body?.field || ""));
  if (!field || typeof req.body?.value !== "boolean") {
    return res.status(400).json({ error: "BAD_KIT_FIELD" });
  }
  if (blocked) return res.status(503).json({ error: "KIT_NOT_READY" });
  const schoolId = req.params.schoolId;
  const student = await prisma.student.findFirst({
    where: { schoolId, id: req.params.studentId },
    select: { id: true, classroomId: true },
  });
  if (!student) return res.status(404).json({ error: "STUDENT_NOT_FOUND" });
  if (req.membership.role === "TEACHER") {
    const ids = await teacherClassIds(schoolId, req.membership.id);
    if (!student.classroomId || !ids.includes(student.classroomId)) {
      return res.status(403).json({ error: "NOT_YOUR_CLASS" });
    }
  }
  await prisma.$executeRawUnsafe(
    `UPDATE "Student" SET "${field.column}" = $1, "updatedAt" = NOW() WHERE "id" = $2 AND "schoolId" = $3`,
    req.body.value, student.id, schoolId
  );
  return res.json({ ok: true, field: field.key, value: req.body.value });
}));

// --- Kit page (Phase 77): sirf kit ki mapping — kisko kya mila, kisko nahi ------
router.get("/schools/:schoolId/kit", requireAuth, requireSchool(VIEW), asyncRoute(async (req, res) => {
  const schoolId = req.params.schoolId;
  const where = { schoolId, status: "ACTIVE" };
  if (req.membership.role === "TEACHER") {
    const ids = await teacherClassIds(schoolId, req.membership.id);
    where.classroomId = req.query.classroomId && ids.includes(req.query.classroomId)
      ? req.query.classroomId : { in: ids };
  } else if (req.query.classroomId) {
    where.classroomId = req.query.classroomId;
  }
  const students = await prisma.student.findMany({
    where,
    select: {
      id: true, fullName: true, admissionNo: true, classroomId: true,
      classroom: { select: { name: true, section: true } },
    },
    orderBy: [{ fullName: "asc" }],
    take: 1000,
  });
  const kit = await kitMap(students.map((s) => s.id));
  // Phase 102: kit prices + har bacche ka kit payment.
  let prices = {};
  let paidOf = new Map();
  try {
    const rows = await prisma.$queryRaw`SELECT "item", "pricePaise" FROM "KitPrice" WHERE "schoolId" = ${schoolId}`;
    prices = Object.fromEntries(rows.map((r) => [r.item, r.pricePaise]));
    const paid = await prisma.$queryRaw`SELECT "id", "kitPaidPaise", "kitExtraPaise" FROM "Student" WHERE "schoolId" = ${schoolId}`;
    paidOf = new Map(paid.map((r) => [r.id, r]));
  } catch { /* table/column pending — prices khaali */ }
  return res.json({
    kitReady: kit !== null,
    prices,
    students: students.map((s) => ({
      id: s.id, fullName: s.fullName, admissionNo: s.admissionNo,
      classroomId: s.classroomId, classLabel: classLabel(s.classroom),
      kit: kit ? kit.get(s.id) || NO_KIT : null,
      kitPaidPaise: paidOf.get(s.id)?.kitPaidPaise || 0,
      kitExtraPaise: paidOf.get(s.id)?.kitExtraPaise || 0,
    })),
  });
}));

// --- Kit bulk (Phase 77): ek class ke sab baccho ko ek item de diya / wapas -----
router.patch("/schools/:schoolId/kit/bulk", requireAuth, requireSchool(VIEW), asyncRoute(async (req, res) => {
  if (!(await kitReady())) return res.status(503).json({ error: "KIT_NOT_READY" });
  const { field, blocked } = await kitField(String(req.body?.field || ""));
  const classroomId = String(req.body?.classroomId || "");
  if (!field || !classroomId || typeof req.body?.value !== "boolean") {
    return res.status(400).json({ error: "BAD_KIT_BULK" });
  }
  if (blocked) return res.status(503).json({ error: "KIT_NOT_READY" });
  const schoolId = req.params.schoolId;
  if (req.membership.role === "TEACHER") {
    const ids = await teacherClassIds(schoolId, req.membership.id);
    if (!ids.includes(classroomId)) return res.status(403).json({ error: "NOT_YOUR_CLASS" });
  }
  const updated = await prisma.$executeRawUnsafe(
    `UPDATE "Student" SET "${field.column}" = $1, "updatedAt" = NOW() WHERE "schoolId" = $2 AND "classroomId" = $3 AND "status" = 'ACTIVE'`,
    req.body.value, schoolId, classroomId
  );
  return res.json({ ok: true, field: field.key, value: req.body.value, updated });
}));

// Phase 102: kit item prices (admin set karta hai) + kit payment
// collect. Amount auto: tick hue items ke price ka jod; due =
// amount - paid. Mandatory kit = ID card + Tie + Belt.
const KIT_KEYS = ["idCard", "tie", "belt", "cap", "bag", "books", "dress"];
router.put("/schools/:schoolId/kit/prices", requireAuth, requireSchool(["SCHOOL_ADMIN", "PRINCIPAL"]), asyncRoute(async (req, res) => {
  const schoolId = req.params.schoolId;
  const prices = req.body?.prices || {};
  try {
    for (const key of KIT_KEYS) {
      if (prices[key] === undefined) continue;
      const paise = Math.max(0, Math.round(Number(prices[key]) || 0));
      await prisma.$executeRaw`
        INSERT INTO "KitPrice" ("schoolId", "item", "pricePaise") VALUES (${schoolId}, ${key}, ${paise})
        ON CONFLICT ("schoolId", "item") DO UPDATE SET "pricePaise" = EXCLUDED."pricePaise"`;
    }
  } catch { return res.status(503).json({ error: "DB_UPDATE_NEEDED" }); }
  return res.json({ ok: true });
}));
router.post("/schools/:schoolId/kit/:studentId/pay", requireAuth, requireSchool(["SCHOOL_ADMIN", "PRINCIPAL", "STAFF"]), asyncRoute(async (req, res) => {
  const schoolId = req.params.schoolId;
  const amountPaise = Math.round(Number(req.body?.amountPaise) || 0);
  if (amountPaise <= 0) return res.status(400).json({ error: "INVALID_AMOUNT" });
  const student = await prisma.student.findFirst({ where: { id: req.params.studentId, schoolId }, select: { id: true } });
  if (!student) return res.status(404).json({ error: "STUDENT_NOT_FOUND" });
  try {
    await prisma.$executeRaw`UPDATE "Student" SET "kitPaidPaise" = "kitPaidPaise" + ${amountPaise}, "updatedAt" = NOW() WHERE "id" = ${student.id} AND "schoolId" = ${schoolId}`;
    const rows = await prisma.$queryRaw`SELECT "kitPaidPaise" FROM "Student" WHERE "id" = ${student.id}`;
    return res.json({ ok: true, kitPaidPaise: rows[0]?.kitPaidPaise || 0 });
  } catch { return res.status(503).json({ error: "DB_UPDATE_NEEDED" }); }
}));

// --- Parent: sirf apne bacche ---------------------------------------------------
router.get("/schools/:schoolId/register/my", requireAuth, requireSchool(["PARENT"]), asyncRoute(async (req, res) => {
  const schoolId = req.params.schoolId;
  const guardians = await prisma.guardian.findMany({
    where: { schoolId, userId: req.user.id }, select: { id: true },
  });
  const links = guardians.length
    ? await prisma.studentGuardian.findMany({
        where: { schoolId, guardianId: { in: guardians.map((g) => g.id) } },
        select: { studentId: true },
      })
    : [];
  const ids = links.map((l) => l.studentId);
  if (!ids.length) return res.json({ kitReady: await kitReady(), children: [] });
  const students = await prisma.student.findMany({
    where: { schoolId, id: { in: ids } },
    select: { id: true, fullName: true, classroom: { select: { name: true, section: true } } },
  });
  const [fees, kit] = await Promise.all([feeRollups(schoolId, ids), kitMap(ids)]);
  let prices = {};
  let paidOf = new Map();
  try {
    const rows = await prisma.$queryRaw`SELECT "item", "pricePaise" FROM "KitPrice" WHERE "schoolId" = ${schoolId}`;
    prices = Object.fromEntries(rows.map((r) => [r.item, r.pricePaise]));
    const paid = await prisma.$queryRaw`SELECT "id", "kitPaidPaise", "kitExtraPaise" FROM "Student" WHERE "schoolId" = ${schoolId}`;
    paidOf = new Map(paid.map((r) => [r.id, r]));
  } catch { /* pending */ }
  return res.json({
    kitReady: kit !== null,
    prices,
    children: students.map((s) => ({
      id: s.id, fullName: s.fullName, classLabel: classLabel(s.classroom),
      fees: fees.get(s.id) || NO_FEES,
      kit: kit ? kit.get(s.id) || NO_KIT : null,
      kitPaidPaise: paidOf.get(s.id)?.kitPaidPaise || 0,
      kitExtraPaise: paidOf.get(s.id)?.kitExtraPaise || 0,
    })),
  });
}));

// Phase 103: kit reminder — sirf unko jinki kit issued nahi ya
// kit due baki hai; jinka sab clear hai unko kuch nahi jata.
const KIT_LABELS = { idCard: "ID Card", tie: "Tie", belt: "Belt", cap: "Cap", bag: "Bag", books: "Books", dress: "Dress" };
router.post("/schools/:schoolId/kit/remind", requireAuth, requireSchool(["SCHOOL_ADMIN", "PRINCIPAL"]), asyncRoute(async (req, res) => {
  const schoolId = req.params.schoolId;
  const students = await prisma.student.findMany({
    where: { schoolId, status: "ACTIVE" }, select: { id: true, fullName: true },
  });
  const kit = await kitMap(students.map((s) => s.id));
  if (!kit) return res.status(503).json({ error: "KIT_NOT_READY" });
  let prices = {}; let paidOf = new Map();
  try {
    const rows = await prisma.$queryRaw`SELECT "item", "pricePaise" FROM "KitPrice" WHERE "schoolId" = ${schoolId}`;
    prices = Object.fromEntries(rows.map((r) => [r.item, r.pricePaise]));
    const paid = await prisma.$queryRaw`SELECT "id", "kitPaidPaise", "kitExtraPaise" FROM "Student" WHERE "schoolId" = ${schoolId}`;
    paidOf = new Map(paid.map((r) => [r.id, r]));
  } catch { /* prices pending */ }
  let reminded = 0;
  for (const s of students) {
    const k = kit.get(s.id) || NO_KIT;
    const issued = k.idCard && k.tie && k.belt;
    const amount = KIT_KEYS.reduce((a, key) => a + (k[key] ? (prices[key] || 0) : 0), 0);
    const due = Math.max(0, amount + (paidOf.get(s.id)?.kitExtraPaise || 0) - (paidOf.get(s.id)?.kitPaidPaise || 0));
    if (issued && due === 0) continue;
    const body = !issued
      ? `Please deposit the kit amount at the school office and collect ${s.fullName}'s school kit (ID Card, Tie, Belt).`
      : `Kit amount of ₹${Math.round(due / 100)} is due for ${s.fullName}. Please deposit it at the school office.`;
    await alertGuardians(schoolId, s.id, "🎒 School Kit", body);
    reminded += 1;
  }
  return res.json({ ok: true, reminded });
}));

// Phase 103: parent reissue request — tie/belt/ID kho jaye to
// parent app se mangaye; office ko list dikhti hai.
router.post("/schools/:schoolId/kit/reissue", requireAuth, requireSchool(["PARENT"]), asyncRoute(async (req, res) => {
  const schoolId = req.params.schoolId;
  const { studentId, item } = req.body || {};
  if (!KIT_KEYS.includes(item)) return res.status(400).json({ error: "INVALID_ITEM" });
  const guardians = await prisma.guardian.findMany({ where: { schoolId, userId: req.user.id }, select: { id: true } });
  const link = guardians.length
    ? await prisma.studentGuardian.findFirst({ where: { schoolId, studentId, guardianId: { in: guardians.map((g) => g.id) } } })
    : null;
  if (!link) return res.status(404).json({ error: "NOT_FOUND" });
  try {
    const id = `kr_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    await prisma.$executeRaw`INSERT INTO "KitReissue" ("id", "schoolId", "studentId", "item") VALUES (${id}, ${schoolId}, ${studentId}, ${item})`;
  } catch { return res.status(503).json({ error: "DB_UPDATE_NEEDED" }); }
  return res.status(201).json({ ok: true });
}));
router.get("/schools/:schoolId/kit/reissues", requireAuth, requireSchool(VIEW), asyncRoute(async (req, res) => {
  const schoolId = req.params.schoolId;
  try {
    const rows = await prisma.$queryRaw`
      SELECT r."id", r."item", r."status", r."createdAt", s."fullName", s."admissionNo"
      FROM "KitReissue" r JOIN "Student" s ON s."id" = r."studentId"
      WHERE r."schoolId" = ${schoolId} AND r."status" = 'PENDING'
      ORDER BY r."createdAt" ASC LIMIT 200`;
    return res.json({ reissues: rows.map((r) => ({ ...r, itemLabel: KIT_LABELS[r.item] || r.item })) });
  } catch { return res.json({ reissues: [] }); }
}));
router.post("/schools/:schoolId/kit/reissues/:id/done", requireAuth, requireSchool(["SCHOOL_ADMIN", "PRINCIPAL", "STAFF"]), asyncRoute(async (req, res) => {
  const schoolId = req.params.schoolId;
  try {
    const rows = await prisma.$queryRaw`SELECT "studentId", "item", "status" FROM "KitReissue" WHERE "id" = ${req.params.id} AND "schoolId" = ${schoolId}`;
    const reqRow = rows[0];
    if (!reqRow) return res.status(404).json({ error: "NOT_FOUND" });
    if (reqRow.status !== "PENDING") return res.json({ ok: true, alreadyDone: true });
    await prisma.$executeRaw`UPDATE "KitReissue" SET "status" = 'DONE' WHERE "id" = ${req.params.id} AND "schoolId" = ${schoolId}`;
    // Phase 104: reissue tabhi charge hoga jab school de de —
    // item ka price bacche ke kit due me jud jata hai.
    const priceRows = await prisma.$queryRaw`SELECT "pricePaise" FROM "KitPrice" WHERE "schoolId" = ${schoolId} AND "item" = ${reqRow.item}`;
    const price = priceRows[0]?.pricePaise || 0;
    if (price > 0) {
      await prisma.$executeRaw`UPDATE "Student" SET "kitExtraPaise" = "kitExtraPaise" + ${price}, "updatedAt" = NOW() WHERE "id" = ${reqRow.studentId} AND "schoolId" = ${schoolId}`;
    }
    return res.json({ ok: true, chargedPaise: price });
  } catch { return res.status(503).json({ error: "DB_UPDATE_NEEDED" }); }
}));

export default router;
