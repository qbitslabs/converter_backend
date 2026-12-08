import { Prisma, type Device, type DeviceSession, type User, type ChallengeAction } from "@prisma/client";
import { z } from "zod";
import { config } from "../config.js";
import { prisma, type Tx } from "../db.js";
import { audit } from "../lib/audit.js";
import { hashDeviceId, hashMachineAddress, hashSessionToken, maskDeviceIdHash, randomToken } from "../lib/crypto.js";
import { challengeMessage, parsePublicKey, verifySignature } from "../lib/deviceCrypto.js";
import { deviceReplacedEmail } from "../lib/emailTemplates.js";
import { AppError, ErrorCode, notFound } from "../lib/errors.js";
import { getMailer } from "../lib/mailer.js";
import { verifyAuthToken } from "./otp.js";
import { ineligibilityReason, isLicenseEligible, serializeDevice } from "./users.js";

// ---------------------------------------------------------------------------
// Request schemas (API contract for the desktop app)
// ---------------------------------------------------------------------------

const rawDeviceId = z
  .string()
  .trim()
  .min(16, "deviceId must be a random identifier of at least 16 characters")
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/, "deviceId must be URL-safe (A-Z a-z 0-9 _ -)");

const signed = {
  challengeId: z.uuid(),
  signature: z.string().trim().min(16).max(1024),
};

const macAddress = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/, "macAddress must be a MAC address");

const deviceIdentity = {
  deviceId: rawDeviceId,
  publicKey: z.string().trim().min(40).max(4096),
  deviceName: z.string().trim().min(1).max(100),
  platform: z.enum(["WINDOWS", "MACOS", "LINUX"]),
  macAddress: macAddress.optional(),
};

export const challengeSchema = z
  .object({ action: z.enum(["ACTIVATE", "REPLACE", "HEARTBEAT", "STATUS", "LOGOUT"]) })
  .strict();

export const activateSchema = z
  .object({ authToken: z.string().min(20).max(2048), ...deviceIdentity, ...signed })
  .strict();

export const sessionActionSchema = z
  .object({ sessionToken: z.string().min(20).max(256), deviceId: rawDeviceId, ...signed })
  .strict();

export const recoverSchema = z.object({ authToken: z.string().min(20).max(2048) }).strict();

export const resetPcSchema = z
  .object({ authToken: z.string().min(20).max(2048), ...deviceIdentity, ...signed })
  .strict();

export const replaceSchema = z
  .object({ authToken: z.string().min(20).max(2048), replaceDeviceId: z.uuid(), ...deviceIdentity, ...signed })
  .strict();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const TX_OPTIONS = { maxWait: 10_000, timeout: 15_000 };

async function lockUser(tx: Tx, userId: string): Promise<User> {
  await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId}::uuid FOR UPDATE`;
  const user = await tx.user.findUnique({ where: { id: userId } });
  if (!user) throw new AppError(401, ErrorCode.AUTH_TOKEN_INVALID, "Account no longer exists");
  return user;
}

function assertEligible(user: User) {
  if (!isLicenseEligible(user)) {
    throw new AppError(403, ErrorCode.LICENSE_INACTIVE, "This license is not active. Please contact support.", {
      reason: ineligibilityReason(user),
    });
  }
}

export async function issueChallenge(action: ChallengeAction, ip: string | null) {
  const challenge = await prisma.deviceChallenge.create({
    data: {
      nonce: randomToken(32),
      action,
      expiresAt: new Date(Date.now() + config.devices.challengeTtlMs),
      requestIp: ip,
    },
  });
  return {
    challengeId: challenge.id,
    nonce: challenge.nonce,
    action: challenge.action,
    expiresAt: challenge.expiresAt,
    signingFormat: "qbits-convert-v1\\n{action}\\n{challengeId}\\n{nonce}\\n{deviceId}",
  };
}

/**
 * Atomically burns a one-time challenge and checks the device's signature over it.
 * The burn runs outside the caller's transaction so a later rollback cannot make
 * the challenge reusable.
 */
async function consumeAndVerifyChallenge(
  action: ChallengeAction,
  challengeId: string,
  signature: string,
  deviceId: string,
  publicKeyPem: string,
) {
  const challenge = await prisma.deviceChallenge.findUnique({ where: { id: challengeId } });
  const burned = await prisma.deviceChallenge.updateMany({
    where: { id: challengeId, action, usedAt: null, expiresAt: { gt: new Date() } },
    data: { usedAt: new Date() },
  });
  if (!challenge || burned.count !== 1) {
    throw new AppError(401, ErrorCode.CHALLENGE_INVALID, "Challenge is invalid, expired or already used. Request a new challenge.");
  }
  const message = challengeMessage(action, challenge.id, challenge.nonce, deviceId);
  if (!verifySignature(publicKeyPem, message, signature)) {
    throw new AppError(401, ErrorCode.SIGNATURE_INVALID, "Device signature verification failed");
  }
}

/**
 * Marks ACTIVE devices with no heartbeat for DEVICE_STALE_AFTER_HOURS as LOGGED_OUT,
 * releasing their slot. Because the threshold is >= 3 heartbeat intervals, a
 * single missed heartbeat never frees a slot.
 */
async function releaseStaleDevices(tx: Tx | typeof prisma, where: Prisma.DeviceWhereInput = {}): Promise<number> {
  const cutoff = new Date(Date.now() - config.devices.staleAfterMs);
  const stale = await tx.device.findMany({ where: { ...where, status: "ACTIVE", lastSeenAt: { lt: cutoff } } });
  let released = 0;
  for (const d of stale) {
    const res = await tx.device.updateMany({
      where: { id: d.id, status: "ACTIVE", lastSeenAt: { lt: cutoff } },
      data: { status: "LOGGED_OUT", slot: null, loggedOutAt: new Date() },
    });
    if (res.count !== 1) continue;
    released++;
    await tx.deviceSession.updateMany({
      where: { deviceId: d.id, revokedAt: null },
      data: { revokedAt: new Date(), revokeReason: "STALE" },
    });
    await audit(
      {
        action: "DEVICE_SESSION_EXPIRED",
        actorType: "SYSTEM",
        userId: d.userId,
        deviceId: d.id,
        metadata: { deviceName: d.deviceName, lastSeenAt: d.lastSeenAt.toISOString() },
      },
      tx,
    );
  }
  return released;
}

async function createSession(tx: Tx, userId: string, deviceId: string) {
  await tx.deviceSession.updateMany({
    where: { deviceId, revokedAt: null },
    data: { revokedAt: new Date(), revokeReason: "SUPERSEDED" },
  });
  const sessionToken = randomToken(32);
  const session = await tx.deviceSession.create({
    data: {
      userId,
      deviceId,
      sessionTokenHash: hashSessionToken(sessionToken),
      expiresAt: new Date(Date.now() + config.devices.staleAfterMs),
    },
  });
  return { sessionToken, session };
}

async function consumeAuthToken(tx: Tx, otpId: string) {
  const res = await tx.otp.updateMany({ where: { id: otpId, consumedAt: null }, data: { consumedAt: new Date() } });
  if (res.count !== 1) {
    throw new AppError(401, ErrorCode.AUTH_TOKEN_INVALID, "Verification session has already been used. Verify your email again.");
  }
}

function sessionPayload(sessionToken: string, session: DeviceSession, device: Device, user: User, activeCount: number) {
  return {
    sessionToken,
    sessionExpiresAt: session.expiresAt,
    heartbeatIntervalSeconds: config.devices.heartbeatIntervalSeconds,
    device: { id: device.id, deviceName: device.deviceName, platform: device.platform, status: device.status },
    license: { status: user.licenseStatus, eligible: isLicenseEligible(user) },
    devices: { active: activeCount, max: user.maxDevices },
  };
}

function publicDeviceSummary(d: Device) {
  return {
    id: d.id,
    deviceName: d.deviceName,
    platform: d.platform,
    maskedDeviceId: maskDeviceIdHash(d.deviceIdHash),
    activatedAt: d.activatedAt,
    lastSeenAt: d.lastSeenAt,
  };
}

function freeSlot(active: Device[], maxDevices: number): number | null {
  if (active.length >= maxDevices) return null;
  const used = new Set(active.map((d) => d.slot));
  for (let s = 1; s <= maxDevices; s++) if (!used.has(s)) return s;
  return null;
}

function deviceLimitMessage(maxDevices: number) {
  return maxDevices === 1
    ? "This license is already active on its one allowed device. Log out from that device or use device recovery to replace it."
    : `This license is already active on ${maxDevices} devices. Log out from another device or use device recovery to replace one.`;
}

function isUniqueViolation(err: unknown) {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
}

// ---------------------------------------------------------------------------
// Activation
// ---------------------------------------------------------------------------

function macHashOf(value: string | undefined): string | null {
  return value ? hashMachineAddress(value) : null;
}

const unrecognizedPc = () =>
  new AppError(
    403,
    ErrorCode.PC_NOT_RECOGNIZED,
    "This PC is not registered on this license. Sign-in continues only when the saved PC id or MAC address matches.",
  );

export async function activateDevice(input: z.infer<typeof activateSchema>, ip: string | null) {
  const claims = await verifyAuthToken(input.authToken);
  const key = parsePublicKey(input.publicKey);
  const deviceIdHash = hashDeviceId(input.deviceId);
  const macAddressHash = macHashOf(input.macAddress);

  type Outcome =
    | { kind: "ok"; payload: ReturnType<typeof sessionPayload>; newDevice: boolean }
    | { kind: "limit"; active: Device[]; maxDevices: number };

  let outcome: Outcome;
  try {
    outcome = await prisma.$transaction(async (tx): Promise<Outcome> => {
      // Serialises all activations for this account; the (userId, slot) unique index is the backstop.
      const user = await lockUser(tx, claims.userId);
      assertEligible(user);
      await consumeAndVerifyChallenge("ACTIVATE", input.challengeId, input.signature, input.deviceId, key.pem);

      const existing = await tx.device.findUnique({ where: { userId_deviceIdHash: { userId: user.id, deviceIdHash } } });
      if (existing && existing.publicKey !== key.pem) {
        throw new AppError(
          409,
          ErrorCode.DEVICE_KEY_MISMATCH,
          "This device ID is registered with a different key. Reset the app's device identity and use device recovery.",
        );
      }

      if (existing?.status === "ACTIVE") {
        await consumeAuthToken(tx, claims.otpId);
        const device = await tx.device.update({
          where: { id: existing.id },
          data: { lastSeenAt: new Date(), deviceName: input.deviceName, ...(macAddressHash ? { macAddressHash } : {}) },
        });
        const { sessionToken, session } = await createSession(tx, user.id, device.id);
        await audit({ action: "DEVICE_LOGIN", actorType: "CUSTOMER", userId: user.id, deviceId: device.id, ip, metadata: { deviceName: device.deviceName } }, tx);
        const activeCount = await tx.device.count({ where: { userId: user.id, status: "ACTIVE" } });
        return { kind: "ok", payload: sessionPayload(sessionToken, session, device, user, activeCount), newDevice: false };
      }

      await releaseStaleDevices(tx, { userId: user.id });
      const active = await tx.device.findMany({ where: { userId: user.id, status: "ACTIVE" }, orderBy: { lastSeenAt: "desc" } });
      const slot = freeSlot(active, user.maxDevices);
      if (slot === null) return { kind: "limit", active, maxDevices: user.maxDevices };

      await consumeAuthToken(tx, claims.otpId);
      const now = new Date();
      const deviceData = {
        deviceName: input.deviceName,
        platform: input.platform,
        status: "ACTIVE" as const,
        slot,
        activatedAt: now,
        lastSeenAt: now,
        loggedOutAt: null,
        revokedAt: null,
        revokeReason: null,
        ...(macAddressHash ? { macAddressHash } : {}),
      };
      const device = existing
        ? await tx.device.update({ where: { id: existing.id }, data: deviceData })
        : await tx.device.create({
            data: { ...deviceData, userId: user.id, deviceIdHash, publicKey: key.pem, keyAlgorithm: key.algorithm },
          });
      const { sessionToken, session } = await createSession(tx, user.id, device.id);
      await audit(
        {
          action: "DEVICE_REGISTERED",
          actorType: "CUSTOMER",
          userId: user.id,
          deviceId: device.id,
          ip,
          metadata: { deviceName: device.deviceName, platform: device.platform, slot, reactivated: Boolean(existing) },
        },
        tx,
      );
      return { kind: "ok", payload: sessionPayload(sessionToken, session, device, user, active.length + 1), newDevice: true };
    }, TX_OPTIONS);
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new AppError(409, ErrorCode.DEVICE_LIMIT_REACHED, "This license is already active on the maximum number of devices.");
    }
    throw err;
  }

  if (outcome.kind === "limit") {
    await audit({
      action: "DEVICE_LIMIT_REJECTED",
      actorType: "CUSTOMER",
      userId: claims.userId,
      ip,
      metadata: { deviceName: input.deviceName, platform: input.platform },
    });
    throw new AppError(
      409,
      ErrorCode.DEVICE_LIMIT_REACHED,
      deviceLimitMessage(outcome.maxDevices),
      { maxDevices: outcome.maxDevices, activeDevices: outcome.active.map(publicDeviceSummary) },
    );
  }
  return outcome.payload;
}

/**
 * "This PC was reset" sign-in. The account must already have this installation's
 * device id or this PC's MAC address. A matching PC is signed in again. Any other
 * PC is refused, and no extra device slot is created.
 */
export async function resetPc(input: z.infer<typeof resetPcSchema>, ip: string | null) {
  const claims = await verifyAuthToken(input.authToken);
  const key = parsePublicKey(input.publicKey);
  const deviceIdHash = hashDeviceId(input.deviceId);
  const macAddressHash = macHashOf(input.macAddress);

  return prisma.$transaction(async (tx) => {
    const user = await lockUser(tx, claims.userId);
    assertEligible(user);
    await consumeAndVerifyChallenge("ACTIVATE", input.challengeId, input.signature, input.deviceId, key.pem);

    const byId = await tx.device.findUnique({ where: { userId_deviceIdHash: { userId: user.id, deviceIdHash } } });
    const byMac =
      !byId && macAddressHash
        ? await tx.device.findFirst({
            where: { userId: user.id, macAddressHash, status: { in: ["ACTIVE", "LOGGED_OUT"] } },
            orderBy: { lastSeenAt: "desc" },
          })
        : null;
    const matched = byId ?? byMac;
    if (!matched || matched.status === "REVOKED") throw unrecognizedPc();

    await releaseStaleDevices(tx, { userId: user.id });
    const current = await tx.device.findUnique({ where: { id: matched.id } });
    if (!current || current.status === "REVOKED") throw unrecognizedPc();

    let slot = current.slot;
    if (current.status !== "ACTIVE") {
      const active = await tx.device.findMany({ where: { userId: user.id, status: "ACTIVE" } });
      slot = freeSlot(active, user.maxDevices);
      if (slot === null) {
        throw new AppError(409, ErrorCode.DEVICE_LIMIT_REACHED, deviceLimitMessage(user.maxDevices));
      }
    }

    await consumeAuthToken(tx, claims.otpId);
    const now = new Date();
    const device = await tx.device.update({
      where: { id: current.id },
      data: {
        deviceIdHash,
        publicKey: key.pem,
        keyAlgorithm: key.algorithm,
        ...(macAddressHash ? { macAddressHash } : {}),
        deviceName: input.deviceName,
        platform: input.platform,
        status: "ACTIVE",
        slot,
        lastSeenAt: now,
        loggedOutAt: null,
        revokedAt: null,
        revokeReason: null,
      },
    });
    const { sessionToken, session } = await createSession(tx, user.id, device.id);
    await audit(
      {
        action: "DEVICE_LOGIN",
        actorType: "CUSTOMER",
        userId: user.id,
        deviceId: device.id,
        ip,
        metadata: { deviceName: device.deviceName, via: "reset-pc", matchedBy: byId ? "device-id" : "mac" },
      },
      tx,
    );
    const activeCount = await tx.device.count({ where: { userId: user.id, status: "ACTIVE" } });
    return sessionPayload(sessionToken, session, device, user, activeCount);
  }, TX_OPTIONS);
}

// ---------------------------------------------------------------------------
// Session-bound operations (heartbeat / status / logout)
// ---------------------------------------------------------------------------

async function authenticateSession(tx: Tx, input: z.infer<typeof sessionActionSchema>, action: ChallengeAction) {
  const session = await tx.deviceSession.findUnique({
    where: { sessionTokenHash: hashSessionToken(input.sessionToken) },
    include: { device: true, user: true },
  });
  if (!session || session.revokedAt || session.device.deviceIdHash !== hashDeviceId(input.deviceId)) {
    throw new AppError(401, ErrorCode.SESSION_INVALID, "Session is invalid. Sign in again with your email.");
  }
  await consumeAndVerifyChallenge(action, input.challengeId, input.signature, input.deviceId, session.device.publicKey);
  if (session.device.status !== "ACTIVE") {
    throw new AppError(401, ErrorCode.DEVICE_REVOKED, "This device is no longer active on the license.");
  }
  return session;
}

async function expireSession(session: DeviceSession & { device: Device }) {
  await prisma.$transaction(async (tx) => {
    await tx.deviceSession.update({ where: { id: session.id }, data: { revokedAt: new Date(), revokeReason: "EXPIRED" } });
    await releaseStaleDevices(tx, { id: session.deviceId });
  });
}

async function touchSession(action: "HEARTBEAT" | "STATUS", input: z.infer<typeof sessionActionSchema>) {
  type Outcome = { kind: "expired"; session: DeviceSession & { device: Device } } | { kind: "ok"; session: DeviceSession; device: Device; user: User; activeCount: number };
  const outcome = await prisma.$transaction(async (tx): Promise<Outcome> => {
    const session = await authenticateSession(tx, input, action);
    const now = new Date();
    if (session.expiresAt <= now) return { kind: "expired", session };
    const updated = await tx.deviceSession.update({
      where: { id: session.id },
      data: { lastHeartbeatAt: now, expiresAt: new Date(now.getTime() + config.devices.staleAfterMs) },
    });
    const device = await tx.device.update({ where: { id: session.deviceId }, data: { lastSeenAt: now } });
    const activeCount = await tx.device.count({ where: { userId: session.userId, status: "ACTIVE" } });
    return { kind: "ok", session: updated, device, user: session.user, activeCount };
  }, TX_OPTIONS);

  if (outcome.kind === "expired") {
    await expireSession(outcome.session);
    throw new AppError(401, ErrorCode.SESSION_EXPIRED, "Session expired after a long period without contact. Sign in again.");
  }
  return outcome;
}

export async function heartbeat(input: z.infer<typeof sessionActionSchema>) {
  const { session, user, device, activeCount } = await touchSession("HEARTBEAT", input);
  if (!isLicenseEligible(user)) {
    throw new AppError(403, ErrorCode.LICENSE_INACTIVE, "This license is not active. Please contact support.", {
      reason: ineligibilityReason(user),
    });
  }
  return {
    sessionExpiresAt: session.expiresAt,
    nextHeartbeatInSeconds: config.devices.heartbeatIntervalSeconds,
    license: { status: user.licenseStatus, eligible: true },
    device: { id: device.id, status: device.status, lastSeenAt: device.lastSeenAt },
    devices: { active: activeCount, max: user.maxDevices },
  };
}

export async function licenseStatus(input: z.infer<typeof sessionActionSchema>) {
  const { session, user, device, activeCount } = await touchSession("STATUS", input);
  return {
    licensed: isLicenseEligible(user),
    reason: ineligibilityReason(user),
    license: { status: user.licenseStatus, paymentDone: user.paymentDone },
    user: { name: user.name, email: user.email },
    device: { id: device.id, deviceName: device.deviceName, platform: device.platform, status: device.status, lastSeenAt: device.lastSeenAt },
    devices: { active: activeCount, max: user.maxDevices },
    sessionExpiresAt: session.expiresAt,
    heartbeatIntervalSeconds: config.devices.heartbeatIntervalSeconds,
  };
}

export async function logoutDevice(input: z.infer<typeof sessionActionSchema>, ip: string | null) {
  return prisma.$transaction(async (tx) => {
    const session = await authenticateSession(tx, input, "LOGOUT");
    await lockUser(tx, session.userId);
    const now = new Date();
    await tx.deviceSession.updateMany({
      where: { deviceId: session.deviceId, revokedAt: null },
      data: { revokedAt: now, revokeReason: "LOGOUT" },
    });
    await tx.device.update({
      where: { id: session.deviceId },
      data: { status: "LOGGED_OUT", slot: null, loggedOutAt: now, lastSeenAt: now },
    });
    await audit({ action: "DEVICE_LOGOUT", actorType: "CUSTOMER", userId: session.userId, deviceId: session.deviceId, ip, metadata: { deviceName: session.device.deviceName } }, tx);
    const activeCount = await tx.device.count({ where: { userId: session.userId, status: "ACTIVE" } });
    return { loggedOut: true, devices: { active: activeCount, max: session.user.maxDevices } };
  }, TX_OPTIONS);
}

// ---------------------------------------------------------------------------
// Admin revocation
// ---------------------------------------------------------------------------

export async function adminRevokeDevice(deviceId: string, adminId: string, ip: string | null, reason?: string) {
  return prisma.$transaction(async (tx) => {
    const found = await tx.device.findUnique({ where: { id: deviceId } });
    if (!found) throw notFound("Device not found");
    await lockUser(tx, found.userId);
    const device = await tx.device.findUniqueOrThrow({ where: { id: deviceId } });
    if (device.status === "REVOKED") {
      throw new AppError(409, ErrorCode.CONFLICT, "Device is already revoked");
    }
    const now = new Date();
    await tx.deviceSession.updateMany({ where: { deviceId, revokedAt: null }, data: { revokedAt: now, revokeReason: "ADMIN_REVOKED" } });
    const updated = await tx.device.update({
      where: { id: deviceId },
      data: { status: "REVOKED", slot: null, revokedAt: now, revokeReason: "ADMIN" },
    });
    await audit(
      {
        action: "DEVICE_REVOKED",
        actorType: "ADMIN",
        adminId,
        userId: device.userId,
        deviceId,
        ip,
        metadata: { deviceName: device.deviceName, previousStatus: device.status, ...(reason ? { reason } : {}) },
      },
      tx,
    );
    const owner = await tx.user.findUniqueOrThrow({ where: { id: device.userId }, select: { maxDevices: true } });
    const activeDevices = await tx.device.count({ where: { userId: device.userId, status: "ACTIVE" } });
    return { device: serializeDevice(updated), activeDevices, maxDevices: owner.maxDevices };
  });
}

// ---------------------------------------------------------------------------
// Recovery (PC reset / OS reinstall / lost private key)
// ---------------------------------------------------------------------------

async function recentReplacements(userId: string) {
  return prisma.device.count({
    where: { userId, revokeReason: "REPLACED", revokedAt: { gte: new Date(Date.now() - config.recovery.windowMs) } },
  });
}

export async function recoverDevice(input: z.infer<typeof recoverSchema>, ip: string | null) {
  const claims = await verifyAuthToken(input.authToken);
  const user = await prisma.user.findUnique({ where: { id: claims.userId } });
  if (!user) throw new AppError(401, ErrorCode.AUTH_TOKEN_INVALID, "Account no longer exists");
  assertEligible(user);

  await releaseStaleDevices(prisma, { userId: user.id });
  const active = await prisma.device.findMany({ where: { userId: user.id, status: "ACTIVE" }, orderBy: { lastSeenAt: "asc" } });
  const used = await recentReplacements(user.id);
  const remaining = Math.max(0, config.recovery.maxReplacements - used);

  await audit({
    action: "ACCOUNT_RECOVERY_STARTED",
    actorType: "CUSTOMER",
    userId: user.id,
    ip,
    metadata: { stage: "devices_listed", activeDevices: active.length, replacementsRemaining: remaining },
  });

  return {
    devices: active.map(publicDeviceSummary),
    activeDevices: active.length,
    maxDevices: user.maxDevices,
    canActivateWithoutReplacement: active.length < user.maxDevices,
    replacementsRemaining: remaining,
    requiresSupport: remaining === 0,
  };
}

export async function replaceDevice(input: z.infer<typeof replaceSchema>, ip: string | null) {
  const claims = await verifyAuthToken(input.authToken);
  const key = parsePublicKey(input.publicKey);
  const deviceIdHash = hashDeviceId(input.deviceId);

  if ((await recentReplacements(claims.userId)) >= config.recovery.maxReplacements) {
    await audit({
      action: "ACCOUNT_RECOVERY_BLOCKED",
      actorType: "CUSTOMER",
      userId: claims.userId,
      ip,
      metadata: { reason: "replacement_limit", windowDays: config.recovery.windowMs / 86_400_000 },
    });
    throw new AppError(
      429,
      ErrorCode.RECOVERY_LIMIT_REACHED,
      "Too many device replacements recently. Please contact support to replace this device.",
    );
  }

  let result: { payload: ReturnType<typeof sessionPayload>; oldDevice: Device; newDevice: Device; user: User };
  try {
    result = await prisma.$transaction(async (tx) => {
      const user = await lockUser(tx, claims.userId);
      assertEligible(user);
      await consumeAndVerifyChallenge("REPLACE", input.challengeId, input.signature, input.deviceId, key.pem);

      const target = await tx.device.findUnique({ where: { id: input.replaceDeviceId } });
      if (!target || target.userId !== user.id) throw new AppError(404, ErrorCode.DEVICE_NOT_FOUND, "Device to replace was not found");
      if (target.status !== "ACTIVE") {
        throw new AppError(409, ErrorCode.REPLACEMENT_NOT_ALLOWED, "Only an active device can be replaced");
      }

      const existing = await tx.device.findUnique({ where: { userId_deviceIdHash: { userId: user.id, deviceIdHash } } });
      if (existing?.id === target.id) {
        throw new AppError(409, ErrorCode.REPLACEMENT_NOT_ALLOWED, "A device cannot replace itself");
      }
      if (existing?.status === "ACTIVE") {
        throw new AppError(409, ErrorCode.REPLACEMENT_NOT_ALLOWED, "This device is already active; no replacement is needed");
      }
      if (existing && existing.publicKey !== key.pem) {
        throw new AppError(409, ErrorCode.DEVICE_KEY_MISMATCH, "This device ID is registered with a different key");
      }

      await consumeAuthToken(tx, claims.otpId);
      const now = new Date();
      const slot = target.slot!;

      // Free the old device's slot first; the other registered PC is untouched.
      await tx.deviceSession.updateMany({
        where: { deviceId: target.id, revokedAt: null },
        data: { revokedAt: now, revokeReason: "REPLACED" },
      });
      const oldDevice = await tx.device.update({
        where: { id: target.id },
        data: { status: "REVOKED", slot: null, revokedAt: now, revokeReason: "REPLACED" },
      });

      const deviceData = {
        deviceName: input.deviceName,
        platform: input.platform,
        status: "ACTIVE" as const,
        slot,
        activatedAt: now,
        lastSeenAt: now,
        loggedOutAt: null,
        revokedAt: null,
        revokeReason: null,
      };
      const newDevice = existing
        ? await tx.device.update({ where: { id: existing.id }, data: deviceData })
        : await tx.device.create({
            data: { ...deviceData, userId: user.id, deviceIdHash, publicKey: key.pem, keyAlgorithm: key.algorithm },
          });
      await tx.device.update({ where: { id: oldDevice.id }, data: { replacedById: newDevice.id } });

      const { sessionToken, session } = await createSession(tx, user.id, newDevice.id);
      await audit(
        {
          action: "DEVICE_REPLACED",
          actorType: "CUSTOMER",
          userId: user.id,
          deviceId: newDevice.id,
          ip,
          metadata: {
            recovery: true,
            oldDeviceId: oldDevice.id,
            oldDeviceName: oldDevice.deviceName,
            oldPlatform: oldDevice.platform,
            oldLastSeenAt: oldDevice.lastSeenAt.toISOString(),
            newDeviceName: newDevice.deviceName,
            newPlatform: newDevice.platform,
            slot,
          },
        },
        tx,
      );
      const activeCount = await tx.device.count({ where: { userId: user.id, status: "ACTIVE" } });
      return { payload: sessionPayload(sessionToken, session, newDevice, user, activeCount), oldDevice, newDevice, user };
    }, TX_OPTIONS);
  } catch (err) {
    if (isUniqueViolation(err)) throw new AppError(409, ErrorCode.DEVICE_LIMIT_REACHED, "Maximum of two active devices reached.");
    throw err;
  }

  try {
    await getMailer().send(
      result.user.email,
      deviceReplacedEmail({
        name: result.user.name,
        oldDeviceName: result.oldDevice.deviceName,
        oldPlatform: result.oldDevice.platform,
        newDeviceName: result.newDevice.deviceName,
        newPlatform: result.newDevice.platform,
        when: new Date(),
      }),
    );
  } catch (err) {
    console.error(`[mail] Failed to send device replacement notice for user ${result.user.id}:`, err instanceof Error ? err.message : err);
  }

  return { ...result.payload, replacedDevice: publicDeviceSummary(result.oldDevice) };
}

// ---------------------------------------------------------------------------
// Maintenance
// ---------------------------------------------------------------------------

export async function runMaintenance() {
  const released = await releaseStaleDevices(prisma);
  const now = Date.now();
  await prisma.deviceChallenge.deleteMany({ where: { expiresAt: { lt: new Date(now - 3600_000) } } });
  await prisma.otp.deleteMany({ where: { createdAt: { lt: new Date(now - 30 * 86_400_000) } } });
  await prisma.adminSession.deleteMany({ where: { expiresAt: { lt: new Date(now - 86_400_000) } } });
  return { releasedStaleDevices: released };
}
