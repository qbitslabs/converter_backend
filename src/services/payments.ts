import crypto from "node:crypto";
import { Prisma, type Payment, type PaymentSource, type ActorType } from "@prisma/client";
import { z } from "zod";
import { createInvoice, deliverInvoice } from "./invoices.js";
import { config } from "../config.js";
import { prisma, type Tx } from "../db.js";
import { audit } from "../lib/audit.js";
import { normaliseEmail, safeEqualHex } from "../lib/crypto.js";
import { AppError, ErrorCode, notFound } from "../lib/errors.js";

// ---------------------------------------------------------------------------
// Shared
// ---------------------------------------------------------------------------

export const transactionIdSchema = z
  .string()
  .trim()
  .min(3, "Transaction ID is too short")
  .max(100)
  .regex(/^[A-Za-z0-9_\-./:#]+$/, "Use letters, digits and - _ . / : # only");

export function serializePayment(
  p: Payment & { user?: { id: string; name: string; email: string } | null; admin?: { email: string } | null },
) {
  return {
    id: p.id,
    source: p.source,
    transactionId: p.transactionId,
    orderId: p.orderId,
    amount: p.amount.toFixed(2),
    currency: p.currency,
    status: p.status,
    method: p.method,
    email: p.email,
    contact: p.contact,
    note: p.note,
    paidAt: p.paidAt,
    createdAt: p.createdAt,
    user: p.user ?? null,
    recordedBy: p.admin?.email ?? null,
  };
}

function isUniqueViolation(err: unknown) {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
}

const transactionExists = () =>
  new AppError(409, ErrorCode.TRANSACTION_EXISTS, "This transaction ID has already been recorded", { field: "transactionId" });

interface Actor {
  actorType: ActorType;
  adminId: string | null;
  ip: string | null;
}

/**
 * Applies a successful payment to the user's payment summary.
 * A user still in their initial "awaiting first payment" suspension is activated automatically
 * (RAZORPAY_AUTO_ACTIVATE); a license an admin has ever changed is left untouched.
 */
async function applyCapturedToUser(tx: Tx, userId: string, payment: Payment, actor: Actor, autoActivate: boolean) {
  await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId}::uuid FOR UPDATE`;
  const user = await tx.user.findUniqueOrThrow({ where: { id: userId } });
  const newValue = user.paymentDone ? user.paymentValue.add(payment.amount) : payment.amount;

  let activate = false;
  if (autoActivate && user.licenseStatus === "SUSPENDED") {
    const licenseChanges = await tx.auditLog.count({
      where: { userId, action: { in: ["LICENSE_ACTIVATED", "LICENSE_SUSPENDED", "LICENSE_EXPIRED"] } },
    });
    activate = licenseChanges === 0;
  }

  const now = new Date();
  await tx.user.update({
    where: { id: userId },
    data: {
      paymentDone: true,
      paymentValue: newValue,
      paymentUpdatedAt: now,
      paymentTransactionId: payment.transactionId,
      allowUnpaidActivation: false,
      ...(activate ? { licenseStatus: "ACTIVE", licenseStatusUpdatedAt: now } : {}),
    },
  });
  await audit(
    {
      action: "PAYMENT_RECEIVED",
      ...actor,
      userId,
      metadata: {
        source: payment.source,
        transactionId: payment.transactionId,
        orderId: payment.orderId,
        amount: payment.amount.toFixed(2),
        currency: payment.currency,
        method: payment.method,
        from: { paymentDone: user.paymentDone, paymentValue: user.paymentValue.toFixed(2) },
        to: { paymentDone: true, paymentValue: newValue.toFixed(2) },
      },
    },
    tx,
  );
  if (activate) {
    await audit(
      {
        action: "LICENSE_ACTIVATED",
        actorType: "SYSTEM",
        userId,
        ip: actor.ip,
        metadata: { from: "SUSPENDED", to: "ACTIVE", reason: "Activated automatically after payment", transactionId: payment.transactionId },
      },
      tx,
    );
  }
  return { activated: activate };
}

// ---------------------------------------------------------------------------
// Manual payments (admin)
// ---------------------------------------------------------------------------

/** Records an admin-entered payment row. Caller updates the user's payment summary. */
export async function recordManualPayment(
  tx: Tx,
  input: { userId: string; email: string; amount: Prisma.Decimal; transactionId: string | null; note?: string; adminId: string },
) {
  if (input.transactionId && (await tx.payment.findUnique({ where: { transactionId: input.transactionId } }))) {
    throw transactionExists();
  }
  try {
    return await tx.payment.create({
      data: {
        userId: input.userId,
        source: "MANUAL",
        transactionId: input.transactionId,
        amount: input.amount,
        status: "CAPTURED",
        email: input.email,
        note: input.note ?? null,
        adminId: input.adminId,
        paidAt: new Date(),
      },
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw transactionExists();
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Razorpay webhook
// ---------------------------------------------------------------------------

export function verifyRazorpaySignature(rawBody: Buffer, signature: string | undefined): boolean {
  const secret = config.razorpay.webhookSecret;
  if (!secret || !signature) return false;
  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");
  return safeEqualHex(expected, signature.trim());
}

const rzPaymentSchema = z.looseObject({
  id: z.string().min(1).max(100),
  amount: z.number().int().nonnegative(),
  currency: z.string().max(10).default("INR"),
  status: z.string().optional(),
  order_id: z.string().max(100).nullish(),
  method: z.string().max(50).nullish(),
  email: z.string().max(254).nullish(),
  contact: z.union([z.string(), z.number()]).nullish(),
  // Razorpay sends `[]` when there are no notes.
  notes: z.union([z.record(z.string(), z.unknown()), z.array(z.unknown())]).nullish(),
  created_at: z.number().nullish(),
  amount_refunded: z.number().nullish(),
});
type RzPayment = z.infer<typeof rzPaymentSchema>;

const rzEventSchema = z.looseObject({
  event: z.string(),
  payload: z.looseObject({
    payment: z.object({ entity: rzPaymentSchema }).optional(),
    refund: z.object({ entity: z.looseObject({ id: z.string(), payment_id: z.string(), amount: z.number().int().nonnegative() }) }).optional(),
  }),
});

const paise = (n: number) => new Prisma.Decimal(n).div(100);

function noteString(p: RzPayment, ...keys: string[]): string | null {
  if (!p.notes || Array.isArray(p.notes)) return null;
  for (const k of keys) {
    const v = p.notes[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  return null;
}

/** Links a Razorpay payment to a customer: notes.user_id, then notes.email, then the checkout email. */
async function matchUser(tx: Tx, p: RzPayment) {
  const userId = noteString(p, "user_id", "userId");
  if (userId && z.uuid().safeParse(userId).success) {
    const u = await tx.user.findUnique({ where: { id: userId } });
    if (u) return u;
  }
  for (const email of [noteString(p, "email", "Email", "customer_email"), p.email]) {
    if (email) {
      const u = await tx.user.findUnique({ where: { email: normaliseEmail(email) } });
      if (u) return u;
    }
  }
  return null;
}

function paymentData(p: RzPayment, userId: string | null, status: "CAPTURED" | "FAILED") {
  return {
    userId,
    source: "RAZORPAY" as PaymentSource,
    transactionId: p.id,
    orderId: p.order_id ?? null,
    amount: paise(p.amount),
    currency: p.currency.toUpperCase(),
    status,
    method: p.method ?? null,
    email: p.email ? normaliseEmail(p.email) : null,
    contact: p.contact != null ? String(p.contact) : null,
    paidAt: p.created_at ? new Date(p.created_at * 1000) : new Date(),
  };
}

export type WebhookResult = "applied" | "unmatched" | "duplicate" | "failed_recorded" | "refunded" | "partial_refund" | "ignored";

async function onCaptured(p: RzPayment, ip: string | null): Promise<WebhookResult> {
  let invoiceId: string | null = null;
  try {
    const result = await prisma.$transaction(async (tx) => {
      const existing = await tx.payment.findUnique({ where: { transactionId: p.id } });
      if (existing && existing.status !== "FAILED") return "duplicate" as const;
      const user = await matchUser(tx, p);
      const data = paymentData(p, user?.id ?? null, "CAPTURED");
      const payment = existing
        ? await tx.payment.update({ where: { id: existing.id }, data })
        : await tx.payment.create({ data });
      if (user) {
        await applyCapturedToUser(tx, user.id, payment, { actorType: "SYSTEM", adminId: null, ip }, config.razorpay.autoActivate);
        invoiceId = await createInvoice(tx, payment.id);
        return "applied" as const;
      }
      await audit(
        {
          action: "PAYMENT_RECEIVED",
          actorType: "SYSTEM",
          ip,
          metadata: { source: "RAZORPAY", matched: false, transactionId: p.id, amount: payment.amount.toFixed(2), email: payment.email },
        },
        tx,
      );
      return "unmatched" as const;
    });
    if (result === "applied") await deliverInvoice(invoiceId);
    return result;
  } catch (err) {
    if (isUniqueViolation(err)) return "duplicate";
    throw err;
  }
}

async function onFailed(p: RzPayment, ip: string | null): Promise<WebhookResult> {
  try {
    return await prisma.$transaction(async (tx) => {
      if (await tx.payment.findUnique({ where: { transactionId: p.id } })) return "duplicate";
      const user = await matchUser(tx, p);
      await tx.payment.create({ data: paymentData(p, user?.id ?? null, "FAILED") });
      await audit(
        {
          action: "PAYMENT_FAILED",
          actorType: "SYSTEM",
          userId: user?.id ?? null,
          ip,
          metadata: { source: "RAZORPAY", transactionId: p.id, amount: paise(p.amount).toFixed(2), email: p.email ?? null },
        },
        tx,
      );
      return "failed_recorded";
    });
  } catch (err) {
    if (isUniqueViolation(err)) return "duplicate";
    throw err;
  }
}

async function onRefund(paymentId: string, refundAmountPaise: number, totalRefundedPaise: number | null, ip: string | null): Promise<WebhookResult> {
  return prisma.$transaction(async (tx) => {
    const payment = await tx.payment.findUnique({ where: { transactionId: paymentId } });
    if (!payment) return "ignored";
    if (payment.status !== "CAPTURED") return "duplicate";
    const fullyRefunded = paise(Math.max(refundAmountPaise, totalRefundedPaise ?? 0)).gte(payment.amount);
    if (!fullyRefunded) {
      await audit(
        {
          action: "PAYMENT_REFUNDED",
          actorType: "SYSTEM",
          userId: payment.userId,
          ip,
          metadata: { source: "RAZORPAY", transactionId: paymentId, partial: true, refundAmount: paise(refundAmountPaise).toFixed(2), note: "Partial refund: payment summary not changed" },
        },
        tx,
      );
      return "partial_refund";
    }
    await tx.payment.update({ where: { id: payment.id }, data: { status: "REFUNDED" } });
    let to: { paymentDone: boolean; paymentValue: string } | undefined;
    if (payment.userId) {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${payment.userId}::uuid FOR UPDATE`;
      const user = await tx.user.findUniqueOrThrow({ where: { id: payment.userId } });
      const remaining = Prisma.Decimal.max(0, user.paymentValue.sub(payment.amount));
      const stillPaid = user.paymentDone && remaining.gt(0);
      await tx.user.update({
        where: { id: user.id },
        data: { paymentValue: remaining, paymentDone: stillPaid, paymentUpdatedAt: new Date() },
      });
      to = { paymentDone: stillPaid, paymentValue: remaining.toFixed(2) };
    }
    await audit(
      {
        action: "PAYMENT_REFUNDED",
        actorType: "SYSTEM",
        userId: payment.userId,
        ip,
        metadata: { source: "RAZORPAY", transactionId: paymentId, amount: payment.amount.toFixed(2), ...(to ? { to } : {}) },
      },
      tx,
    );
    return "refunded";
  });
}

export async function handleRazorpayWebhook(body: unknown, ip: string | null): Promise<{ event: string; result: WebhookResult }> {
  const parsed = rzEventSchema.safeParse(body);
  if (!parsed.success) throw new AppError(400, ErrorCode.VALIDATION_ERROR, "Unrecognised Razorpay webhook payload");
  const { event, payload } = parsed.data;
  const payment = payload.payment?.entity;

  switch (event) {
    case "payment.captured":
    case "order.paid":
      return { event, result: payment ? await onCaptured(payment, ip) : "ignored" };
    case "payment.failed":
      return { event, result: payment ? await onFailed(payment, ip) : "ignored" };
    case "refund.processed": {
      const refund = payload.refund?.entity;
      if (!refund) return { event, result: "ignored" };
      return { event, result: await onRefund(refund.payment_id, refund.amount, payment?.amount_refunded ?? null, ip) };
    }
    default:
      return { event, result: "ignored" };
  }
}

// ---------------------------------------------------------------------------
// Admin: list + assign unmatched
// ---------------------------------------------------------------------------

export const paymentListQuerySchema = z.object({
  source: z.enum(["RAZORPAY", "MANUAL"]).optional(),
  status: z.enum(["CAPTURED", "FAILED", "REFUNDED"]).optional(),
  unmatched: z.enum(["true", "false"]).transform((v) => v === "true").optional(),
  search: z.string().trim().max(120).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
});

const paymentInclude = { user: { select: { id: true, name: true, email: true } }, admin: { select: { email: true } } } as const;

export async function findPaymentsForExport(q: z.infer<typeof paymentListQuerySchema>, limit: number) {
  const rows = await prisma.payment.findMany({
    where: paymentWhere(q),
    orderBy: [{ paidAt: "desc" }, { id: "desc" }],
    take: limit,
    include: paymentInclude,
  });
  return rows.map(serializePayment);
}

export async function listPayments(q: z.infer<typeof paymentListQuerySchema>) {
  const where = paymentWhere(q);
  const [total, rows, unmatchedCount] = await prisma.$transaction([
    prisma.payment.count({ where }),
    prisma.payment.findMany({
      where,
      orderBy: [{ paidAt: "desc" }, { id: "desc" }],
      skip: (q.page - 1) * q.pageSize,
      take: q.pageSize,
      include: paymentInclude,
    }),
    prisma.payment.count({ where: { userId: null, status: "CAPTURED" } }),
  ]);
  return {
    items: rows.map(serializePayment),
    unmatchedCount,
    pagination: { page: q.page, pageSize: q.pageSize, total, totalPages: Math.max(1, Math.ceil(total / q.pageSize)) },
  };
}

function paymentWhere(q: z.infer<typeof paymentListQuerySchema>): Prisma.PaymentWhereInput {
  const where: Prisma.PaymentWhereInput = {};
  if (q.source) where.source = q.source;
  if (q.status) where.status = q.status;
  if (q.unmatched) where.userId = null;
  if (q.search) {
    where.OR = [
      { transactionId: { contains: q.search, mode: "insensitive" } },
      { orderId: { contains: q.search, mode: "insensitive" } },
      { email: { contains: q.search, mode: "insensitive" } },
      { user: { name: { contains: q.search, mode: "insensitive" } } },
      { user: { email: { contains: q.search, mode: "insensitive" } } },
    ];
  }
  return where;
}

export const assignSchema = z.object({ email: z.email("Enter a valid email address").transform(normaliseEmail) }).strict();

/** Links an unmatched captured Razorpay payment to a customer and applies it. */
export async function assignPayment(paymentId: string, input: z.infer<typeof assignSchema>, adminId: string, ip: string | null) {
  let invoiceId: string | null = null;
  const payment = await prisma.$transaction(async (tx) => {
    const user = await tx.user.findUnique({ where: { email: input.email } });
    if (!user) throw notFound("No customer with this email");
    const claimed = await tx.payment.updateMany({
      where: { id: paymentId, userId: null, status: "CAPTURED" },
      data: { userId: user.id, adminId },
    });
    if (claimed.count === 0) {
      const exists = await tx.payment.findUnique({ where: { id: paymentId } });
      if (!exists) throw notFound("Payment not found");
      throw new AppError(409, ErrorCode.CONFLICT, "Only unassigned successful payments can be assigned");
    }
    const row = await tx.payment.findUniqueOrThrow({ where: { id: paymentId } });
    await audit(
      { action: "PAYMENT_ASSIGNED", actorType: "ADMIN", adminId, userId: user.id, ip, metadata: { transactionId: row.transactionId, amount: row.amount.toFixed(2), email: user.email } },
      tx,
    );
    await applyCapturedToUser(tx, user.id, row, { actorType: "ADMIN", adminId, ip }, config.razorpay.autoActivate);
    invoiceId = await createInvoice(tx, row.id);
    return serializePayment(await tx.payment.findUniqueOrThrow({ where: { id: paymentId }, include: paymentInclude }));
  });
  await deliverInvoice(invoiceId);
  return payment;
}
