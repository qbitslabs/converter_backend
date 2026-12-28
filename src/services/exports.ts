import ExcelJS from "exceljs";
import { config } from "../config.js";
import { audit } from "../lib/audit.js";
import { AppError, ErrorCode } from "../lib/errors.js";
import { auditQuerySchema, findAuditLogsForExport } from "./auditLogs.js";
import { findPaymentsForExport, paymentListQuerySchema } from "./payments.js";
import { findUsersForExport, listQuerySchema } from "./users.js";

export const MAX_EXPORT_ROWS = 50_000;

export type ExportKind = "users" | "payments" | "audit-logs";

interface Column<T> {
  header: string;
  width: number;
  value: (row: T) => string | number | Date | null | undefined;
  numFmt?: string;
}

const DATE_FMT = "dd-mmm-yyyy hh:mm";
const INR_FMT = '"₹"#,##0.00';

/**
 * Excel has no time zones: shift the instant so the cell shows the wall-clock time in
 * EXPORT_TIMEZONE (Asia/Kolkata by default).
 */
function localDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  const d = new Date(value);
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: config.exportTimeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(d)
      .map((p) => [p.type, p.value]),
  );
  return new Date(Date.UTC(+parts.year!, +parts.month! - 1, +parts.day!, +parts.hour!, +parts.minute!, +parts.second!));
}

async function buildWorkbook<T>(sheetName: string, columns: Column<T>[], rows: T[]): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = "Qbits Convert Admin";
  wb.created = new Date();
  const ws = wb.addWorksheet(sheetName, { views: [{ state: "frozen", ySplit: 1 }] });
  ws.columns = columns.map((c) => ({ header: c.header, width: c.width, ...(c.numFmt ? { style: { numFmt: c.numFmt } } : {}) }));

  const header = ws.getRow(1);
  header.font = { bold: true, color: { argb: "FFFFFFFF" } };
  header.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF4F46E5" } };
  header.alignment = { vertical: "middle" };
  header.height = 20;

  // Values are written as plain cell values (strings/numbers/dates), never as formulas.
  for (const row of rows) ws.addRow(columns.map((c) => c.value(row) ?? null));
  ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };

  return Buffer.from(await wb.xlsx.writeBuffer());
}

function ensureWithinLimit(count: number) {
  if (count > MAX_EXPORT_ROWS) {
    throw new AppError(400, ErrorCode.VALIDATION_ERROR, `Too many rows to export (over ${MAX_EXPORT_ROWS}). Narrow the filters and try again.`);
  }
}

const EDUCATION: Record<string, string> = { SCHOOL: "School", UG: "Undergraduate (UG)", PG: "Postgraduate (PG)" };
const title = (s: string) => s.charAt(0) + s.slice(1).toLowerCase().replace(/_/g, " ");

const ACTION_LABELS: Record<string, string> = {
  USER_CREATED: "User created",
  USER_UPDATED: "Profile updated",
  USER_DELETED: "User deleted",
  PAYMENT_UPDATED: "Payment updated",
  PAYMENT_RECEIVED: "Payment received",
  PAYMENT_FAILED: "Payment failed",
  PAYMENT_REFUNDED: "Payment refunded",
  PAYMENT_ASSIGNED: "Payment assigned to customer",
  LICENSE_ACTIVATED: "License activated",
  LICENSE_SUSPENDED: "License suspended",
  LICENSE_EXPIRED: "License marked expired",
  ADMIN_LOGIN: "Admin signed in",
  ADMIN_LOGIN_FAILED: "Admin sign-in failed",
  ADMIN_LOGOUT: "Admin signed out",
  DATA_EXPORTED: "Data exported to Excel",
  DEVICE_REGISTERED: "Device activated",
  DEVICE_LOGIN: "Device signed in",
  DEVICE_LOGOUT: "Device logged out",
  DEVICE_REVOKED: "Device revoked",
  DEVICE_SESSION_EXPIRED: "Device session expired",
  DEVICE_LIMIT_REJECTED: "Activation rejected (device limit)",
  ACCOUNT_RECOVERY_STARTED: "Device recovery started",
  DEVICE_REPLACED: "Device replaced (recovery)",
  ACCOUNT_RECOVERY_BLOCKED: "Recovery blocked (limit reached)",
  OTP_REQUESTED: "Sign-in code requested",
  OTP_VERIFIED: "Email verified",
  OTP_FAILED: "Incorrect code entered",
  OTP_LOCKED: "Code locked",
};

async function exportUsers(query: unknown) {
  const q = listQuerySchema.parse(query);
  const rows = await findUsersForExport(q, MAX_EXPORT_ROWS + 1);
  ensureWithinLimit(rows.length);
  type R = (typeof rows)[number];
  const columns: Column<R>[] = [
    { header: "Name", width: 24, value: (u) => u.name },
    { header: "Phone", width: 18, value: (u) => u.phone },
    { header: "Email", width: 30, value: (u) => u.email },
    { header: "Backup email", width: 30, value: (u) => u.backupEmail },
    { header: "Type", width: 11, value: (u) => title(u.userType) },
    { header: "Education / Profession", width: 24, value: (u) => (u.userType === "STUDENT" ? (u.educationLevel ? EDUCATION[u.educationLevel] : "") : u.userType === "EMPLOYEE" ? u.profession : "") },
    { header: "Payment", width: 10, value: (u) => (u.paymentDone ? "Paid" : "Unpaid") },
    { header: "Amount (INR)", width: 14, value: (u) => Number(u.paymentValue), numFmt: INR_FMT },
    { header: "Transaction ID", width: 26, value: (u) => u.paymentTransactionId },
    { header: "Payment updated", width: 19, value: (u) => localDate(u.paymentUpdatedAt), numFmt: DATE_FMT },
    { header: "License", width: 11, value: (u) => title(u.licenseStatus) },
    { header: "App access", width: 11, value: (u) => (u.licenseEligible ? "Allowed" : "Blocked") },
    { header: "Active devices", width: 14, value: (u) => u.activeDevices },
    { header: "Max devices", width: 12, value: (u) => u.maxDevices },
    { header: "License changed", width: 19, value: (u) => localDate(u.licenseStatusUpdatedAt), numFmt: DATE_FMT },
    { header: "Created", width: 19, value: (u) => localDate(u.createdAt), numFmt: DATE_FMT },
    { header: "User ID", width: 38, value: (u) => u.id },
  ];
  return { rows: rows.length, buffer: await buildWorkbook("Users", columns, rows) };
}

async function exportPayments(query: unknown) {
  const q = paymentListQuerySchema.parse(query);
  const rows = await findPaymentsForExport(q, MAX_EXPORT_ROWS + 1);
  ensureWithinLimit(rows.length);
  type R = (typeof rows)[number];
  const columns: Column<R>[] = [
    { header: "Date", width: 19, value: (p) => localDate(p.paidAt), numFmt: DATE_FMT },
    { header: "Transaction ID", width: 28, value: (p) => p.transactionId },
    { header: "Order ID", width: 26, value: (p) => p.orderId },
    { header: "Amount", width: 14, value: (p) => Number(p.amount), numFmt: "#,##0.00" },
    { header: "Currency", width: 9, value: (p) => p.currency },
    { header: "Source", width: 10, value: (p) => (p.source === "RAZORPAY" ? "Razorpay" : "Manual") },
    { header: "Status", width: 11, value: (p) => (p.status === "CAPTURED" ? "Successful" : title(p.status)) },
    { header: "Method", width: 11, value: (p) => p.method },
    { header: "Customer", width: 24, value: (p) => p.user?.name ?? "Not matched" },
    { header: "Customer email", width: 30, value: (p) => p.user?.email },
    { header: "Payer email", width: 30, value: (p) => p.email },
    { header: "Payer phone", width: 16, value: (p) => p.contact },
    { header: "Recorded / assigned by", width: 28, value: (p) => p.recordedBy },
    { header: "Note", width: 30, value: (p) => p.note },
  ];
  return { rows: rows.length, buffer: await buildWorkbook("Payments", columns, rows) };
}

async function exportAuditLogs(query: unknown) {
  const q = auditQuerySchema.parse(query);
  const rows = await findAuditLogsForExport(q, MAX_EXPORT_ROWS + 1);
  ensureWithinLimit(rows.length);
  type R = (typeof rows)[number];
  const meta = (l: R) => (l.metadata && typeof l.metadata === "object" ? (l.metadata as Record<string, unknown>) : {});
  const columns: Column<R>[] = [
    { header: "Date", width: 19, value: (l) => localDate(l.createdAt), numFmt: DATE_FMT },
    { header: "Event", width: 30, value: (l) => ACTION_LABELS[l.action] ?? l.action },
    { header: "Event code", width: 24, value: (l) => l.action },
    { header: "Performed by", width: 12, value: (l) => title(l.actorType) },
    { header: "Admin email", width: 28, value: (l) => l.adminEmail },
    { header: "Customer", width: 24, value: (l) => l.user?.name ?? (typeof meta(l).name === "string" ? (meta(l).name as string) : null) },
    { header: "Customer email", width: 30, value: (l) => l.user?.email ?? (typeof meta(l).email === "string" ? (meta(l).email as string) : null) },
    { header: "IP", width: 16, value: (l) => l.ip },
    { header: "Details", width: 60, value: (l) => (l.metadata ? JSON.stringify(l.metadata) : null) },
  ];
  return { rows: rows.length, buffer: await buildWorkbook("Audit logs", columns, rows) };
}

const exporters: Record<ExportKind, (query: unknown) => Promise<{ rows: number; buffer: Buffer }>> = {
  users: exportUsers,
  payments: exportPayments,
  "audit-logs": exportAuditLogs,
};

/** Builds the workbook and records who exported what (exports contain customer personal data). */
export async function exportToExcel(kind: ExportKind, query: Record<string, unknown>, adminId: string, ip: string | null) {
  const { page: _page, pageSize: _pageSize, ...filters } = query;
  const { rows, buffer } = await exporters[kind](filters);
  await audit({ action: "DATA_EXPORTED", actorType: "ADMIN", adminId, ip, metadata: { export: kind, rows, filters: filters as Record<string, string> } });
  const stamp = localDate(new Date())!.toISOString().slice(0, 10);
  return { buffer, filename: `qbits-${kind}-${stamp}.xlsx`, rows };
}
