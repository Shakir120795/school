import { prisma } from "../db.js";
import { deviceCommandsReady, cardUidValueReady, cardPurposeReady } from "../utils/deviceCompat.js";

// Phase 78: app -> gate device sync (the locked two-way design). When a card
// is linked or a staff fingerprint PIN is set in the app, a ZKTeco/ADMS user
// command is queued for every active gate device of the school; the device
// polls /iclock/getrequest and applies it, so the machine always holds the
// same card list as the app. Queueing is probe-guarded: before the
// DeviceCommand table lands it is a silent no-op.

export function asciiName(name) {
  return String(name || "")
    .replace(/[^\x20-\x7E]/g, " ")
    .replace(/[\t\r\n]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 24) || "USER";
}

// Live finding (7 Dec 2026, K30 Pro): the reader reports a card WITHOUT
// leading zeros — printed 0008692732 reads back as 8692732 — and the
// machine matches its stored CardNo literally, so a zero-padded CardNo
// never verifies on the device. All-digit numbers therefore go to the
// machine in no-leading-zero form, for PIN and CardNo alike, in upserts
// and deletes, so the machine-side identity stays consistent. The app
// keeps the printed form; ATTLOG taps still resolve server-side through
// the scan engine's candidate forms (incl. zero-padded ones).
export function devicePinForm(value) {
  const v = String(value || "").trim();
  return /^\d+$/.test(v) ? v.replace(/^0+(?=\d)/, "") : v;
}

// Command shape proven LIVE on the K30 Pro (8 Dec 2026): this firmware
// silently DROPS the CardNo= field — users arrived with an empty Card
// Number and every tap failed — while Card= lands and verifies on tap
// (a queued TEST user with Passwd=/Card=<decimal>/TZ= verified against
// the real card). The field set below mirrors that proven command.
export function userUpsertCommand({ pin, name, cardNo }) {
  return `DATA USER PIN=${devicePinForm(pin)}\tName=${asciiName(name)}\tPasswd=\tCard=${cardNo ? devicePinForm(cardNo) : ""}\tGrp=1\tTZ=`;
}

export function userDeleteCommand(pin) {
  return `DATA DELETE USER PIN=${devicePinForm(pin)}`;
}

async function activeDevices(schoolId) {
  return prisma.device.findMany({ where: { schoolId, status: "ACTIVE" }, select: { id: true } });
}

async function queue(schoolId, deviceId, command) {
  await prisma.deviceCommand.create({ data: { schoolId, deviceId, command } });
}

export async function queueUserUpsert(schoolId, user) {
  if (!(await deviceCommandsReady())) return 0;
  const devices = await activeDevices(schoolId);
  for (const d of devices) await queue(schoolId, d.id, userUpsertCommand(user));
  return devices.length;
}

export async function queueUserDelete(schoolId, pin) {
  if (!(await deviceCommandsReady()) || !pin) return 0;
  const devices = await activeDevices(schoolId);
  for (const d of devices) await queue(schoolId, d.id, userDeleteCommand(pin));
  return devices.length;
}

// Full rebuild for ONE device: drop its pending queue, then queue every
// active card / staff PIN the app holds a number for. Cards linked before
// uidValue existed have no number stored; they are counted as skipped so
// the office knows to re-link them once.
export async function queueFullSync(schoolId, deviceId) {
  if (!(await deviceCommandsReady())) return { ready: false, queued: 0, skipped: 0 };
  await prisma.deviceCommand.deleteMany({ where: { schoolId, deviceId, status: "PENDING" } });
  let queued = 0;
  let skipped = 0;
  if (await cardUidValueReady()) {
    const withPurpose = await cardPurposeReady();
    const rows = withPurpose
      ? await prisma.$queryRaw`
          SELECT c."uidValue" AS pin, c."ownerType" AS kind, c."purpose" AS purpose,
                 c."teacherProfileId" AS teacher_id,
                 s."fullName" AS student_name, t."displayName" AS teacher_name
          FROM "CardCredential" c
          LEFT JOIN "Student" s ON s."id" = c."studentId"
          LEFT JOIN "TeacherProfile" t ON t."id" = c."teacherProfileId"
          WHERE c."schoolId" = ${schoolId} AND c."kind" = 'NFC' AND c."status" = 'ACTIVE'`
      : await prisma.$queryRaw`
          SELECT c."uidValue" AS pin, c."ownerType" AS kind, NULL AS purpose,
                 c."teacherProfileId" AS teacher_id,
                 s."fullName" AS student_name, t."displayName" AS teacher_name
          FROM "CardCredential" c
          LEFT JOIN "Student" s ON s."id" = c."studentId"
          LEFT JOIN "TeacherProfile" t ON t."id" = c."teacherProfileId"
          WHERE c."schoolId" = ${schoolId} AND c."kind" = 'NFC' AND c."status" = 'ACTIVE'`;
    // Phase 87: teacher ki PIN row + CARD row EK machine-user hai
    // (PIN=pin, Card=cardNo). Sirf card ho to card number hi PIN.
    const staffByTeacher = new Map();
    for (const r of rows) {
      if (!r.pin) { skipped += 1; continue; }
      if (r.kind === "STUDENT") {
        await queue(schoolId, deviceId, userUpsertCommand({ pin: r.pin, name: r.student_name, cardNo: r.pin }));
        queued += 1;
      } else {
        const cur = staffByTeacher.get(r.teacher_id) || { name: r.teacher_name, pin: null, cardNo: null };
        if (r.purpose === "CARD") cur.cardNo = r.pin;
        else cur.pin = r.pin;
        staffByTeacher.set(r.teacher_id, cur);
      }
    }
    for (const s of staffByTeacher.values()) {
      await queue(schoolId, deviceId, userUpsertCommand({
        pin: s.pin || s.cardNo,
        name: s.name,
        cardNo: s.cardNo || "",
      }));
      queued += 1;
    }
  } else {
    const count = await prisma.cardCredential.count({ where: { schoolId, kind: "NFC", status: "ACTIVE" } });
    skipped = count;
  }
  return { ready: true, queued, skipped };
}

// Phase 112: machine dusri school se aayi ho to purane user app se
// hi saaf — dusri schools ke saare card/PIN ke DELETE command queue,
// phir is school ka full sync. 500 bacche bhi ek click me.
export async function queueClearForeignUsers(schoolId, deviceId) {
  if (!(await deviceCommandsReady()) || !(await cardUidValueReady())) return { ready: false, deleted: 0 };
  const rows = await prisma.$queryRaw`
    SELECT DISTINCT "uidValue" AS pin FROM "CardCredential"
    WHERE "kind" = 'NFC' AND "uidValue" IS NOT NULL
      AND NOT ("schoolId" = ${schoolId} AND "status" = 'ACTIVE')`;
  let deleted = 0;
  for (const r of rows) {
    if (!r.pin) continue;
    await queue(schoolId, deviceId, userDeleteCommand(r.pin));
    deleted += 1;
  }
  return { ready: true, deleted };
}
