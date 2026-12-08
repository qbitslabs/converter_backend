/**
 * Creates the initial admin from ADMIN_EMAIL / ADMIN_PASSWORD.
 * There is no public admin registration; this script is the only way to create one.
 *
 *   ADMIN_EMAIL=you@company.com ADMIN_PASSWORD='long-secret' npm run db:seed
 */
import "dotenv/config";
import argon2 from "argon2";
import { PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

async function main() {
  const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD ?? "";
  const reset = ["true", "1"].includes((process.env.ADMIN_RESET_PASSWORD ?? "").toLowerCase());

  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
    throw new Error("ADMIN_EMAIL must be set to a valid email address");
  }

  const existing = await prisma.admin.findUnique({ where: { email } });
  if (existing && !reset) {
    console.log(`Admin ${email} already exists; leaving it unchanged (set ADMIN_RESET_PASSWORD=true to reset).`);
    return;
  }

  if (password.length < 12 || !/[A-Za-z]/.test(password) || !/\d/.test(password)) {
    throw new Error("ADMIN_PASSWORD must be at least 12 characters and contain letters and digits");
  }

  const passwordHash = await argon2.hash(password, { type: argon2.argon2id });
  if (existing) {
    await prisma.admin.update({ where: { email }, data: { passwordHash } });
    await prisma.adminSession.updateMany({ where: { adminId: existing.id, revokedAt: null }, data: { revokedAt: new Date() } });
    console.log(`Password reset for admin ${email}; existing sessions revoked.`);
  } else {
    await prisma.admin.create({ data: { email, passwordHash } });
    console.log(`Created admin ${email}.`);
  }
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
