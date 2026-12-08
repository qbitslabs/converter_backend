import type { AuditAction, Prisma } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../db.js";

export const AUDIT_CATEGORIES: Record<string, AuditAction[]> = {
  admin: ["ADMIN_LOGIN", "ADMIN_LOGIN_FAILED", "ADMIN_LOGOUT", "DATA_EXPORTED"],
  users: ["USER_CREATED", "USER_UPDATED", "USER_DELETED"],
  payments: ["PAYMENT_UPDATED", "PAYMENT_RECEIVED", "PAYMENT_FAILED", "PAYMENT_REFUNDED", "PAYMENT_ASSIGNED"],
  licenses: ["LICENSE_ACTIVATED", "LICENSE_SUSPENDED", "LICENSE_EXPIRED"],
  devices: ["DEVICE_REGISTERED", "DEVICE_LOGIN", "DEVICE_LOGOUT", "DEVICE_REVOKED", "DEVICE_SESSION_EXPIRED", "DEVICE_LIMIT_REJECTED"],
  recovery: ["ACCOUNT_RECOVERY_STARTED", "DEVICE_REPLACED", "ACCOUNT_RECOVERY_BLOCKED"],
  otp: ["OTP_REQUESTED", "OTP_VERIFIED", "OTP_FAILED", "OTP_LOCKED"],
};

export const auditQuerySchema = z.object({
  category: z.enum(Object.keys(AUDIT_CATEGORIES) as [string, ...string[]]).optional(),
  actorType: z.enum(["ADMIN", "CUSTOMER", "SYSTEM"]).optional(),
  search: z.string().trim().max(120).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(50),
});

type AuditQuery = z.infer<typeof auditQuerySchema>;

function auditWhere(q: AuditQuery): Prisma.AuditLogWhereInput {
  const where: Prisma.AuditLogWhereInput = {};
  if (q.category) where.action = { in: AUDIT_CATEGORIES[q.category] };
  if (q.actorType) where.actorType = q.actorType;
  if (q.search) {
    where.OR = [
      { user: { name: { contains: q.search, mode: "insensitive" } } },
      { user: { email: { contains: q.search, mode: "insensitive" } } },
      { admin: { email: { contains: q.search, mode: "insensitive" } } },
      // Deleted users and failed admin logins keep the email only in metadata.
      { metadata: { path: ["email"], string_contains: q.search.toLowerCase() } },
    ];
  }
  return where;
}

const include = {
  admin: { select: { email: true } },
  user: { select: { id: true, name: true, email: true } },
} as const;

type LogRow = Prisma.AuditLogGetPayload<{ include: typeof include }>;

function serialize(l: LogRow) {
  return {
    id: l.id,
    action: l.action,
    actorType: l.actorType,
    adminEmail: l.admin?.email ?? null,
    user: l.user,
    deviceId: l.deviceId,
    ip: l.ip,
    metadata: l.metadata,
    createdAt: l.createdAt,
  };
}

export type AuditLogItem = ReturnType<typeof serialize>;

export async function listAuditLogs(q: AuditQuery) {
  const where = auditWhere(q);
  const [total, logs] = await prisma.$transaction([
    prisma.auditLog.count({ where }),
    prisma.auditLog.findMany({
      where,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: (q.page - 1) * q.pageSize,
      take: q.pageSize,
      include,
    }),
  ]);
  return {
    items: logs.map(serialize),
    pagination: { page: q.page, pageSize: q.pageSize, total, totalPages: Math.max(1, Math.ceil(total / q.pageSize)) },
  };
}

export async function findAuditLogsForExport(q: AuditQuery, limit: number) {
  const logs = await prisma.auditLog.findMany({
    where: auditWhere(q),
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: limit,
    include,
  });
  return logs.map(serialize);
}
