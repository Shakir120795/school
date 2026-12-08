import { Router } from "express";
import express from "express";
import { prisma } from "../db.js";
import { normalizeNfcUid, nfcToken } from "../utils/security.js";
import { processScan, resolveCard } from "../services/attendance.js";
import { alertGuardiansForScan } from "../services/scanAlerts.js";
import { localParts, dateOnly } from "../utils/time.js";
import { deviceSerialReady, deviceCommandsReady, deviceCmdNoReady } from "../utils/deviceCompat.js";

// Phase 78: ADMS / iclock server for gate machines (eSSL K30 Pro family —
// ZKTeco push protocol). The locked design:
//   * Bacche: RFID card tap on the machine -> attendance + parent alert.
//   * Staff: fingerprint on the machine, enrolled under the PIN set in the
//     app (People -> Staff fingerprint PIN) -> staff attendance.
//   * App -> device: user commands queued in DeviceCommand are pulled by
//     the device from /iclock/getrequest (two-way auto sync).
// Devices identify by serial number (SN), matched to the Device row whose
// serialNo the office saved in Settings. Unknown serials get a plain OK
// and nothing is recorded.

const router = Router();
router.use(express.text({ type: "*/*", limit: "1mb" }));

// The gate machine's clock runs 30 minutes behind IST (see the handshake
// comment): the firmware syncs to UTC + int(TimeZone) hours and drops the
// half hour. DEVICE_STAMP_FIX_MS is that missing half hour.
// Phase 81: we also send it in the Date header of every device response —
// the header is where the machine reads "UTC" from, so a +30 min Date
// makes the machine itself land exactly on IST (TimeZone=5 + 5:30 = the
// real offset). While this is being proven live, the stamp correction in
// processAttLog stays; once the display shows IST, the correction comes
// out and stamps need no fixing at all.
const DEVICE_STAMP_FIX_MS = 30 * 60 * 1000;
router.use((req, res, next) => {
  res.sendDate = false;
  res.setHeader("Date", new Date(Date.now() + DEVICE_STAMP_FIX_MS).toUTCString());
  next();
});

// Live capture (7 Dec 2026, K30 Pro): the machine asks for
// /iclock/cdata.aspx (PUSH dialect, options=all) — the plain paths were
// only ever exercised by our own probes, so the device got 404s and the
// server never saw it. Every route therefore answers BOTH spellings.
const P = (p) => [p, `${p}.aspx`];

async function deviceBySn(sn) {
  if (!sn || !(await deviceSerialReady())) return null;
  try {
    const rows = await prisma.$queryRaw`
      SELECT "id", "schoolId" FROM "Device"
      WHERE "serialNo" = ${String(sn).trim()} AND "status" = 'ACTIVE' LIMIT 1`;
    return rows[0] || null;
  } catch {
    return null;
  }
}

async function touch(deviceId) {
  try {
    await prisma.device.update({ where: { id: deviceId }, data: { lastSeenAt: new Date() } });
  } catch { /* never fail a device request over bookkeeping */ }
}

// The device clock is set to school-local time; its log stamps are naive
// local strings. Convert to a real instant using the school's timezone.
function tzOffsetMs(tz, date) {
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hour12: false, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  const p = Object.fromEntries(dtf.formatToParts(date).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

function naiveLocalToUtc(str, tz) {
  const m = String(str || "").match(/(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (!m) return null;
  const guess = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  return new Date(guess - tzOffsetMs(tz, new Date(guess)));
}

// A card tap reaches us as the device user PIN. The app stores the number
// exactly as printed on the card (usually 10 digits, leading zeros kept);
// the device may report it without leading zeros. Try the plausible forms.
function pinCandidates(pin) {
  const raw = String(pin || "").trim();
  const out = [];
  const push = (v) => { if (v && !out.includes(v)) out.push(v); };
  push(raw.toUpperCase());
  if (/^\d+$/.test(raw)) {
    push(raw.replace(/^0+/, "") || raw);
    push(raw.padStart(10, "0"));
    push(raw.padStart(8, "0"));
  }
  return out.map((c) => normalizeNfcUid(c)).filter(Boolean);
}

async function resolvePin(schoolId, pin) {
  for (const cand of pinCandidates(pin)) {
    const { card } = await resolveCard(schoolId, nfcToken(cand));
    if (card) return { card, token: nfcToken(cand) };
  }
  return { card: null, token: null };
}

async function autoDirection(schoolId, card, scannedAt, timezone) {
  const parts = localParts(scannedAt, timezone);
  const localDate = dateOnly(parts.dateStr);
  const day = card.ownerType === "STUDENT"
    ? await prisma.studentAttendance.findUnique({ where: { schoolId_studentId_localDate: { schoolId, studentId: card.studentId, localDate } } })
    : await prisma.staffAttendance.findUnique({ where: { schoolId_teacherProfileId_localDate: { schoolId, teacherProfileId: card.teacherProfileId, localDate } } });
  const entered = card.ownerType === "STUDENT" ? day?.entryAt : day?.checkInAt;
  return entered ? "EXIT" : "ENTRY";
}

// Interim stamp correction (see the Date-header note at the top): while
// the machine still runs 30 minutes slow, add the missing half hour back
// before any attendance logic (entry/exit, late, flags, parent alerts)
// sees the stamp. Removed once the Date trick is proven on the display.
async function processAttLog(device, body) {
  const school = await prisma.school.findUnique({ where: { id: device.schoolId }, select: { timezone: true } });
  const tz = school?.timezone || "Asia/Kolkata";
  let recorded = 0;
  let seen = 0;
  for (const line of String(body || "").split(/\r?\n/)) {
    const f = line.trim().split(/\s+/);
    if (f.length < 3 || !f[0]) continue;
    const pin = f[0];
    const stamp = `${f[1]} ${f[2] || ""}`;
    const status = f[3];
    const naive = naiveLocalToUtc(stamp, tz);
    if (!naive) continue;
    const scannedAt = new Date(naive.getTime() + DEVICE_STAMP_FIX_MS);
    seen += 1;
    const { card, token } = await resolvePin(device.schoolId, pin);
    if (!card) continue;
    let eventType = null;
    if (status === "0") eventType = "ENTRY";
    else if (status === "1") eventType = "EXIT";
    else eventType = await autoDirection(device.schoolId, card, scannedAt, tz);
    const result = await processScan({
      schoolId: device.schoolId,
      deviceId: device.id,
      qrToken: token,
      eventType,
      source: "NFC",
      scannedAt,
      idempotencyKey: `adms:${device.id}:${pin}:${stamp}`,
    });
    if (result.outcome === "RECORDED") {
      recorded += 1;
      if (result.kind === "STUDENT") {
        await alertGuardiansForScan({ schoolId: device.schoolId, studentId: result.personId, eventType, scannedAt });
      }
    }
  }
  return { seen, recorded };
}

// --- Device handshake + data push (GET = options request, POST = logs) ---
router.get(P("/iclock/cdata"), async (req, res) => {
  const sn = req.query.SN || req.query.sn;
  const device = await deviceBySn(sn);
  res.type("text/plain");
  if (!device) return res.send("OK");
  await touch(device.id);
  if (req.query.options) {
    // TimeZone=5 + DEVICE_STAMP_FIX_MS is the settled clock design
    // (live-proven 8 Dec 2026, K30 Pro fw 8.0.4.3): while connected, this
    // firmware re-syncs its clock on the poll cycle to UTC + int(TimeZone)
    // HOURS — the fraction is dropped, so no value can express IST
    // (+5:30): 11 ran IST+5:30, 0 ran UTC, 5.5 ran UTC+5, and omitting the
    // field changed nothing (the stored value kept applying). Every
    // manual clock set was overwritten within seconds; with the LAN cable
    // out the clock never moved. So the device is left at UTC+5 and the
    // server adds the missing half hour to every stamp it sends. The
    // device's own screen stays 30 minutes slow — a firmware limit.
    return res.send(
      `GET OPTION FROM: ${sn}\r\n` +
      "Stamp=9999\r\nOpStamp=9999\r\nPhotoStamp=9999\r\n" +
      "ErrorDelay=30\r\nDelay=10\r\nTransTimes=00:00;23:59\r\nTransInterval=1\r\n" +
      "TransFlag=1111100000\r\nTimeZone=5\r\nRealtime=1\r\nEncrypt=0\r\n"
    );
  }
  return res.send("OK");
});

router.post(P("/iclock/cdata"), async (req, res) => {
  const sn = req.query.SN || req.query.sn;
  const device = await deviceBySn(sn);
  res.type("text/plain");
  if (!device) return res.send("OK");
  await touch(device.id);
  const table = String(req.query.table || "").toUpperCase();
  if (table === "ATTLOG") {
    try {
      const { recorded } = await processAttLog(device, req.body);
      return res.send(`OK: ${recorded}`);
    } catch {
      return res.send("OK");
    }
  }
  return res.send("OK");
});

// --- App -> device commands ---
// Phase 78c: the id after `C:` MUST be numeric — ZKTeco firmware parses it
// as an integer and silently drops lines whose id is not a number, so the
// cuid row id is never sent. Rows carry a numeric cmdNo (SERIAL, applied
// via /platform/apply-db-updates). Until that column exists the queue is
// left untouched (returning "OK" without marking SENT) so nothing is lost.
router.get(P("/iclock/getrequest"), async (req, res) => {
  const sn = req.query.SN || req.query.sn;
  const device = await deviceBySn(sn);
  res.type("text/plain");
  if (!device || !(await deviceCommandsReady()) || !(await deviceCmdNoReady())) return res.send("OK");
  await touch(device.id);
  const pending = await prisma.$queryRaw`
    SELECT "id", "cmdNo", "command" FROM "DeviceCommand"
    WHERE "schoolId" = ${device.schoolId} AND "deviceId" = ${device.id} AND "status" = 'PENDING'
    ORDER BY "createdAt" ASC LIMIT 50`;
  if (!pending.length) return res.send("OK");
  await prisma.deviceCommand.updateMany({
    where: { id: { in: pending.map((c) => c.id) } },
    data: { status: "SENT", sentAt: new Date() },
  });
  return res.send(pending.map((c) => `C:${c.cmdNo}:${c.command}`).join("\r\n"));
});

router.post(P("/iclock/devicecmd"), async (req, res) => {
  const sn = req.query.SN || req.query.sn;
  const device = await deviceBySn(sn);
  res.type("text/plain");
  if (!device || !(await deviceCommandsReady())) return res.send("OK");
  const body = typeof req.body === "string" ? req.body : "";
  const idMatch = body.match(/ID=([A-Za-z0-9]+)/);
  const retMatch = body.match(/Return=(-?\d+)/);
  if (idMatch) {
    const ok = !retMatch || retMatch[1] === "0";
    const raw = idMatch[1];
    if (/^\d+$/.test(raw) && (await deviceCmdNoReady())) {
      // Phase 78c ack: numeric cmdNo (what getrequest sent).
      await prisma.$executeRaw`UPDATE "DeviceCommand" SET "status" = ${ok ? "DONE" : "FAILED"}, "ackedAt" = NOW() WHERE "cmdNo" = ${parseInt(raw, 10)} AND "deviceId" = ${device.id}`;
    } else {
      // Legacy fallback: cuid row id (never sent since 78c).
      await prisma.deviceCommand.updateMany({
        where: { id: raw, deviceId: device.id },
        data: { status: ok ? "DONE" : "FAILED", ackedAt: new Date() },
      });
    }
  }
  return res.send("OK");
});

router.get(P("/iclock/ping"), async (req, res) => {
  res.type("text/plain").send("OK");
});

export default router;
