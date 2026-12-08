import crypto from "node:crypto";
import request from "supertest";
import { beforeEach, describe, expect, it } from "vitest";
import { prisma } from "../src/db.js";
import { adminAgent, auditActions, createAdmin, createCustomer, makeApp, resetDb, withSignupOtp } from "./helpers.js";

const app = makeApp();
const SECRET = "test-razorpay-webhook-secret";
const XHR = { "X-Requested-With": "XMLHttpRequest" };

function rzPayment(id: string, amountPaise: number, extra: Record<string, unknown> = {}) {
  return { id, entity: "payment", amount: amountPaise, currency: "INR", status: "captured", order_id: `order_${id}`, method: "upi", email: "", contact: "+919999999999", notes: [], created_at: 1765000000, ...extra };
}

function event(name: string, payload: Record<string, unknown>) {
  return { entity: "event", account_id: "acc_test", event: name, contains: Object.keys(payload), payload, created_at: 1765000000 };
}

function sendWebhook(body: unknown, opts: { secret?: string; tamper?: boolean } = {}) {
  const raw = JSON.stringify(body);
  const sig = crypto.createHmac("sha256", opts.secret ?? SECRET).update(raw).digest("hex");
  return request(app)
    .post("/api/webhooks/razorpay")
    .set("Content-Type", "application/json")
    .set("X-Razorpay-Signature", sig)
    .send(opts.tamper ? raw.replace("49900", "1") : raw);
}

const captured = (id: string, amount: number, extra: Record<string, unknown> = {}) =>
  event("payment.captured", { payment: { entity: rzPayment(id, amount, extra) } });

beforeEach(async () => {
  await resetDb();
  await createAdmin();
});

describe("Razorpay webhook", () => {
  it("rejects missing or invalid signatures and tampered bodies", async () => {
    const body = captured("pay_A1", 49900, { email: "x@example.com" });
    expect((await request(app).post("/api/webhooks/razorpay").set("Content-Type", "application/json").send(JSON.stringify(body))).status).toBe(401);
    expect((await sendWebhook(body, { secret: "wrong-secret" })).status).toBe(401);
    expect((await sendWebhook(body, { tamper: true })).status).toBe(401);
    expect(await prisma.payment.count()).toBe(0);
  });

  it("records a captured payment with its transaction ID and activates a new sign-up awaiting payment", async () => {
    const user = await createCustomer({ email: "neha@example.com", paymentDone: false, paymentValue: "0", licenseStatus: "SUSPENDED" });
    const res = await sendWebhook(captured("pay_NEHA1", 129900, { email: "Neha@Example.com" }));
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ event: "payment.captured", result: "applied" });

    const u = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(u).toMatchObject({ paymentDone: true, paymentTransactionId: "pay_NEHA1", licenseStatus: "ACTIVE" });
    expect(u.paymentValue.toFixed(2)).toBe("1299.00");

    const p = await prisma.payment.findUniqueOrThrow({ where: { transactionId: "pay_NEHA1" } });
    expect(p).toMatchObject({ source: "RAZORPAY", status: "CAPTURED", orderId: "order_pay_NEHA1", method: "upi", userId: user.id });
    expect(p.amount.toFixed(2)).toBe("1299.00");
    expect(await auditActions(user.id)).toEqual(["PAYMENT_RECEIVED", "LICENSE_ACTIVATED"]);
  });

  it("matches by notes.user_id / notes.email before the checkout email", async () => {
    const a = await createCustomer({ email: "a@example.com", paymentDone: false, paymentValue: "0", licenseStatus: "SUSPENDED" });
    const b = await createCustomer({ email: "b@example.com", paymentDone: false, paymentValue: "0", licenseStatus: "SUSPENDED" });
    await sendWebhook(captured("pay_N1", 10000, { email: "b@example.com", notes: { user_id: a.id } }));
    await sendWebhook(captured("pay_N2", 10000, { email: "a@example.com", notes: { email: "B@example.com" } }));
    expect((await prisma.payment.findUniqueOrThrow({ where: { transactionId: "pay_N1" } })).userId).toBe(a.id);
    expect((await prisma.payment.findUniqueOrThrow({ where: { transactionId: "pay_N2" } })).userId).toBe(b.id);
  });

  it("is idempotent: retried webhooks and order.paid for the same payment are applied once", async () => {
    const user = await createCustomer({ email: "r@example.com", paymentDone: false, paymentValue: "0", licenseStatus: "SUSPENDED" });
    const body = captured("pay_R1", 49900, { email: "r@example.com" });
    const results = await Promise.all([sendWebhook(body), sendWebhook(body), sendWebhook(event("order.paid", body.payload))]);
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(results.map((r) => r.body.data.result).sort()).toEqual(["applied", "duplicate", "duplicate"]);
    expect(await prisma.payment.count()).toBe(1);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).paymentValue.toFixed(2)).toBe("499.00");
  });

  it("does not reactivate a license an admin suspended, but still records payment", async () => {
    const agent = await adminAgent(app);
    const user = await createCustomer({ email: "s@example.com" });
    await agent.patch(`/api/admin/users/${user.id}/status`).set(XHR).send({ licenseStatus: "SUSPENDED" }).expect(200);
    await sendWebhook(captured("pay_S1", 20000, { email: "s@example.com" })).expect(200);
    const u = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(u.licenseStatus).toBe("SUSPENDED");
    expect(u.paymentValue.toFixed(2)).toBe("699.00"); // 499 already paid + 200
    expect(u.paymentTransactionId).toBe("pay_S1");
  });

  it("stores unmatched payments for an admin to assign by email", async () => {
    const res = await sendWebhook(captured("pay_U1", 99900, { email: "unknown@example.com" }));
    expect(res.body.data.result).toBe("unmatched");

    const agent = await adminAgent(app);
    const list = (await agent.get("/api/admin/payments?unmatched=true")).body.data;
    expect(list.unmatchedCount).toBe(1);
    expect(list.items[0]).toMatchObject({ transactionId: "pay_U1", amount: "999.00", user: null, email: "unknown@example.com" });

    const user = await createCustomer({ email: "real@example.com", paymentDone: false, paymentValue: "0", licenseStatus: "SUSPENDED" });
    expect((await agent.post(`/api/admin/payments/${list.items[0].id}/assign`).set(XHR).send({ email: "nobody@example.com" })).status).toBe(404);
    const assigned = await agent.post(`/api/admin/payments/${list.items[0].id}/assign`).set(XHR).send({ email: "Real@Example.com" });
    expect(assigned.status).toBe(200);
    expect(assigned.body.data).toMatchObject({ user: { id: user.id }, recordedBy: "admin@qbits.test" });
    expect(await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).toMatchObject({ paymentDone: true, paymentTransactionId: "pay_U1", licenseStatus: "ACTIVE" });
    expect(await auditActions(user.id)).toEqual(["PAYMENT_ASSIGNED", "PAYMENT_RECEIVED", "LICENSE_ACTIVATED"]);

    // Cannot assign twice.
    expect((await agent.post(`/api/admin/payments/${list.items[0].id}/assign`).set(XHR).send({ email: "real@example.com" })).status).toBe(409);
  });

  it("records failed payments without touching the user, and a later capture succeeds", async () => {
    const user = await createCustomer({ email: "f@example.com", paymentDone: false, paymentValue: "0", licenseStatus: "SUSPENDED" });
    const failed = event("payment.failed", { payment: { entity: rzPayment("pay_F1", 49900, { email: "f@example.com", status: "failed" }) } });
    expect((await sendWebhook(failed)).body.data.result).toBe("failed_recorded");
    expect((await prisma.user.findUniqueOrThrow({ where: { id: user.id } })).paymentDone).toBe(false);
    expect((await sendWebhook(captured("pay_F1", 49900, { email: "f@example.com" }))).body.data.result).toBe("applied");
    expect((await prisma.payment.findUniqueOrThrow({ where: { transactionId: "pay_F1" } })).status).toBe("CAPTURED");
  });

  it("full refunds mark the payment refunded and reduce the user's paid amount; partial refunds are only logged", async () => {
    const user = await createCustomer({ email: "rf@example.com", paymentDone: false, paymentValue: "0", licenseStatus: "SUSPENDED" });
    await sendWebhook(captured("pay_RF", 49900, { email: "rf@example.com" }));

    const partial = event("refund.processed", { refund: { entity: { id: "rfnd_1", payment_id: "pay_RF", amount: 10000 } }, payment: { entity: rzPayment("pay_RF", 49900, { amount_refunded: 10000 }) } });
    expect((await sendWebhook(partial)).body.data.result).toBe("partial_refund");
    expect((await prisma.payment.findUniqueOrThrow({ where: { transactionId: "pay_RF" } })).status).toBe("CAPTURED");

    const full = event("refund.processed", { refund: { entity: { id: "rfnd_2", payment_id: "pay_RF", amount: 39900 } }, payment: { entity: rzPayment("pay_RF", 49900, { amount_refunded: 49900 }) } });
    expect((await sendWebhook(full)).body.data.result).toBe("refunded");
    expect((await prisma.payment.findUniqueOrThrow({ where: { transactionId: "pay_RF" } })).status).toBe("REFUNDED");
    const u = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(u.paymentDone).toBe(false);
    expect(u.paymentValue.toFixed(2)).toBe("0.00");
    expect((await sendWebhook(full)).body.data.result).toBe("duplicate");
  });

  it("ignores unrelated events", async () => {
    const res = await sendWebhook(event("subscription.charged", {}));
    expect(res.status).toBe(200);
    expect(res.body.data.result).toBe("ignored");
  });
});

describe("manual payments with transaction ID", () => {
  const student = { name: "Asha Rao", phone: "+91 98765 43210", email: "asha@example.com", userType: "STUDENT", educationLevel: "UG" };

  it("stores the transaction ID when an admin creates a paid user", async () => {
    const agent = await adminAgent(app);
    const res = await agent.post("/api/admin/users").set(XHR).send(await withSignupOtp(agent, { ...student, paymentDone: true, paymentValue: 999, transactionId: "UPI-4567-8899" }));
    expect(res.status).toBe(201);
    expect(res.body.data.user.paymentTransactionId).toBe("UPI-4567-8899");

    const details = (await agent.get(`/api/admin/users/${res.body.data.user.id}`)).body.data;
    expect(details.payments).toHaveLength(1);
    expect(details.payments[0]).toMatchObject({ source: "MANUAL", transactionId: "UPI-4567-8899", amount: "999.00", status: "CAPTURED", recordedBy: "admin@qbits.test" });
  });

  it("stores the transaction ID when marking a user paid, and rejects duplicate IDs (including Razorpay ones)", async () => {
    const agent = await adminAgent(app);
    const id = (await agent.post("/api/admin/users").set(XHR).send(await withSignupOtp(agent, student))).body.data.user.id;

    const paid = await agent.patch(`/api/admin/users/${id}/payment`).set(XHR).send({ paymentDone: true, paymentValue: 1299, transactionId: "pay_MANUAL123" });
    expect(paid.status).toBe(200);
    expect(paid.body.data.user ?? paid.body.data).toMatchObject({ paymentTransactionId: "pay_MANUAL123" });
    const log = await prisma.auditLog.findFirstOrThrow({ where: { userId: id, action: "PAYMENT_UPDATED" } });
    expect(log.metadata).toMatchObject({ transactionId: "pay_MANUAL123" });

    const other = (await agent.post("/api/admin/users").set(XHR).send(await withSignupOtp(agent, { ...student, email: "other@example.com" }))).body.data.user.id;
    const dup = await agent.patch(`/api/admin/users/${other}/payment`).set(XHR).send({ paymentDone: true, paymentValue: 1299, transactionId: "pay_MANUAL123" });
    expect(dup.status).toBe(409);
    expect(dup.body.error.code).toBe("TRANSACTION_EXISTS");
    expect((await prisma.user.findUniqueOrThrow({ where: { id: other } })).paymentDone).toBe(false);

    // Razorpay then reports the same payment ID: treated as already recorded, not double-counted.
    const r = await sendWebhook(captured("pay_MANUAL123", 129900, { email: "asha@example.com" }));
    expect(r.body.data.result).toBe("duplicate");
    expect((await prisma.user.findUniqueOrThrow({ where: { id } })).paymentValue.toFixed(2)).toBe("1299.00");
  });

  it("rejects a transaction ID for an unpaid user and validates its format", async () => {
    const agent = await adminAgent(app);
    expect((await agent.post("/api/admin/users").set(XHR).send({ ...student, paymentDone: false, transactionId: "TXN-1" })).status).toBe(400);
    expect((await agent.post("/api/admin/users").set(XHR).send({ ...student, paymentDone: true, paymentValue: 10, transactionId: "bad id with spaces" })).status).toBe(400);
  });

  it("keeps payment records when the user is deleted", async () => {
    const agent = await adminAgent(app);
    const id = (await agent.post("/api/admin/users").set(XHR).send(await withSignupOtp(agent, { ...student, paymentDone: true, paymentValue: 999, transactionId: "CASH-001" }))).body.data.user.id;
    await agent.delete(`/api/admin/users/${id}`).set(XHR).send({ confirmEmail: "asha@example.com" }).expect(200);
    const p = await prisma.payment.findUniqueOrThrow({ where: { transactionId: "CASH-001" } });
    expect(p).toMatchObject({ userId: null, email: "asha@example.com" });
  });
});
