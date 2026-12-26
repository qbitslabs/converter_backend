import crypto from "node:crypto";
import argon2 from "argon2";
import request from "supertest";
import { expect } from "vitest";
import type { Prisma } from "@prisma/client";
import { createApp } from "../src/app.js";
import { prisma } from "../src/db.js";
import { MemoryMailer, setMailer } from "../src/lib/mailer.js";
import { decoyTracker } from "../src/services/otp.js";
import type { RateLimitSettings } from "../src/lib/rateLimit.js";

const relaxed = { windowMs: 60_000, limit: 10_000 };
export const relaxedLimits: RateLimitSettings = {
  adminLogin: relaxed,
  adminApi: relaxed,
  otpRequest: relaxed,
  otpVerify: relaxed,
  licenseApi: relaxed,
  recovery: relaxed,
  publicRegister: relaxed,
  publicCheckout: relaxed,
};

export const mailer = new MemoryMailer();
setMailer(mailer);

export function makeApp(limits: Partial<RateLimitSettings> = relaxedLimits) {
  return createApp({ rateLimits: { ...relaxedLimits, ...limits } });
}

export async function resetDb() {
  await prisma.$executeRawUnsafe(
    `TRUNCATE "Invoice", "Payment", "CheckoutOrder", "AuditLog", "DeviceSession", "Device", "DeviceChallenge", "Otp", "SignupCode", "User", "AdminSession", "Admin" RESTART IDENTITY CASCADE`,
  );
  decoyTracker.reset();
  mailer.clear();
}

export const ADMIN_EMAIL = "admin@qbits.test";
export const ADMIN_PASSWORD = "Sup3r-Secret-Admin-Pass";

export async function createAdmin() {
  return prisma.admin.create({
    data: { email: ADMIN_EMAIL, passwordHash: await argon2.hash(ADMIN_PASSWORD, { type: argon2.argon2id }) },
  });
}

/** Logged-in supertest agent (keeps the HttpOnly session cookie) that sends the CSRF header. */
export async function adminAgent(app: ReturnType<typeof makeApp>) {
  const agent = request.agent(app);
  const res = await agent.post("/api/admin/login").set("X-Requested-With", "XMLHttpRequest").send({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD });
  expect(res.status).toBe(200);
  return agent;
}

let seq = 0;
export async function createCustomer(overrides: Partial<Prisma.UserCreateInput> = {}) {
  seq++;
  const paymentDone = overrides.paymentDone ?? true;
  return prisma.user.create({
    data: {
      name: `Customer ${seq}`,
      phone: `+91 98765 4${String(seq).padStart(4, "0")}`,
      email: `customer${seq}@example.com`,
      userType: "STUDENT",
      educationLevel: "UG",
      paymentDone: true,
      paymentValue: "499.00",
      licenseStatus: "ACTIVE",
      maxDevices: 2,
      moduleCore: Boolean(paymentDone),
      moduleImage: Boolean(paymentDone),
      modulePdf: Boolean(paymentDone),
      moduleDocument: Boolean(paymentDone),
      ...overrides,
    },
  });
}

export function lastOtpFor(email: string): string {
  const mail = [...mailer.outbox].reverse().find((m) => m.to === email && /\b\d{6}\b/.test(m.text));
  if (!mail) throw new Error(`No OTP email captured for ${email}`);
  return mail.text.match(/Your code: (\d{6})/)![1]!;
}

/** Moves all OTP rows of a user back in time, to step past the resend cooldown / hourly cap without sleeping. */
export async function ageOtps(userId: string, ms: number) {
  await prisma.$executeRaw`UPDATE "Otp" SET "createdAt" = "createdAt" - (${ms} * interval '1 millisecond') WHERE "userId" = ${userId}::uuid`;
}

/** Asks the admin API to email a registration code and returns the body plus that code. */
export async function withSignupOtp<T extends { email: string }>(
  agent: { post: (url: string) => { set: (name: string, value: string) => { send: (body: unknown) => Promise<{ status: number; body: unknown }> } } },
  body: T,
): Promise<T & { otp: string }> {
  const sent = await agent.post("/api/admin/users/email-code").set("X-Requested-With", "XMLHttpRequest").send({ email: body.email });
  expect(sent.status, JSON.stringify(sent.body)).toBe(200);
  return { ...body, otp: lastOtpFor(body.email.trim().toLowerCase()) };
}

/** Full email OTP flow; returns the short-lived auth token. */
export async function login(app: ReturnType<typeof makeApp>, user: { id: string; email: string }, purpose: "LOGIN" | "RECOVERY" = "LOGIN") {
  await ageOtps(user.id, 2 * 3600_000);
  const r1 = await request(app).post("/api/license/request-otp").send({ email: user.email, purpose });
  expect(r1.status).toBe(200);
  const r2 = await request(app).post("/api/license/verify-otp").send({ email: user.email, otp: lastOtpFor(user.email) });
  expect(r2.status, JSON.stringify(r2.body)).toBe(200);
  return r2.body.data.authToken as string;
}

type Action = "ACTIVATE" | "REPLACE" | "HEARTBEAT" | "STATUS" | "LOGOUT";

/**
 * Simulates one Qbits Convert installation: a random device ID plus a key pair
 * whose private half never leaves this object (stand-in for OS secure storage).
 */
export class FakeDevice {
  deviceId = crypto.randomBytes(24).toString("base64url");
  privateKey!: crypto.KeyObject;
  publicKeyPem!: string;
  sessionToken: string | null = null;

  macAddress: string | null = null;

  constructor(
    public deviceName: string,
    public platform: "WINDOWS" | "MACOS" | "LINUX" = "WINDOWS",
    public algorithm: "ed25519" | "ecdsa-p256" = "ed25519",
  ) {
    this.regenerateKey();
  }

  regenerateKey() {
    const pair =
      this.algorithm === "ed25519"
        ? crypto.generateKeyPairSync("ed25519")
        : crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    this.privateKey = pair.privateKey;
    this.publicKeyPem = pair.publicKey.export({ type: "spki", format: "pem" }).toString();
  }

  sign(action: Action, challengeId: string, nonce: string) {
    const msg = Buffer.from(["qbits-convert-v1", action, challengeId, nonce, this.deviceId].join("\n"));
    const sig =
      this.algorithm === "ed25519"
        ? crypto.sign(null, msg, this.privateKey)
        : crypto.sign("sha256", msg, { key: this.privateKey, dsaEncoding: "ieee-p1363" });
    return sig.toString("base64");
  }

  async signed(app: ReturnType<typeof makeApp>, action: Action) {
    const c = await request(app).post("/api/license/challenge").send({ action });
    expect(c.status).toBe(201);
    return { challengeId: c.body.data.challengeId as string, signature: this.sign(action, c.body.data.challengeId, c.body.data.nonce) };
  }

  identity() {
    return {
      deviceId: this.deviceId,
      publicKey: this.publicKeyPem,
      deviceName: this.deviceName,
      platform: this.platform,
      ...(this.macAddress ? { macAddress: this.macAddress } : {}),
    };
  }

  async resetPc(app: ReturnType<typeof makeApp>, authToken: string) {
    const res = await request(app)
      .post("/api/license/reset-pc")
      .send({ authToken, ...this.identity(), ...(await this.signed(app, "ACTIVATE")) });
    if (res.status === 200) this.sessionToken = res.body.data.sessionToken;
    return res;
  }

  async activate(app: ReturnType<typeof makeApp>, authToken: string) {
    const res = await request(app)
      .post("/api/license/activate-device")
      .send({ authToken, ...this.identity(), ...(await this.signed(app, "ACTIVATE")) });
    if (res.status === 200) this.sessionToken = res.body.data.sessionToken;
    return res;
  }

  async replace(app: ReturnType<typeof makeApp>, authToken: string, replaceDeviceId: string) {
    const res = await request(app)
      .post("/api/license/replace-device")
      .send({ authToken, replaceDeviceId, ...this.identity(), ...(await this.signed(app, "REPLACE")) });
    if (res.status === 200) this.sessionToken = res.body.data.sessionToken;
    return res;
  }

  async session(app: ReturnType<typeof makeApp>, endpoint: "heartbeat" | "status" | "logout") {
    const action = endpoint === "heartbeat" ? "HEARTBEAT" : endpoint === "status" ? "STATUS" : "LOGOUT";
    return request(app)
      .post(`/api/license/${endpoint}`)
      .send({ sessionToken: this.sessionToken, deviceId: this.deviceId, ...(await this.signed(app, action)) });
  }
}

export async function activeDeviceCount(userId: string) {
  return prisma.device.count({ where: { userId, status: "ACTIVE" } });
}

export async function auditActions(userId: string) {
  const logs = await prisma.auditLog.findMany({ where: { userId }, orderBy: { createdAt: "asc" } });
  return logs.map((l) => l.action);
}
