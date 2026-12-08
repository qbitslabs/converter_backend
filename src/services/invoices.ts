import { Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../db.js";
import { AppError, ErrorCode, notFound } from "../lib/errors.js";
import { invoiceEmail, type InvoiceView } from "../lib/invoiceDocument.js";
import { getMailer } from "../lib/mailer.js";

const USER_TYPE_LABEL = { STUDENT: "Student", EMPLOYEE: "Employee", BUSINESS: "Business" } as const;

type Tx = Prisma.TransactionClient;

async function nextNumber(tx: Tx, issuedAt: Date) {
  const year = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Kolkata", year: "numeric" }).format(issuedAt);
  const prefix = `QL-${year}-`;
  const latest = await tx.invoice.findFirst({
    where: { number: { startsWith: prefix } },
    orderBy: { number: "desc" },
    select: { number: true },
  });
  const seq = latest ? Number(latest.number.slice(prefix.length)) + 1 : 1;
  return `${prefix}${String(seq).padStart(4, "0")}`;
}

function describe(user: { userType: keyof typeof USER_TYPE_LABEL; maxDevices: number }) {
  const seats = user.maxDevices === 1 ? "1 device" : `${user.maxDevices} devices`;
  return `Qbits Convert license (${USER_TYPE_LABEL[user.userType]})\nAccess on up to ${seats}`;
}

/** Creates the invoice for a captured payment once. Returns null when there is nothing to bill. */
export async function createInvoice(tx: Tx, paymentId: string): Promise<string | null> {
  const existing = await tx.invoice.findUnique({ where: { paymentId }, select: { id: true } });
  if (existing) return existing.id;

  const payment = await tx.payment.findUnique({ where: { id: paymentId }, include: { user: true } });
  if (!payment || !payment.user || payment.status !== "CAPTURED" || payment.amount.lte(0)) return null;

  const issuedAt = payment.paidAt;
  const invoice = await tx.invoice.create({
    data: {
      number: await nextNumber(tx, issuedAt),
      paymentId: payment.id,
      userId: payment.user.id,
      billToName: payment.user.name,
      billToEmail: payment.user.email,
      billToPhone: payment.user.phone,
      description: describe(payment.user),
      amount: payment.amount,
      currency: payment.currency,
      issuedAt,
    },
  });
  return invoice.id;
}

function toView(invoice: {
  number: string;
  issuedAt: Date;
  billToName: string;
  billToEmail: string;
  billToPhone: string | null;
  description: string;
  amount: Prisma.Decimal;
  currency: string;
  payment: { transactionId: string | null; source: string };
}): InvoiceView {
  return {
    number: invoice.number,
    issuedAt: invoice.issuedAt,
    billToName: invoice.billToName,
    billToEmail: invoice.billToEmail,
    billToPhone: invoice.billToPhone,
    description: invoice.description,
    amount: invoice.amount.toFixed(2),
    currency: invoice.currency,
    transactionId: invoice.payment.transactionId,
    paymentSource: invoice.payment.source,
  };
}

const invoiceInclude = { payment: { select: { transactionId: true, source: true } } } as const;

export function serializeInvoiceSummary(invoice: {
  id: string;
  number: string;
  issuedAt: Date;
  billToName: string;
  billToEmail: string;
  billToPhone: string | null;
  description: string;
  amount: Prisma.Decimal;
  currency: string;
  emailedAt: Date | null;
  emailError: string | null;
  userId: string | null;
  payment: { transactionId: string | null; source: string };
}) {
  return {
    id: invoice.id,
    number: invoice.number,
    issuedAt: invoice.issuedAt,
    billToName: invoice.billToName,
    billToEmail: invoice.billToEmail,
    billToPhone: invoice.billToPhone,
    description: invoice.description,
    amount: invoice.amount.toFixed(2),
    currency: invoice.currency,
    transactionId: invoice.payment.transactionId,
    paymentSource: invoice.payment.source,
    userId: invoice.userId,
    emailedAt: invoice.emailedAt,
    emailError: invoice.emailError,
  };
}

export function serializeInvoice(invoice: Parameters<typeof serializeInvoiceSummary>[0]) {
  return { ...serializeInvoiceSummary(invoice), html: invoiceEmail(toView(invoice)).html };
}

/** Sends the invoice. A mail failure is stored on the invoice and does not throw. */
export async function emailInvoice(id: string): Promise<boolean> {
  const invoice = await prisma.invoice.findUnique({ where: { id }, include: invoiceInclude });
  if (!invoice) return false;
  try {
    await getMailer().send(invoice.billToEmail, invoiceEmail(toView(invoice)));
    await prisma.invoice.update({ where: { id }, data: { emailedAt: new Date(), emailError: null } });
    return true;
  } catch (err) {
    const message = err instanceof Error ? err.message : "Email could not be sent";
    await prisma.invoice.update({ where: { id }, data: { emailError: message.slice(0, 300) } }).catch(() => undefined);
    console.error(`[mail] Failed to send invoice ${invoice.number} to ${invoice.billToEmail}:`, message);
    return false;
  }
}

export async function deliverInvoice(id: string | null) {
  if (id) await emailInvoice(id);
}

export const listInvoiceSchema = z.object({
  search: z.string().trim().max(120).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

export async function listInvoices(q: z.infer<typeof listInvoiceSchema>) {
  const where: Prisma.InvoiceWhereInput = {};
  if (q.search) {
    where.OR = [
      { number: { contains: q.search, mode: "insensitive" } },
      { billToName: { contains: q.search, mode: "insensitive" } },
      { billToEmail: { contains: q.search, mode: "insensitive" } },
      { payment: { transactionId: { contains: q.search, mode: "insensitive" } } },
    ];
  }
  const [total, rows] = await prisma.$transaction([
    prisma.invoice.count({ where }),
    prisma.invoice.findMany({
      where,
      include: invoiceInclude,
      orderBy: [{ issuedAt: "desc" }, { number: "desc" }],
      skip: (q.page - 1) * q.pageSize,
      take: q.pageSize,
    }),
  ]);
  return {
    items: rows.map(serializeInvoiceSummary),
    pagination: { page: q.page, pageSize: q.pageSize, total, totalPages: Math.max(1, Math.ceil(total / q.pageSize)) },
  };
}

export async function getInvoice(id: string) {
  const invoice = await prisma.invoice.findUnique({ where: { id }, include: invoiceInclude });
  if (!invoice) throw notFound("Invoice not found");
  return serializeInvoice(invoice);
}

export async function resendInvoice(id: string) {
  const invoice = await prisma.invoice.findUnique({ where: { id }, select: { id: true } });
  if (!invoice) throw notFound("Invoice not found");
  const sent = await emailInvoice(id);
  if (!sent) {
    throw new AppError(502, ErrorCode.MAIL_FAILED, "The invoice could not be emailed. Check the Gmail mail settings and try again.");
  }
  return getInvoice(id);
}
