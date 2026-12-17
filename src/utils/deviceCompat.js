import { prisma } from "../db.js";

// Phase 78: gate-device (ADMS) support relies on columns/table that land via
// /platform/apply-db-updates AFTER the code deploys. Probe for them (the
// studentCompat pattern) so older/live-without-apply states degrade instead
// of 500ing: no serial column -> devices simply never match a school; no
// uidValue column -> card numbers are not kept for device sync; no command
// table -> sync queueing is a no-op.
const cache = { serial: null, uidValue: null, commands: null, cmdNo: null, purpose: null };

async function hasColumn(table, column) {
  try {
    const rows = await prisma.$queryRaw`
      SELECT 1 AS ok FROM information_schema.columns
      WHERE table_name = ${table} AND column_name = ${column} LIMIT 1`;
    return rows.length > 0;
  } catch {
    return false;
  }
}

async function hasTable(table) {
  try {
    const rows = await prisma.$queryRaw`
      SELECT 1 AS ok FROM information_schema.tables
      WHERE table_name = ${table} LIMIT 1`;
    return rows.length > 0;
  } catch {
    return false;
  }
}

export async function deviceSerialReady() {
  if (cache.serial === null) cache.serial = await hasColumn("Device", "serialNo");
  return cache.serial;
}

export async function cardUidValueReady() {
  if (cache.uidValue === null) cache.uidValue = await hasColumn("CardCredential", "uidValue");
  return cache.uidValue;
}

export async function deviceCommandsReady() {
  if (cache.commands === null) cache.commands = await hasTable("DeviceCommand");
  return cache.commands;
}

// Phase 78c: ZKTeco parses the command id in `C:{id}:{command}` as an
// integer; the cuid row id is ignored by the firmware, so commands carry a
// numeric cmdNo (SERIAL) instead. Until that column lands, getrequest must
// NOT consume the queue — pending commands stay PENDING.
export async function deviceCmdNoReady() {
  if (cache.cmdNo === null) cache.cmdNo = await hasColumn("DeviceCommand", "cmdNo");
  return cache.cmdNo;
}

// Phase 87: teacher ke paas dono ho sakte hain — fingerprint PIN
// bhi, RFID card bhi. CardCredential.purpose ('PIN' | 'CARD')
// batata hai kaunsi row kis kaam ki hai. Column na ho to staff
// card link band rehta hai (503), PIN wala purana rasta chalta hai.
export async function cardPurposeReady() {
  if (cache.purpose === null) cache.purpose = await hasColumn("CardCredential", "purpose");
  return cache.purpose;
}

export function resetDeviceProbes() {
  for (const k of Object.keys(cache)) cache[k] = null;
}

// Phase 96: teacher/staff detail columns (address, father/husband
// name) raw hain, apply-db-updates se aate hain.
export async function teacherDetailReady() {
  if (cache.teacherDetail == null) {
    cache.teacherDetail = (await hasColumn("TeacherProfile", "address")) &&
      (await hasColumn("TeacherProfile", "guardianName"));
  }
  return cache.teacherDetail;
}

// Phase 127: staff designation (Staff/Assistant/...) raw column.
export async function designationReady() {
  if (cache.designation == null) cache.designation = await hasColumn("TeacherProfile", "designation");
  return cache.designation;
}

// Phase 140: teacher DOB raw column (birthday line ke liye).
export async function teacherDobReady() {
  if (cache.teacherDob == null) cache.teacherDob = await hasColumn("TeacherProfile", "dateOfBirth");
  return cache.teacherDob;
}

export async function cardSchoolNameReady() {
  if (cache.cardSchoolName == null) cache.cardSchoolName = await hasColumn("School", "cardSchoolName");
  return cache.cardSchoolName;
}
