import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../src/db.js";
import { auditActions, createAdmin, makeApp, resetDb } from "./helpers.js";

const app = makeApp();

const student = {
  name: "Priya Nair",
  phone: "+91 98765 11111",
  email: "Priya.Nair@Example.com",
  userType: "STUDENT",
  educationLevel: "UG",
};

beforeEach(async () => {
  await resetDb();
  await createAdmin();
});

describe("POST /api/public/register", () => {
  it("creates an unpaid, suspended customer and audits it as a customer action", async () => {
    const res = await request(app).post("/api/public/register").send(student);
    expect(res.status).toBe(201);
    expect(res.body.data).toEqual({ name: "Priya Nair", email: "priya.nair@example.com", userType: "STUDENT", status: "PENDING_PAYMENT" });

    const user = await prisma.user.findUniqueOrThrow({ where: { email: "priya.nair@example.com" } });
    expect(user).toMatchObject({ paymentDone: false, licenseStatus: "SUSPENDED", allowUnpaidActivation: false, educationLevel: "UG" });
    expect(user.paymentValue.toNumber()).toBe(0);

    const log = await prisma.auditLog.findFirstOrThrow({ where: { userId: user.id } });
    expect(log).toMatchObject({ action: "USER_CREATED", actorType: "CUSTOMER", adminId: null, metadata: { source: "public_form" } });
  });

  it("accepts a plain HTML form post (urlencoded) and ignores blank fields", async () => {
    const res = await request(app)
      .post("/api/public/register")
      .type("form")
      .send({ name: "Karan Mehta", phone: "9876500000", email: "karan@corp.example", userType: "EMPLOYEE", profession: "Designer", educationLevel: "" });
    expect(res.status).toBe(201);
    expect(await prisma.user.findUnique({ where: { email: "karan@corp.example" } })).toMatchObject({ profession: "Designer", educationLevel: null });
  });

  it("rejects payment/license fields so the public cannot activate themselves", async () => {
    for (const extra of [{ paymentDone: true }, { paymentValue: 999 }, { licenseStatus: "ACTIVE" }, { authorizeUnpaid: true }]) {
      const res = await request(app).post("/api/public/register").send({ ...student, ...extra });
      expect(res.status).toBe(400);
    }
    expect(await prisma.user.count()).toBe(0);
  });

  it("validates fields with per-field errors", async () => {
    const res = await request(app).post("/api/public/register").send({ name: "A", phone: "x", email: "nope", userType: "STUDENT" });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
    const fields = JSON.stringify(res.body.error.details);
    for (const f of ["name", "phone", "email", "educationLevel"]) expect(fields).toContain(f);
  });

  it("returns 409 for an already registered email", async () => {
    expect((await request(app).post("/api/public/register").send(student)).status).toBe(201);
    const dup = await request(app).post("/api/public/register").send({ ...student, email: "priya.nair@EXAMPLE.com" });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe("EMAIL_IN_USE");
  });

  it("silently drops honeypot submissions", async () => {
    const res = await request(app).post("/api/public/register").send({ ...student, website: "http://spam.example" });
    expect(res.status).toBe(201);
    expect(await prisma.user.count()).toBe(0);
  });

  it("is rate limited per IP", async () => {
    const limited = makeApp({ publicRegister: { windowMs: 60_000, limit: 2 } });
    await request(limited).post("/api/public/register").send(student);
    await request(limited).post("/api/public/register").send({ ...student, email: "b@example.com" });
    const third = await request(limited).post("/api/public/register").send({ ...student, email: "c@example.com" });
    expect(third.status).toBe(429);
    expect(third.body.error.code).toBe("RATE_LIMITED");
  });

  it("allows cross-origin form posts without credentials", async () => {
    const res = await request(app).options("/api/public/register").set("Origin", "https://qbitsconvert.example").set("Access-Control-Request-Method", "POST");
    expect(res.headers["access-control-allow-origin"]).toBe("https://qbitsconvert.example");
    expect(res.headers["access-control-allow-credentials"]).toBeUndefined();
  });

  it("records only a USER_CREATED event for the new customer", async () => {
    await request(app).post("/api/public/register").send(student);
    const user = await prisma.user.findUniqueOrThrow({ where: { email: "priya.nair@example.com" } });
    expect(await auditActions(user.id)).toEqual(["USER_CREATED"]);
  });
});
