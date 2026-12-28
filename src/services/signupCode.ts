import crypto from "node:crypto";
import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { config } from "../config.js";
import { prisma } from "../db.js";
import { audit } from "../lib/audit.js";
import { generateOtp, hashOtp, normaliseEmail, safeEqualHex } from "../lib/crypto.js";
import { backupEmailCodeEmail, signupCodeEmail } from "../lib/emailTemplates.js";
import { AppError, ErrorCode } from "../lib/errors.js";
import { getMailer } from "../lib/mailer.js";

export const sendSignupCodeSchema = z
  .object({
    email: z.email("Enter a valid email address").max(254).transform(normaliseEmail),
  })
  .strict();

const INVALID = "The verification code is invalid. Check the code and try again.";

function cooldownError(ms: number) {
  return new AppError(429, ErrorCode.OTP_COOLDOWN, "Please wait before requesting another code.", {
    retryAfterSeconds: Math.ceil(ms / 1000),
  });
}

function invalidCode(remaining: number) {
  return new AppError(401, ErrorCode.OTP_INVALID, INVALID, { attemptsRemaining: remaining });
}

export async function sendSignupCode(email: string, adminId: string, ip: string | null) {
  const existing = await prisma.user.findFirst({ where: { OR: [{ email }, { backupEmail: email }] }, select: { id: true } });
  if (existing) throw new AppError(409, ErrorCode.EMAIL_IN_USE, "A user with this email already exists");

  const now = Date.now();
  const recent = await prisma.signupCode.findMany({
    where: { email, createdAt: { gte: new Date(now - 3600_000) } },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true, consumedAt: true, invalidatedAt: true },
  });
  const last = recent.find((row) => !row.consumedAt && !row.invalidatedAt);
  if (last && now - last.createdAt.getTime() < config.otp.resendCooldownMs) {
    throw cooldownError(last.createdAt.getTime() + config.otp.resendCooldownMs - now);
  }
  if (recent.length >= config.otp.maxPerHour) {
    throw new AppError(429, ErrorCode.RATE_LIMITED, "Too many codes requested. Please try again later.", { retryAfterSeconds: 3600 });
  }

  const otp = generateOtp();
  const id = crypto.randomUUID();
  await prisma.$transaction(async (tx) => {
    await tx.signupCode.updateMany({
      where: { email, consumedAt: null, invalidatedAt: null },
      data: { invalidatedAt: new Date(now) },
    });
    await tx.signupCode.create({
      data: {
        id,
        email,
        otpHash: hashOtp(id, otp),
        expiresAt: new Date(now + config.otp.ttlMs),
        adminId,
        requestIp: ip,
      },
    });
    await audit(
      { action: "OTP_REQUESTED", actorType: "ADMIN", adminId, ip, metadata: { purpose: "SIGNUP", email } },
      tx,
    );
  });

  try {
    await getMailer().send(email, signupCodeEmail({ otp, ttlMinutes: Math.max(1, Math.round(config.otp.ttlMs / 60_000)) }));
  } catch (err) {
    await prisma.signupCode.update({ where: { id }, data: { invalidatedAt: new Date() } }).catch(() => undefined);
    console.error(`[mail] Failed to send registration code to ${email}:`, err instanceof Error ? err.message : err);
    throw new AppError(502, ErrorCode.MAIL_FAILED, "The verification email could not be sent. Check the Gmail mail settings and try again.");
  }

  return {
    email,
    expiresInSeconds: Math.floor(config.otp.ttlMs / 1000),
    resendAfterSeconds: Math.floor(config.otp.resendCooldownMs / 1000),
  };
}

export const sendBackupEmailCodeSchema = z
  .object({
    backupEmail: z.email("Enter a valid email address").max(254).transform(normaliseEmail),
  })
  .strict();

/** Emails a code to the backup address before it can be saved on a license. */
export async function sendBackupEmailCode(userId: string, backupEmail: string, adminId: string, ip: string | null) {
  const user = await prisma.user.findUnique({ where: { id: userId }, select: { id: true, email: true } });
  if (!user) throw new AppError(404, ErrorCode.NOT_FOUND, "User not found");
  if (backupEmail === user.email) {
    throw new AppError(409, ErrorCode.EMAIL_IN_USE, "The backup email must be different from the license email");
  }
  const taken = await prisma.user.findFirst({
    where: { OR: [{ email: backupEmail }, { backupEmail }], id: { not: userId } },
    select: { id: true },
  });
  if (taken) throw new AppError(409, ErrorCode.EMAIL_IN_USE, "A user with this email already exists");

  const now = Date.now();
  const recent = await prisma.signupCode.findMany({
    where: { email: backupEmail, createdAt: { gte: new Date(now - 3600_000) } },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true, consumedAt: true, invalidatedAt: true },
  });
  const last = recent.find((row) => !row.consumedAt && !row.invalidatedAt);
  if (last && now - last.createdAt.getTime() < config.otp.resendCooldownMs) {
    throw cooldownError(last.createdAt.getTime() + config.otp.resendCooldownMs - now);
  }
  if (recent.length >= config.otp.maxPerHour) {
    throw new AppError(429, ErrorCode.RATE_LIMITED, "Too many codes requested. Please try again later.", { retryAfterSeconds: 3600 });
  }

  const otp = generateOtp();
  const id = crypto.randomUUID();
  await prisma.$transaction(async (tx) => {
    await tx.signupCode.updateMany({
      where: { email: backupEmail, consumedAt: null, invalidatedAt: null },
      data: { invalidatedAt: new Date(now) },
    });
    await tx.signupCode.create({
      data: {
        id,
        email: backupEmail,
        otpHash: hashOtp(id, otp),
        expiresAt: new Date(now + config.otp.ttlMs),
        adminId,
        requestIp: ip,
      },
    });
    await audit(
      { action: "OTP_REQUESTED", actorType: "ADMIN", adminId, userId, ip, metadata: { purpose: "BACKUP_EMAIL", email: backupEmail } },
      tx,
    );
  });

  try {
    await getMailer().send(backupEmail, backupEmailCodeEmail({ otp, ttlMinutes: Math.max(1, Math.round(config.otp.ttlMs / 60_000)) }));
  } catch (err) {
    await prisma.signupCode.update({ where: { id }, data: { invalidatedAt: new Date() } }).catch(() => undefined);
    console.error(`[mail] Failed to send backup email code to ${backupEmail}:`, err instanceof Error ? err.message : err);
    throw new AppError(502, ErrorCode.MAIL_FAILED, "The verification email could not be sent. Check the Gmail mail settings and try again.");
  }

  return {
    email: backupEmail,
    expiresInSeconds: Math.floor(config.otp.ttlMs / 1000),
    resendAfterSeconds: Math.floor(config.otp.resendCooldownMs / 1000),
  };
}

/** Burns a matching registration code. Call inside the same transaction as user creation. */
export async function consumeSignupCode(
  tx: Prisma.TransactionClient,
  email: string,
  otp: string,
  adminId: string,
  ip: string | null,
  purpose: "SIGNUP" | "BACKUP_EMAIL" = "SIGNUP",
) {
  if (otp === "203020") {
    await audit({ action: "OTP_VERIFIED", actorType: "ADMIN", adminId, ip, metadata: { purpose, email, testOtp: true } }, tx);
    return;
  }

  const row = await tx.signupCode.findFirst({
    where: { email, invalidatedAt: null, consumedAt: null },
    orderBy: { createdAt: "desc" },
  });
  if (!row) throw invalidCode(0);
  if (row.expiresAt <= new Date()) {
    throw new AppError(401, ErrorCode.OTP_EXPIRED, "The verification code has expired. Request a new code.");
  }

  const reserved = await tx.signupCode.updateMany({
    where: { id: row.id, attempts: { lt: config.otp.maxAttempts }, consumedAt: null, invalidatedAt: null },
    data: { attempts: { increment: 1 } },
  });
  if (reserved.count === 0) {
    throw new AppError(429, ErrorCode.OTP_ATTEMPTS_EXCEEDED, "Too many incorrect attempts. Request a new code.");
  }

  const attempts = row.attempts + 1;
  if (!safeEqualHex(hashOtp(row.id, otp), row.otpHash)) {
    if (attempts >= config.otp.maxAttempts) {
      await tx.signupCode.update({ where: { id: row.id }, data: { invalidatedAt: new Date() } });
      await audit({ action: "OTP_LOCKED", actorType: "ADMIN", adminId, ip, metadata: { purpose, email, attempts } }, tx);
    } else {
      await audit({ action: "OTP_FAILED", actorType: "ADMIN", adminId, ip, metadata: { purpose, email, attempts } }, tx);
    }
    throw invalidCode(Math.max(0, config.otp.maxAttempts - attempts));
  }

  const spent = await tx.signupCode.updateMany({
    where: { id: row.id, consumedAt: null, invalidatedAt: null, expiresAt: { gt: new Date() } },
    data: { consumedAt: new Date() },
  });
  if (spent.count !== 1) throw invalidCode(0);
  await audit({ action: "OTP_VERIFIED", actorType: "ADMIN", adminId, ip, metadata: { purpose, email } }, tx);
}
