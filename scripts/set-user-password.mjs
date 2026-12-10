// Set a user's password from the server terminal (operator/demo accounts
// have no self-service change-password screen). The password is typed
// hidden, never printed, never stored anywhere except as the app's own
// scrypt hash. All existing sessions for the user are revoked.
//
// Usage (on the server, from the repo root):
//   node --env-file=.env scripts/set-user-password.mjs operator@demo.school
import readline from "node:readline";
import { prisma } from "../src/db.js";
import { hashPassword } from "../src/utils/security.js";

function askHidden(prompt) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = () => {}; // swallow echo of typed characters
    process.stdout.write(prompt);
    rl.question("", (answer) => {
      rl.close();
      process.stdout.write("\n");
      resolve(answer);
    });
  });
}

const email = String(process.argv[2] || "").trim().toLowerCase();
if (!email) {
  console.error("Usage: node --env-file=.env scripts/set-user-password.mjs <email>");
  process.exit(1);
}

const user = await prisma.user.findUnique({ where: { email } });
if (!user) {
  console.error(`No user with email ${email}`);
  process.exit(1);
}
console.log(`Setting password for ${email}${user.isPlatformAdmin ? " (PLATFORM OPERATOR)" : ""}`);

const pw1 = await askHidden("New password (hidden): ");
const pw2 = await askHidden("Type it again: ");
if (pw1 !== pw2) {
  console.error("Passwords do not match. Nothing changed.");
  process.exit(1);
}
if (pw1.length < 12 || !/[a-zA-Z]/.test(pw1) || !/\d/.test(pw1)) {
  console.error("Use at least 12 characters with letters and a number. Nothing changed.");
  process.exit(1);
}

await prisma.user.update({ where: { id: user.id }, data: { passwordHash: await hashPassword(pw1) } });
const revoked = await prisma.authSession.updateMany({
  where: { userId: user.id, revokedAt: null },
  data: { revokedAt: new Date() },
});
console.log(`Done. Password updated for ${email}; ${revoked.count} old session(s) revoked. The old password no longer works.`);
await prisma.$disconnect();
