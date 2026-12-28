import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../src/db.js";
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  FakeDevice,
  adminAgent,
  withSignupOtp,
  auditActions,
  createAdmin,
  createCustomer,
  lastOtpFor,
  login,
  mailer,
  makeApp,
  resetDb,
} from "./helpers.js";

const app = makeApp();
const XHR = { "X-Requested-With": "XMLHttpRequest" };

const student = {
  name: "Asha Rao",
  phone: "+91 98765 43210",
  email: "Asha.Rao@Example.com",
  userType: "STUDENT",
  educationLevel: "UG",
  paymentDone: true,
  paymentValue: 799,
};

const employee = {
  name: "Vikram Shah",
  phone: "9876501234",
  email: "vikram@corp.example",
  userType: "EMPLOYEE",
  profession: "Data Analyst",
  paymentDone: false,
  paymentValue: "0",
};

beforeEach(async () => {
  await resetDb();
  await createAdmin();
});

describe("admin authentication", () => {
  it("logs in with valid credentials and sets an HttpOnly SameSite=Strict cookie", async () => {
    const res = await request(app).post("/api/admin/login").set(XHR).send({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD });
    expect(res.status).toBe(200);
    expect(res.body.data.admin.email).toBe(ADMIN_EMAIL);
    expect(JSON.stringify(res.body)).not.toContain("passwordHash");
    const cookie = res.headers["set-cookie"]![0]!;
    expect(cookie).toMatch(/qc_admin_session=/);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Strict/i);
    expect(await prisma.auditLog.count({ where: { action: "ADMIN_LOGIN" } })).toBe(1);
  });

  it("rejects invalid credentials with the same generic error for wrong password and unknown email", async () => {
    const wrong = await request(app).post("/api/admin/login").set(XHR).send({ email: ADMIN_EMAIL, password: "nope-nope-nope" });
    const unknown = await request(app).post("/api/admin/login").set(XHR).send({ email: "ghost@qbits.test", password: "whatever-123" });
    for (const res of [wrong, unknown]) {
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe("INVALID_CREDENTIALS");
      expect(res.headers["set-cookie"]).toBeUndefined();
    }
    expect(wrong.body.error.message).toBe(unknown.body.error.message);
    expect(await prisma.auditLog.count({ where: { action: "ADMIN_LOGIN_FAILED" } })).toBe(2);
  });

  it("validates login input", async () => {
    const res = await request(app).post("/api/admin/login").set(XHR).send({ email: "not-an-email", password: "" });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
  });

  it("requires the CSRF header on state-changing requests", async () => {
    const res = await request(app).post("/api/admin/login").send({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe("CSRF_CHECK_FAILED");
  });

  it("protects admin routes", async () => {
    for (const path of ["/api/admin/me", "/api/admin/users", "/api/admin/stats"]) {
      const res = await request(app).get(path);
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe("UNAUTHORIZED");
    }
    const forged = await request(app).get("/api/admin/me").set("Cookie", "qc_admin_session=forged.jwt.value");
    expect(forged.status).toBe(401);
  });

  it("returns the current admin and revokes the session server-side on logout", async () => {
    const agent = await adminAgent(app);
    const me = await agent.get("/api/admin/me");
    expect(me.status).toBe(200);
    expect(me.body.data.admin.email).toBe(ADMIN_EMAIL);

    const sessionCookie = (await request(app).post("/api/admin/login").set(XHR).send({ email: ADMIN_EMAIL, password: ADMIN_PASSWORD }))
      .headers["set-cookie"]![0]!.split(";")[0]!;
    const out = await request(app).post("/api/admin/logout").set(XHR).set("Cookie", sessionCookie);
    expect(out.status).toBe(200);
    expect(out.headers["set-cookie"]![0]).toMatch(/qc_admin_session=;/);

    // Replaying the old cookie after logout must fail (JWT still unexpired, but the session is revoked).
    const replay = await request(app).get("/api/admin/me").set("Cookie", sessionCookie);
    expect(replay.status).toBe(401);
    expect(await prisma.auditLog.count({ where: { action: "ADMIN_LOGOUT" } })).toBe(1);
  });

  it("has no public admin registration endpoint", async () => {
    const res = await request(app).post("/api/admin/register").set(XHR).send({ email: "x@y.z", password: "password12345" });
    expect(res.status).toBe(401);
  });
});

describe("user management", () => {
  it("creates a student and an employee with normalised email and type-specific fields", async () => {
    const agent = await adminAgent(app);
    const s = await agent.post("/api/admin/users").set(XHR).send(await withSignupOtp(agent, student));
    expect(s.status).toBe(201);
    expect(s.body.data.user).toMatchObject({
      email: "asha.rao@example.com",
      userType: "STUDENT",
      educationLevel: "UG",
      profession: null,
      paymentDone: true,
      paymentValue: "799.00",
      licenseStatus: "ACTIVE",
      activeDevices: 0,
      maxDevices: 1,
    });

    const e = await agent.post("/api/admin/users").set(XHR).send(await withSignupOtp(agent, employee));
    expect(e.status).toBe(201);
    expect(e.body.data.user).toMatchObject({ userType: "EMPLOYEE", profession: "Data Analyst", educationLevel: null, licenseStatus: "SUSPENDED" });
    expect(await prisma.auditLog.count({ where: { action: "USER_CREATED" } })).toBe(2);

    const custom = await agent.post("/api/admin/users").set(XHR).send(await withSignupOtp(agent, { ...employee, email: "desk@corp.example", maxDevices: 5 }));
    expect(custom.status).toBe(201);
    expect(custom.body.data.user.maxDevices).toBe(5);
    const invoice = await prisma.invoice.findFirst({ where: { billToEmail: "asha.rao@example.com" } });
    expect(invoice?.number).toMatch(/^QL-\d{4}-\d{4}$/);
    expect(mailer.outbox.some((m) => m.to === "asha.rao@example.com" && m.subject.includes(invoice!.number))).toBe(true);
    for (const maxDevices of [0, 21, 1.5]) {
      const bad = await agent.post("/api/admin/users").set(XHR).send({ ...employee, email: "other@corp.example", maxDevices });
      expect(bad.status).toBe(400);
    }
  });

  it("enforces student/employee field rules", async () => {
    const agent = await adminAgent(app);
    const cases = [
      { ...student, educationLevel: undefined },
      { ...student, profession: "Engineer" },
      { ...employee, profession: "  " },
      { ...employee, educationLevel: "PG" },
      { ...student, userType: "FREELANCER" },
      { ...student, educationLevel: "PHD" },
    ];
    for (const body of cases) {
      const res = await agent.post("/api/admin/users").set(XHR).send(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error.code).toBe("VALIDATION_ERROR");
    }
    expect(await prisma.user.count()).toBe(0);
  });

  it("rejects negative / malformed payments and duplicate emails", async () => {
    const agent = await adminAgent(app);
    for (const paymentValue of [-1, "-5", "12.345", "abc"]) {
      const res = await agent.post("/api/admin/users").set(XHR).send({ ...student, paymentValue });
      expect(res.status).toBe(400);
    }
    expect((await agent.post("/api/admin/users").set(XHR).send(await withSignupOtp(agent, student))).status).toBe(201);
    const dup = await agent.post("/api/admin/users/email-code").set(XHR).send({ email: "ASHA.RAO@example.com" });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe("EMAIL_IN_USE");
    const missing = await agent.post("/api/admin/users").set(XHR).send({ ...employee, email: "new@corp.example", otp: "000000" });
    expect(missing.status).toBe(401);
    expect(missing.body.error.code).toBe("OTP_INVALID");
    expect(await prisma.user.count()).toBe(1);
  });

  it("refuses to activate an unpaid user unless the admin explicitly authorises it", async () => {
    const agent = await adminAgent(app);
    const unpaid = await withSignupOtp(agent, { ...employee, licenseStatus: "ACTIVE" as const });
    const denied = await agent.post("/api/admin/users").set(XHR).send(unpaid);
    expect(denied.status).toBe(409);
    expect(denied.body.error.code).toBe("PAYMENT_REQUIRED");

    const allowed = await agent.post("/api/admin/users").set(XHR).send({ ...unpaid, authorizeUnpaid: true });
    expect(allowed.status).toBe(201);
    expect(allowed.body.data.user).toMatchObject({ licenseStatus: "ACTIVE", paymentDone: false, allowUnpaidActivation: true, licenseEligible: true });
  });

  it("edits a user, switching type and clearing the irrelevant field", async () => {
    const agent = await adminAgent(app);
    const id = (await agent.post("/api/admin/users").set(XHR).send(await withSignupOtp(agent, student))).body.data.user.id;
    const res = await agent
      .put(`/api/admin/users/${id}`)
      .set(XHR)
      .send({ name: "Asha R.", phone: "+91 90000 00000", email: "asha@new.example", userType: "EMPLOYEE", educationLevel: null, profession: "Designer" });
    expect(res.status).toBe(200);
    expect(res.body.data.user).toMatchObject({ name: "Asha R.", email: "asha@new.example", userType: "EMPLOYEE", educationLevel: null, profession: "Designer" });
    // Payment and license are untouched by profile edits.
    expect(res.body.data.user).toMatchObject({ paymentDone: true, paymentValue: "799.00", licenseStatus: "ACTIVE" });
    const log = await prisma.auditLog.findFirst({ where: { action: "USER_UPDATED", userId: id } });
    expect(log?.metadata).toMatchObject({ changes: { userType: { from: "STUDENT", to: "EMPLOYEE" } } });

    const bad = await agent.put(`/api/admin/users/${id}`).set(XHR).send({ name: "A", phone: "1", email: "x", userType: "EMPLOYEE" });
    expect(bad.status).toBe(400);
    const missing = await agent.put(`/api/admin/users/00000000-0000-4000-8000-000000000000`).set(XHR).send({ ...employee, paymentDone: undefined, paymentValue: undefined });
    expect(missing.status).toBe(404);
  });

  it("updates payments separately from license status and records an audit trail", async () => {
    const agent = await adminAgent(app);
    const id = (await agent.post("/api/admin/users").set(XHR).send(await withSignupOtp(agent, employee))).body.data.user.id;
    const res = await agent.patch(`/api/admin/users/${id}/payment`).set(XHR).send({ paymentDone: true, paymentValue: "1499.50", note: "UPI ref 123" });
    expect(res.status).toBe(200);
    expect(res.body.data.user).toMatchObject({ paymentDone: true, paymentValue: "1499.50", licenseStatus: "SUSPENDED" });
    expect(res.body.data.user.paymentUpdatedAt).toBeTruthy();
    const log = await prisma.auditLog.findFirst({ where: { action: "PAYMENT_UPDATED", userId: id } });
    expect(log?.metadata).toMatchObject({ from: { paymentDone: false, paymentValue: "0.00" }, to: { paymentDone: true, paymentValue: "1499.50" }, note: "UPI ref 123" });

    expect((await agent.patch(`/api/admin/users/${id}/payment`).set(XHR).send({ paymentDone: true, paymentValue: -10 })).status).toBe(400);
  });

  it("suspends and reactivates licenses (unpaid reactivation needs authorisation)", async () => {
    const agent = await adminAgent(app);
    const id = (await agent.post("/api/admin/users").set(XHR).send(await withSignupOtp(agent, student))).body.data.user.id;

    const s = await agent.patch(`/api/admin/users/${id}/status`).set(XHR).send({ licenseStatus: "SUSPENDED", reason: "chargeback" });
    expect(s.status).toBe(200);
    expect(s.body.data.user).toMatchObject({ licenseStatus: "SUSPENDED", licenseEligible: false });

    const r = await agent.patch(`/api/admin/users/${id}/status`).set(XHR).send({ licenseStatus: "ACTIVE" });
    expect(r.body.data.user).toMatchObject({ licenseStatus: "ACTIVE", licenseEligible: true });

    await agent.patch(`/api/admin/users/${id}/payment`).set(XHR).send({ paymentDone: false, paymentValue: 0 });
    await agent.patch(`/api/admin/users/${id}/status`).set(XHR).send({ licenseStatus: "SUSPENDED" });
    const denied = await agent.patch(`/api/admin/users/${id}/status`).set(XHR).send({ licenseStatus: "ACTIVE" });
    expect(denied.status).toBe(409);
    expect(denied.body.error.code).toBe("PAYMENT_REQUIRED");
    const ok = await agent.patch(`/api/admin/users/${id}/status`).set(XHR).send({ licenseStatus: "ACTIVE", authorizeUnpaid: true });
    expect(ok.body.data.user).toMatchObject({ licenseStatus: "ACTIVE", allowUnpaidActivation: true });

    const actions = await auditActions(id);
    expect(actions).toEqual(expect.arrayContaining(["LICENSE_SUSPENDED", "LICENSE_ACTIVATED", "PAYMENT_UPDATED"]));
  });

  it("lists users with search, filters, pagination and active device counts", async () => {
    const agent = await adminAgent(app);
    await agent.post("/api/admin/users").set(XHR).send(await withSignupOtp(agent, student));
    await agent.post("/api/admin/users").set(XHR).send(await withSignupOtp(agent, employee));
    await agent.post("/api/admin/users").set(XHR).send(await withSignupOtp(agent, { ...student, name: "Rahul K", email: "rahul@example.com", phone: "+91 91111 22222", educationLevel: "PG" }));

    const all = await agent.get("/api/admin/users");
    expect(all.body.data.pagination.total).toBe(3);
    expect(all.body.data.items[0]).toHaveProperty("activeDevices", 0);

    const q = async (qs: string) => (await agent.get(`/api/admin/users?${qs}`)).body.data.items.map((u: { name: string }) => u.name).sort();
    expect(await q("search=asha")).toEqual(["Asha Rao"]);
    expect(await q("search=corp.example")).toEqual(["Vikram Shah"]);
    expect(await q("search=91111")).toEqual(["Rahul K"]);
    expect(await q("userType=EMPLOYEE")).toEqual(["Vikram Shah"]);
    expect(await q("payment=paid")).toEqual(["Asha Rao", "Rahul K"]);
    expect(await q("payment=unpaid")).toEqual(["Vikram Shah"]);
    expect(await q("license=SUSPENDED")).toEqual(["Vikram Shah"]);
    expect(await q("license=ACTIVE&userType=STUDENT")).toEqual(["Asha Rao", "Rahul K"]);
    const page = await agent.get("/api/admin/users?pageSize=2&page=2");
    expect(page.body.data.items).toHaveLength(1);
    expect((await agent.get("/api/admin/users?license=BOGUS")).status).toBe(400);
  });

  it("computes dashboard statistics", async () => {
    const agent = await adminAgent(app);
    await agent.post("/api/admin/users").set(XHR).send(await withSignupOtp(agent, student));
    await agent.post("/api/admin/users").set(XHR).send(await withSignupOtp(agent, { ...student, email: "b@example.com", paymentValue: "200.50" }));
    await agent.post("/api/admin/users").set(XHR).send(await withSignupOtp(agent, employee));
    const stats = (await agent.get("/api/admin/stats")).body.data;
    expect(stats).toMatchObject({
      totalUsers: 3,
      students: 2,
      employees: 1,
      paidUsers: 2,
      unpaidUsers: 1,
      activeLicenses: 2,
      totalPaymentCollected: "999.50",
      activeDevices: 0,
    });
  });

  it("deletes users only with email confirmation and no active devices", async () => {
    const agent = await adminAgent(app);
    const user = await createCustomer();
    const device = new FakeDevice("Office PC");
    expect((await device.activate(app, await login(app, user))).status).toBe(200);

    const mismatch = await agent.delete(`/api/admin/users/${user.id}`).set(XHR).send({ confirmEmail: "wrong@example.com" });
    expect(mismatch.status).toBe(400);
    const blocked = await agent.delete(`/api/admin/users/${user.id}`).set(XHR).send({ confirmEmail: user.email });
    expect(blocked.status).toBe(409);
    expect(blocked.body.error.code).toBe("USER_HAS_ACTIVE_DEVICES");

    const dev = await prisma.device.findFirstOrThrow({ where: { userId: user.id } });
    expect((await agent.post(`/api/admin/devices/${dev.id}/revoke`).set(XHR).send({})).status).toBe(200);
    const del = await agent.delete(`/api/admin/users/${user.id}`).set(XHR).send({ confirmEmail: user.email.toUpperCase() });
    expect(del.status).toBe(200);
    expect(await prisma.user.findUnique({ where: { id: user.id } })).toBeNull();
    // Audit history survives deletion.
    const log = await prisma.auditLog.findFirstOrThrow({ where: { action: "USER_DELETED" } });
    expect(log.metadata).toMatchObject({ deletedUserId: user.id, email: user.email });
  });

  it("lists global audit logs with category, actor and search filters (including deleted users)", async () => {
    await request(app).post("/api/admin/login").set(XHR).send({ email: ADMIN_EMAIL, password: "wrong-password" });
    const agent = await adminAgent(app);
    const id = (await agent.post("/api/admin/users").set(XHR).send(await withSignupOtp(agent, student))).body.data.user.id;
    await agent.patch(`/api/admin/users/${id}/payment`).set(XHR).send({ paymentDone: true, paymentValue: 999 });
    await agent.patch(`/api/admin/users/${id}/status`).set(XHR).send({ licenseStatus: "SUSPENDED" });
    await agent.delete(`/api/admin/users/${id}`).set(XHR).send({ confirmEmail: "asha.rao@example.com" });

    const all = (await agent.get("/api/admin/audit-logs")).body.data;
    expect(all.items.map((l: { action: string }) => l.action)).toEqual([
      "USER_DELETED",
      "LICENSE_SUSPENDED",
      "PAYMENT_UPDATED",
      "USER_CREATED",
      "OTP_VERIFIED",
      "OTP_REQUESTED",
      "ADMIN_LOGIN",
      "ADMIN_LOGIN_FAILED",
    ]);
    expect(all.items[0]).toMatchObject({ adminEmail: ADMIN_EMAIL, user: null, metadata: { email: "asha.rao@example.com" } });

    const actions = async (qs: string) => (await agent.get(`/api/admin/audit-logs?${qs}`)).body.data.items.map((l: { action: string }) => l.action);
    expect(await actions("category=admin")).toEqual(["ADMIN_LOGIN", "ADMIN_LOGIN_FAILED"]);
    expect(await actions("category=payments")).toEqual(["PAYMENT_UPDATED"]);
    expect(await actions("category=licenses")).toEqual(["LICENSE_SUSPENDED"]);
    expect(await actions("search=asha.rao")).toEqual(["USER_DELETED", "USER_CREATED", "OTP_VERIFIED", "OTP_REQUESTED"]);
    expect((await agent.get("/api/admin/audit-logs?category=bogus")).status).toBe(400);
    expect((await request(app).get("/api/admin/audit-logs")).status).toBe(401);
  });

  it("shows user details and devices with masked IDs, and revokes devices", async () => {
    const agent = await adminAgent(app);
    const user = await createCustomer();
    const pc = new FakeDevice("Home Laptop", "MACOS");
    await pc.activate(app, await login(app, user));

    const details = await agent.get(`/api/admin/users/${user.id}`);
    expect(details.status).toBe(200);
    expect(details.body.data.user).toMatchObject({ activeDevices: 1, maxDevices: 2 });
    const d = details.body.data.devices[0];
    expect(d).toMatchObject({ deviceName: "Home Laptop", platform: "MACOS", status: "ACTIVE" });
    expect(d.maskedDeviceId).toMatch(/^[0-9A-F]{4}••••[0-9A-F]{4}$/);
    const body = JSON.stringify(details.body);
    expect(body).not.toContain(pc.deviceId);
    expect(body).not.toContain("publicKey");
    expect(body).not.toContain("deviceIdHash");
    expect(details.body.data.activity.map((a: { action: string }) => a.action)).toContain("DEVICE_REGISTERED");

    const list = await agent.get(`/api/admin/users/${user.id}/devices`);
    expect(list.body.data).toMatchObject({ activeDevices: 1, maxDevices: 2 });

    const revoke = await agent.post(`/api/admin/devices/${d.id}/revoke`).set(XHR).send({ reason: "Customer request" });
    expect(revoke.status).toBe(200);
    expect(revoke.body.data).toMatchObject({ activeDevices: 0, device: { status: "REVOKED", revokeReason: "ADMIN" } });
    expect((await agent.post(`/api/admin/devices/${d.id}/revoke`).set(XHR).send({})).status).toBe(409);

    // The revoked device's session is dead immediately.
    const hb = await pc.session(app, "heartbeat");
    expect(hb.status).toBe(401);
  });

  it("adds a backup email from the user record and rejects one already in use", async () => {
    const agent = await adminAgent(app);
    const user = await createCustomer({ email: "primary@example.com" });
    const other = await createCustomer({ email: "other@example.com" });

    const missing = await agent.patch(`/api/admin/users/${user.id}/backup-email`).set(XHR).send({ backupEmail: "Backup@Example.com" });
    expect(missing.status).toBe(400);

    const sent = await agent.post(`/api/admin/users/${user.id}/backup-email-code`).set(XHR).send({ backupEmail: "Backup@Example.com" });
    expect(sent.status).toBe(200);
    expect(mailer.outbox.at(-1)?.to).toBe("backup@example.com");

    const issued = lastOtpFor("backup@example.com");
    const wrong = await agent
      .patch(`/api/admin/users/${user.id}/backup-email`)
      .set(XHR)
      .send({ backupEmail: "backup@example.com", otp: issued === "000000" ? "000001" : "000000" });
    expect(wrong.status).toBe(401);
    expect(wrong.body.error.code).toBe("OTP_INVALID");

    const saved = await agent
      .patch(`/api/admin/users/${user.id}/backup-email`)
      .set(XHR)
      .send({ backupEmail: "backup@example.com", otp: lastOtpFor("backup@example.com") });
    expect(saved.status).toBe(200);
    expect(saved.body.data.user.backupEmail).toBe("backup@example.com");

    const taken = await agent.post(`/api/admin/users/${other.id}/backup-email-code`).set(XHR).send({ backupEmail: "backup@example.com" });
    expect(taken.status).toBe(409);
    expect(taken.body.error.code).toBe("EMAIL_IN_USE");

    const same = await agent.post(`/api/admin/users/${user.id}/backup-email-code`).set(XHR).send({ backupEmail: "primary@example.com" });
    expect(same.status).toBe(409);

    const cleared = await agent.patch(`/api/admin/users/${user.id}/backup-email`).set(XHR).send({ backupEmail: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body.data.user.backupEmail).toBeNull();
  });
});
