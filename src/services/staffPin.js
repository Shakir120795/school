// Phase 135 (shakir): fingerprint PIN = mobile number (10 digit).
// Teacher/staff add ya import hote hi PIN apne aap set + machine
// sync queue. Machine par usi number (mobile) par fingerprint
// enrol karna hai — tap par number aayega, attendance lag jayegi.
import { prisma } from "../db.js";
import { hashToken, nfcToken } from "../utils/security.js";
import { cardUidValueReady, cardPurposeReady } from "../utils/deviceCompat.js";
import { queueUserUpsert } from "./deviceSync.js";

export async function ensureMobilePin(schoolId, teacher, phoneRaw) {
  const pin = String(phoneRaw || "").replace(/\D/g, "").slice(-10);
  if (pin.length !== 10 || !teacher?.id) return null;
  try {
    const tokenHash = hashToken(nfcToken(pin));
    const existing = await prisma.cardCredential.findUnique({ where: { tokenHash } });
    if (existing && existing.status === "ACTIVE" && existing.teacherProfileId !== teacher.id) return null;
    const card = existing
      ? await prisma.cardCredential.update({
          where: { id: existing.id },
          data: { schoolId, studentId: null, teacherProfileId: teacher.id, ownerType: "STAFF", status: "ACTIVE", issuedAt: new Date(), revokedAt: null, revokeReason: null, uidLast4: pin.slice(-4) },
        })
      : await prisma.cardCredential.create({
          data: { schoolId, ownerType: "STAFF", teacherProfileId: teacher.id, tokenHash, kind: "NFC", uidLast4: pin.slice(-4) },
        });
    if (await cardUidValueReady()) {
      await prisma.$executeRaw`UPDATE "CardCredential" SET "uidValue" = ${pin} WHERE "id" = ${card.id}`;
    }
    if (await cardPurposeReady()) {
      await prisma.$executeRaw`UPDATE "CardCredential" SET "purpose" = 'PIN' WHERE "id" = ${card.id}`;
    }
    await queueUserUpsert(schoolId, { pin, name: teacher.displayName || "", cardNo: "" });
    return pin;
  } catch { return null; }
}
