import type { AuditAction, ActorType, Prisma } from "@prisma/client";
import { prisma, type Tx } from "../db.js";

export interface AuditEntry {
  action: AuditAction;
  actorType: ActorType;
  adminId?: string | null;
  userId?: string | null;
  deviceId?: string | null;
  ip?: string | null;
  metadata?: Prisma.InputJsonValue;
}

/** Audit metadata must never contain OTPs, tokens, password hashes or private keys. */
export async function audit(entry: AuditEntry, tx: Tx | typeof prisma = prisma): Promise<void> {
  await tx.auditLog.create({
    data: {
      action: entry.action,
      actorType: entry.actorType,
      adminId: entry.adminId ?? null,
      userId: entry.userId ?? null,
      deviceId: entry.deviceId ?? null,
      ip: entry.ip ?? null,
      metadata: entry.metadata,
    },
  });
}
