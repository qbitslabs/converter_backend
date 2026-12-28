import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../src/db.js";
import { ageOtps, auditActions, createCustomer, lastOtpFor, mailer, makeApp, resetDb } from "./helpers.js";

const app = makeApp();
const requestOtp = (email: string, purpose?: string) => request(app).post("/api/license/request-otp").send({ email, ...(purpose ? { purpose } : {}) });
const verifyOtp = (email: string, otp: string) => request(app).post("/api/license/verify-otp").send({ email, otp });
const wrong = (otp: string) => String((Number(otp) + 1) % 1_000_000).padStart(6, "0");

beforeEach(resetDb);

describe("OTP request", () => {
  it("sends a branded 6-digit OTP by email and never returns it in the API response", async () => {
    const user = await createCustomer();
    const res = await requestOtp(user.email);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ expiresInSeconds: 300, resendAfterSeconds: 60 });

    expect(mailer.outbox).toHaveLength(1);
    const mail = mailer.outbox[0]!;
    expect(mail.to).toBe(user.email);
    expect(mail.html).toContain("Qbits Convert");
    const otp = lastOtpFor(user.email);
    expect(otp).toMatch(/^\d{6}$/);
    expect(JSON.stringify(res.body)).not.toContain(otp);

    const row = await prisma.otp.findFirstOrThrow({ where: { userId: user.id } });
    expect(row.otpHash).not.toContain(otp);
    expect(row.otpHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBeGreaterThanOrEqual(299_000);
    expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBeLessThanOrEqual(301_000);

    const logs = await prisma.auditLog.findMany({ where: { userId: user.id } });
    expect(JSON.stringify(logs)).not.toContain(otp);
  });

  it("tells an unregistered email to get a license and sends no code", async () => {
    const user = await createCustomer();
    const known = await requestOtp(user.email);
    const unknown = await requestOtp("nobody@example.com");
    expect(known.status).toBe(200);
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.code).toBe("LICENSE_NOT_REGISTERED");
    expect(mailer.outbox.map((m) => m.to)).toEqual([user.email]);

    const unknownAgain = await requestOtp("nobody@example.com");
    expect(unknownAgain.status).toBe(404);
    expect(unknownAgain.body.error.code).toBe("LICENSE_NOT_REGISTERED");
  });

  it("enforces the 60-second resend cooldown", async () => {
    const user = await createCustomer();
    expect((await requestOtp(user.email)).status).toBe(200);
    const blocked = await requestOtp(user.email);
    expect(blocked.status).toBe(429);
    expect(blocked.body.error.code).toBe("OTP_COOLDOWN");
    expect(blocked.body.error.details.retryAfterSeconds).toBeGreaterThan(50);
    expect(mailer.outbox).toHaveLength(1);

    await ageOtps(user.id, 61_000);
    expect((await requestOtp(user.email)).status).toBe(200);
    expect(mailer.outbox).toHaveLength(2);
  });

  it("caps OTP emails per hour per address", async () => {
    const user = await createCustomer();
    for (let i = 0; i < 5; i++) {
      expect((await requestOtp(user.email)).status).toBe(200);
      await ageOtps(user.id, 61_000);
    }
    const res = await requestOtp(user.email);
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe("RATE_LIMITED");
  });

  it("rate-limits OTP requests per IP", async () => {
    const strict = makeApp({ otpRequest: { windowMs: 60_000, limit: 3 } });
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) statuses.push((await request(strict).post("/api/license/request-otp").send({ email: `ip${i}@example.com` })).status);
    expect(statuses).toEqual([404, 404, 404, 429, 429]);
  });

  it("validates input", async () => {
    expect((await requestOtp("not-an-email")).status).toBe(400);
    expect((await verifyOtp("a@b.co", "12ab56")).status).toBe(400);
  });

  it("sends the code to a backup email and signs the same license in", async () => {
    const user = await createCustomer({ backupEmail: "asha.backup@example.com" });
    const res = await requestOtp("Asha.Backup@Example.com");
    expect(res.status).toBe(200);
    expect(mailer.outbox).toHaveLength(1);
    expect(mailer.outbox[0]!.to).toBe("asha.backup@example.com");
    const otp = lastOtpFor("asha.backup@example.com");
    const verified = await verifyOtp("asha.backup@example.com", otp);
    expect(verified.status).toBe(200);
    expect(verified.body.data.user).toMatchObject({ email: user.email });
    expect(verified.body.data.license).toMatchObject({ status: "ACTIVE", eligible: true });
    expect(verified.body.data.modules).toMatchObject({ core: true, image: true, pdf: true, document: true });
  });
});

describe("OTP verification", () => {
  it("accepts the correct OTP and issues a short-lived auth token", async () => {
    const user = await createCustomer();
    await requestOtp(user.email);
    const res = await verifyOtp(user.email, lastOtpFor(user.email));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({
      expiresInSeconds: 600,
      user: { email: user.email },
      license: { status: "ACTIVE", eligible: true },
      devices: { active: 0, max: 2 },
    });
    expect(res.body.data.authToken).toEqual(expect.any(String));
    expect((await prisma.otp.findFirstOrThrow({ where: { userId: user.id } })).verifiedAt).not.toBeNull();
    expect(await auditActions(user.id)).toEqual(["OTP_REQUESTED", "OTP_VERIFIED"]);
  });

  it("rejects an incorrect OTP and reports remaining attempts", async () => {
    const user = await createCustomer();
    await requestOtp(user.email);
    const res = await verifyOtp(user.email, wrong(lastOtpFor(user.email)));
    expect(res.status).toBe(401);
    expect(res.body.error).toMatchObject({ code: "OTP_INVALID", details: { attemptsRemaining: 4 } });
  });

  it("rejects an expired OTP", async () => {
    const user = await createCustomer();
    await requestOtp(user.email);
    await prisma.otp.updateMany({ where: { userId: user.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    const res = await verifyOtp(user.email, lastOtpFor(user.email));
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe("OTP_EXPIRED");
  });

  it("locks the OTP after five incorrect attempts, even if the correct code follows", async () => {
    const user = await createCustomer();
    await requestOtp(user.email);
    const otp = lastOtpFor(user.email);
    const codes: string[] = [];
    for (let i = 0; i < 5; i++) codes.push((await verifyOtp(user.email, wrong(otp))).body.error.code);
    expect(codes).toEqual(["OTP_INVALID", "OTP_INVALID", "OTP_INVALID", "OTP_INVALID", "OTP_ATTEMPTS_EXCEEDED"]);

    const correct = await verifyOtp(user.email, otp);
    expect(correct.status).toBe(429);
    expect(correct.body.error.code).toBe("OTP_ATTEMPTS_EXCEEDED");
    const row = await prisma.otp.findFirstOrThrow({ where: { userId: user.id } });
    expect(row.attempts).toBe(5);
    expect(row.invalidatedAt).not.toBeNull();
    expect(await auditActions(user.id)).toContain("OTP_LOCKED");
  });

  it("does not let parallel guesses exceed the attempt limit", async () => {
    const user = await createCustomer();
    await requestOtp(user.email);
    const otp = lastOtpFor(user.email);
    await Promise.all(Array.from({ length: 12 }, () => verifyOtp(user.email, wrong(otp))));
    const row = await prisma.otp.findFirstOrThrow({ where: { userId: user.id } });
    expect(row.attempts).toBeLessThanOrEqual(5);
    expect((await verifyOtp(user.email, otp)).status).toBe(429);
  });

  it("prevents OTP reuse", async () => {
    const user = await createCustomer();
    await requestOtp(user.email);
    const otp = lastOtpFor(user.email);
    expect((await verifyOtp(user.email, otp)).status).toBe(200);
    const reuse = await verifyOtp(user.email, otp);
    expect(reuse.status).toBe(401);
    expect(reuse.body.error.code).toBe("OTP_INVALID");
  });

  it("invalidates the previous OTP when a new one is issued", async () => {
    const user = await createCustomer();
    await requestOtp(user.email);
    const first = lastOtpFor(user.email);
    await ageOtps(user.id, 61_000);
    await requestOtp(user.email);
    const second = lastOtpFor(user.email);
    if (first !== second) expect((await verifyOtp(user.email, first)).status).toBe(401);
    expect((await verifyOtp(user.email, second)).status).toBe(200);
  });

  it("refuses a session when the license is suspended or unpaid", async () => {
    const suspended = await createCustomer({ licenseStatus: "SUSPENDED" });
    await requestOtp(suspended.email);
    const res = await verifyOtp(suspended.email, lastOtpFor(suspended.email));
    expect(res.status).toBe(403);
    expect(res.body.error).toMatchObject({ code: "LICENSE_INACTIVE", details: { reason: "LICENSE_SUSPENDED" } });
    expect(res.body.data).toBeUndefined();

    const unpaid = await createCustomer({ paymentDone: false, paymentValue: "0" });
    await requestOtp(unpaid.email);
    const res2 = await verifyOtp(unpaid.email, lastOtpFor(unpaid.email));
    expect(res2.body.error).toMatchObject({ code: "LICENSE_INACTIVE", details: { reason: "PAYMENT_REQUIRED" } });

    const authorised = await createCustomer({ paymentDone: false, paymentValue: "0", allowUnpaidActivation: true });
    await requestOtp(authorised.email);
    expect((await verifyOtp(authorised.email, lastOtpFor(authorised.email))).status).toBe(200);
  });
});
