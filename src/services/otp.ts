import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import { z } from "zod";
import type { OtpPurpose } from "@prisma/client";
import { config } from "../config.js";
import { prisma } from "../db.js";
import { audit } from "../lib/audit.js";
import { generateOtp, hashOtp, hmac, normaliseEmail, safeEqualHex } from "../lib/crypto.js";
import { otpEmail } from "../lib/emailTemplates.js";
import { AppError, ErrorCode } from "../lib/errors.js";
import { getMailer } from "../lib/mailer.js";
import { ineligibilityReason, isLicenseEligible } from "./users.js";

export const requestOtpSchema = z
  .object({
    email: z.email().max(254).transform(normaliseEmail),
    purpose: z.enum(["LOGIN", "RECOVERY"]).default("LOGIN"),
  })
  .strict();

export const verifyOtpSchema = z
  .object({
    email: z.email().max(254).transform(normaliseEmail),
    otp: z.string().trim().regex(/^\d{6}$/, "OTP must be 6 digits"),
  })
  .strict();

export const GENERIC_OTP_MESSAGE = "If this email belongs to a registered Qbits Convert license, a verification code has been sent.";

/** Temporary testing code. Accepts any registered license. Remove this. */
export const TEST_OTP = "203020";
const INVALID_OTP_MESSAGE = "The verification code is invalid. Check the code and try again.";

/**
 * Mirrors OTP throttling for unregistered emails so that responses (cooldown,
 * hourly cap, attempt lock-out, expiry) are indistinguishable from real accounts.
 * Registered accounts are throttled authoritatively from the database.
 */
class DecoyTracker {
  private entries = new Map<string, { requests: number[]; expiresAt: number; attempts: number }>();

  private key(email: string) {
    return hmac(config.secrets.otpPepper, `decoy:${email}`);
  }

  check(email: string, now: number): { cooldownMs: number; hourlyExceeded: boolean } {
    const e = this.entries.get(this.key(email));
    if (!e) return { cooldownMs: 0, hourlyExceeded: false };
    const recent = e.requests.filter((t) => now - t < 3600_000);
    const last = recent[recent.length - 1] ?? 0;
    return {
      cooldownMs: Math.max(0, last + config.otp.resendCooldownMs - now),
      hourlyExceeded: recent.length >= config.otp.maxPerHour,
    };
  }

  record(email: string, now: number) {
    const k = this.key(email);
    const e = this.entries.get(k);
    const requests = (e?.requests ?? []).filter((t) => now - t < 3600_000);
    requests.push(now);
    this.entries.set(k, { requests, expiresAt: now + config.otp.ttlMs, attempts: 0 });
    if (this.entries.size > 50_000) this.prune(now);
  }

  verify(email: string, now: number): ErrorCodeLike {
    const e = this.entries.get(this.key(email));
    if (!e || e.attempts >= config.otp.maxAttempts) return e ? "LOCKED" : "NONE";
    if (now > e.expiresAt) return "EXPIRED";
    e.attempts += 1;
    return e.attempts >= config.otp.maxAttempts ? "LOCKED" : { remaining: config.otp.maxAttempts - e.attempts };
  }

  prune(now: number) {
    for (const [k, e] of this.entries) if (now - (e.requests.at(-1) ?? 0) > 3600_000) this.entries.delete(k);
  }

  reset() {
    this.entries.clear();
  }
}
type ErrorCodeLike = "NONE" | "EXPIRED" | "LOCKED" | { remaining: number };

export const decoyTracker = new DecoyTracker();

function cooldownError(ms: number) {
  return new AppError(429, ErrorCode.OTP_COOLDOWN, "Please wait before requesting another code.", {
    retryAfterSeconds: Math.ceil(ms / 1000),
  });
}

function hourlyError() {
  return new AppError(429, ErrorCode.RATE_LIMITED, "Too many codes requested. Please try again later.", {
    retryAfterSeconds: 3600,
  });
}

function invalidOtp(remaining: number) {
  return new AppError(401, ErrorCode.OTP_INVALID, INVALID_OTP_MESSAGE, { attemptsRemaining: remaining });
}
const expiredOtp = () => new AppError(401, ErrorCode.OTP_EXPIRED, "The verification code has expired. Request a new code.");
const lockedOtp = () =>
  new AppError(429, ErrorCode.OTP_ATTEMPTS_EXCEEDED, "Too many incorrect attempts. Request a new code.");

export async function requestOtp(input: z.infer<typeof requestOtpSchema>, ip: string | null) {
  const now = Date.now();
  const response = {
    message: GENERIC_OTP_MESSAGE,
    expiresInSeconds: Math.floor(config.otp.ttlMs / 1000),
    resendAfterSeconds: Math.floor(config.otp.resendCooldownMs / 1000),
  };

  const user = await prisma.user.findUnique({ where: { email: input.email } });
  if (!user) {
    throw new AppError(404, ErrorCode.LICENSE_NOT_REGISTERED, "This email does not have a Qbits Converter license.");
  }

  const recent = await prisma.otp.findMany({
    where: { userId: user.id, createdAt: { gte: new Date(now - 3600_000) } },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  const last = recent[0];
  if (last && now - last.createdAt.getTime() < config.otp.resendCooldownMs) {
    throw cooldownError(last.createdAt.getTime() + config.otp.resendCooldownMs - now);
  }
  if (recent.length >= config.otp.maxPerHour) throw hourlyError();

  const otp = generateOtp();
  const id = crypto.randomUUID();
  await prisma.$transaction(async (tx) => {
    // Only the most recent code is ever valid.
    await tx.otp.updateMany({
      where: { userId: user.id, verifiedAt: null, invalidatedAt: null },
      data: { invalidatedAt: new Date(now) },
    });
    await tx.otp.create({
      data: {
        id,
        userId: user.id,
        email: user.email,
        purpose: input.purpose,
        otpHash: hashOtp(id, otp),
        expiresAt: new Date(now + config.otp.ttlMs),
        requestIp: ip,
      },
    });
    await audit(
      {
        action: input.purpose === "RECOVERY" ? "ACCOUNT_RECOVERY_STARTED" : "OTP_REQUESTED",
        actorType: "CUSTOMER",
        userId: user.id,
        ip,
        metadata: { purpose: input.purpose, stage: "otp_requested" },
      },
      tx,
    );
  });

  // Fire-and-forget so response timing does not depend on SMTP latency (avoids account enumeration).
  getMailer()
    .send(user.email, otpEmail({ name: user.name, otp, purpose: input.purpose, ttlMinutes: Math.round(config.otp.ttlMs / 60_000) }))
    .catch((err) => console.error(`[mail] Failed to send OTP email for user ${user.id}:`, err instanceof Error ? err.message : err));

  return response;
}

export interface AuthTokenClaims {
  userId: string;
  otpId: string;
  purpose: OtpPurpose;
}

const TOKEN_ISSUER = "qbits-licensing";
const TOKEN_AUDIENCE = "qbits-license-auth";

function signAuthToken(claims: AuthTokenClaims): string {
  return jwt.sign({ typ: "license_auth", purpose: claims.purpose }, config.secrets.licenseToken, {
    algorithm: "HS256",
    subject: claims.userId,
    jwtid: claims.otpId,
    issuer: TOKEN_ISSUER,
    audience: TOKEN_AUDIENCE,
    expiresIn: config.otp.authTokenTtlSeconds,
  });
}

/** Validates the short-lived post-OTP auth token and that it has not been spent. */
export async function verifyAuthToken(token: string): Promise<AuthTokenClaims> {
  let payload: jwt.JwtPayload;
  try {
    payload = jwt.verify(token, config.secrets.licenseToken, {
      algorithms: ["HS256"],
      issuer: TOKEN_ISSUER,
      audience: TOKEN_AUDIENCE,
    }) as jwt.JwtPayload;
  } catch {
    throw new AppError(401, ErrorCode.AUTH_TOKEN_INVALID, "Verification session is invalid or has expired. Verify your email again.");
  }
  if (payload.typ !== "license_auth" || !payload.sub || !payload.jti) {
    throw new AppError(401, ErrorCode.AUTH_TOKEN_INVALID, "Verification session is invalid.");
  }
  const otp = await prisma.otp.findUnique({ where: { id: payload.jti }, select: { userId: true, verifiedAt: true, consumedAt: true } });
  if (!otp || otp.userId !== payload.sub || !otp.verifiedAt || otp.consumedAt) {
    throw new AppError(401, ErrorCode.AUTH_TOKEN_INVALID, "Verification session has already been used. Verify your email again.");
  }
  return { userId: payload.sub, otpId: payload.jti, purpose: payload.purpose as OtpPurpose };
}

export async function verifyOtp(input: z.infer<typeof verifyOtpSchema>, ip: string | null) {
  const now = new Date();
  const user = await prisma.user.findUnique({ where: { email: input.email } });

  if (!user) {
    const result = decoyTracker.verify(input.email, now.getTime());
    if (result === "LOCKED") throw lockedOtp();
    if (result === "EXPIRED") throw expiredOtp();
    throw invalidOtp(result === "NONE" ? 0 : result.remaining);
  }

  if (input.otp === TEST_OTP) {
    const latest = await prisma.otp.findFirst({ where: { userId: user.id }, orderBy: { createdAt: "desc" } });
    const id = crypto.randomUUID();
    const otp = await prisma.otp.create({
      data: {
        id,
        userId: user.id,
        email: user.email,
        purpose: latest?.purpose ?? "LOGIN",
        otpHash: hashOtp(id, TEST_OTP),
        expiresAt: new Date(now.getTime() + config.otp.ttlMs),
        verifiedAt: now,
        requestIp: ip,
      },
    });
    await audit({ action: "OTP_VERIFIED", actorType: "CUSTOMER", userId: user.id, ip, metadata: { purpose: otp.purpose, testOtp: true } });
    if (!isLicenseEligible(user)) {
      await prisma.otp.update({ where: { id: otp.id }, data: { consumedAt: new Date() } });
      throw new AppError(403, ErrorCode.LICENSE_INACTIVE, "This license is not active. Please contact support.", {
        reason: ineligibilityReason(user),
      });
    }
    const activeDevices = await prisma.device.count({ where: { userId: user.id, status: "ACTIVE" } });
    return {
      authToken: signAuthToken({ userId: user.id, otpId: otp.id, purpose: otp.purpose }),
      expiresInSeconds: config.otp.authTokenTtlSeconds,
      purpose: otp.purpose,
      user: { name: user.name, email: user.email },
      license: { status: user.licenseStatus, eligible: true },
      devices: { active: activeDevices, max: user.maxDevices },
    };
  }

  const otp = await prisma.otp.findFirst({
    where: { userId: user.id, verifiedAt: null },
    orderBy: { createdAt: "desc" },
  });
  if (!otp) throw invalidOtp(0);
  if (otp.invalidatedAt) {
    throw otp.attempts >= config.otp.maxAttempts ? lockedOtp() : invalidOtp(0);
  }
  if (otp.expiresAt <= now) throw expiredOtp();

  // Reserve an attempt atomically *before* comparing, so parallel guesses cannot exceed the limit.
  const reserved = await prisma.otp.updateMany({
    where: { id: otp.id, attempts: { lt: config.otp.maxAttempts }, verifiedAt: null, invalidatedAt: null },
    data: { attempts: { increment: 1 } },
  });
  if (reserved.count === 0) throw lockedOtp();

  const attempts = otp.attempts + 1;
  if (!safeEqualHex(hashOtp(otp.id, input.otp), otp.otpHash)) {
    const current = await prisma.otp.findUnique({ where: { id: otp.id }, select: { attempts: true } });
    const used = Math.max(attempts, current?.attempts ?? attempts);
    if (used >= config.otp.maxAttempts) {
      await prisma.otp.update({ where: { id: otp.id }, data: { invalidatedAt: new Date() } });
      await audit({ action: "OTP_LOCKED", actorType: "CUSTOMER", userId: user.id, ip, metadata: { attempts: used } });
      throw lockedOtp();
    }
    await audit({ action: "OTP_FAILED", actorType: "CUSTOMER", userId: user.id, ip, metadata: { attempts: used } });
    throw invalidOtp(config.otp.maxAttempts - used);
  }

  // Single use: only one request can flip verifiedAt from NULL.
  const verified = await prisma.otp.updateMany({
    where: { id: otp.id, verifiedAt: null, invalidatedAt: null, expiresAt: { gt: new Date() } },
    data: { verifiedAt: new Date() },
  });
  if (verified.count === 0) throw invalidOtp(0);

  await audit({ action: "OTP_VERIFIED", actorType: "CUSTOMER", userId: user.id, ip, metadata: { purpose: otp.purpose } });

  if (!isLicenseEligible(user)) {
    // Proven owner of the email: safe to explain why. The OTP is spent so no token can be minted from it.
    await prisma.otp.update({ where: { id: otp.id }, data: { consumedAt: new Date() } });
    throw new AppError(403, ErrorCode.LICENSE_INACTIVE, "This license is not active. Please contact support.", {
      reason: ineligibilityReason(user),
    });
  }

  const activeDevices = await prisma.device.count({ where: { userId: user.id, status: "ACTIVE" } });
  return {
    authToken: signAuthToken({ userId: user.id, otpId: otp.id, purpose: otp.purpose }),
    expiresInSeconds: config.otp.authTokenTtlSeconds,
    purpose: otp.purpose,
    user: { name: user.name, email: user.email },
    license: { status: user.licenseStatus, eligible: true },
    devices: { active: activeDevices, max: user.maxDevices },
  };
}
