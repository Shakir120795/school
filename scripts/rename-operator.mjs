// Owner account ko demo pehchan se real pehchan par le jao
// (11 Dec 2026, shakir ka faisla): operator@demo.school /
// "Demo Operator" -> owner@thedigitalwork.in / "Shakir Malik".
// Password aur 2FA waisi hi rehti hai (user id nahi badalti);
// purane sessions revoke ho jate hain taaki nayi ID se fresh
// login ho. Demo schools/accounts ko haath nahi lagta.
//
// Usage (server par, repo root se):
//   node --env-file=.env scripts/rename-operator.mjs
//   node --env-file=.env scripts/rename-operator.mjs <newEmail> "<Full Name>"
import { prisma } from "../src/db.js";

const newEmail = String(process.argv[2] || "owner@thedigitalwork.in").trim().toLowerCase();
const newName = String(process.argv[3] || "Shakir Malik").trim();

const admins = await prisma.user.findMany({ where: { isPlatformAdmin: true } });
if (admins.length !== 1) {
  console.error(`Expected exactly 1 platform admin, found ${admins.length}. Nothing changed.`);
  process.exit(1);
}
const owner = admins[0];
if (owner.email === newEmail && owner.fullName === newName) {
  console.log(`Already ${newEmail} / ${newName}. Nothing to do.`);
  process.exit(0);
}
const clash = await prisma.user.findUnique({ where: { email: newEmail } });
if (clash && clash.id !== owner.id) {
  console.error(`Email ${newEmail} is already used by another account. Nothing changed.`);
  process.exit(1);
}

await prisma.user.update({
  where: { id: owner.id },
  data: { email: newEmail, fullName: newName },
});
const revoked = await prisma.authSession.updateMany({
  where: { userId: owner.id, revokedAt: null },
  data: { revokedAt: new Date() },
});
console.log(
  `Done. Owner is now ${newEmail} / ${newName} (was ${owner.email} / ${owner.fullName}). ` +
  `${revoked.count} old session(s) revoked — sign in with the new email, same password + 2FA code.`
);
await prisma.$disconnect();
