// Phase 82: UserTotp table probe (deviceCompat pattern). The 2FA
// code ships before the table exists on a given server — until the
// operator runs Console -> Database Update, every 2FA check must
// quietly behave as "not enabled" so login never breaks.
import { prisma } from "../db.js";

let cached = null; // null = unknown, true/false once probed

export async function totpTableReady() {
  // Schema me model naya hai — jab tak server par `prisma generate`
  // + restart nahi hota, client me userTotp hoga hi nahi. Us halat
  // me bhi feature inert rahe, login kabhi na toote.
  if (!prisma.userTotp) return false;
  if (cached !== null) return cached;
  try {
    const rows = await prisma.$queryRawUnsafe(
      `SELECT 1 FROM information_schema.tables WHERE table_name = 'UserTotp' LIMIT 1`
    );
    cached = rows.length > 0;
  } catch {
    cached = false;
  }
  return cached;
}

// After apply-db-updates creates the table in this same process,
// drop the cached "missing" answer so 2FA turns on without a restart.
export function resetTotpProbe() {
  cached = null;
}

export async function enabledTotpFor(userId) {
  if (!(await totpTableReady())) return null;
  const row = await prisma.userTotp.findUnique({ where: { userId } });
  return row && row.enabledAt ? row : null;
}
