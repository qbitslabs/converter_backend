import { Prisma, type User, type Device } from "@prisma/client";
import { z } from "zod";
import { prisma } from "../db.js";
import { audit } from "../lib/audit.js";
import { AppError, ErrorCode, notFound } from "../lib/errors.js";
import { maskDeviceIdHash, normaliseEmail } from "../lib/crypto.js";
import { recordManualPayment, serializePayment, transactionIdSchema } from "./payments.js";
import { consumeSignupCode } from "./signupCode.js";
import { createInvoice, deliverInvoice } from "./invoices.js";
import { INCLUDED_DEVICES, isLicenseEligible, ineligibilityReason, parseModuleList, storedModules, type PurchaseGrant } from "./entitlements.js";

export { isLicenseEligible, ineligibilityReason };

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

const MAX_PAYMENT = 10_000_000;
export const MAX_DEVICE_LIMIT = 20;

const deviceLimit = z.number().int().min(1).max(MAX_DEVICE_LIMIT);

const paymentValue = z
  .union([z.number(), z.string().trim().min(1)])
  .transform((v, ctx) => {
    const s = typeof v === "number" ? String(v) : v;
    if (!/^\d+(\.\d{1,2})?$/.test(s)) {
      ctx.addIssue({ code: "custom", message: "Must be a non-negative INR amount with at most 2 decimals" });
      return z.NEVER;
    }
    const n = Number(s);
    if (n > MAX_PAYMENT) {
      ctx.addIssue({ code: "custom", message: `Must not exceed ${MAX_PAYMENT}` });
      return z.NEVER;
    }
    return s;
  });

const profileShape = {
  name: z.string().trim().min(2, "Name is too short").max(120),
  phone: z
    .string()
    .trim()
    .regex(/^\+?[0-9][0-9 -]{6,18}[0-9]$/, "Enter a valid phone number"),
  email: z.email("Enter a valid email address").max(254).transform(normaliseEmail),
  userType: z.enum(["STUDENT", "EMPLOYEE", "BUSINESS"]),
  educationLevel: z.enum(["SCHOOL", "UG", "PG"]).nullish(),
  profession: z.string().trim().max(120).nullish(),
};

type TypeFields = { userType: "STUDENT" | "EMPLOYEE" | "BUSINESS"; educationLevel?: string | null; profession?: string | null };

function refineTypeFields(v: TypeFields, ctx: z.RefinementCtx) {
  const profession = v.profession?.trim() ? v.profession.trim() : null;
  if (v.userType === "STUDENT") {
    if (!v.educationLevel) ctx.addIssue({ code: "custom", path: ["educationLevel"], message: "Education level is required for students" });
    if (profession) ctx.addIssue({ code: "custom", path: ["profession"], message: "Students cannot have a profession" });
  } else if (v.userType === "EMPLOYEE") {
    if (!profession) ctx.addIssue({ code: "custom", path: ["profession"], message: "Profession is required for employees" });
    if (v.educationLevel) ctx.addIssue({ code: "custom", path: ["educationLevel"], message: "Employees cannot have an education level" });
  } else {
    if (v.educationLevel) ctx.addIssue({ code: "custom", path: ["educationLevel"], message: "Business accounts do not have an education level" });
    if (profession) ctx.addIssue({ code: "custom", path: ["profession"], message: "Business accounts do not have a profession" });
  }
}

export const createUserSchema = z
  .object({
    ...profileShape,
    paymentDone: z.boolean().default(false),
    paymentValue: paymentValue.default("0"),
    transactionId: transactionIdSchema.nullish(),
    licenseStatus: z.enum(["ACTIVE", "SUSPENDED", "EXPIRED"]).optional(),
    authorizeUnpaid: z.boolean().default(false),
    maxDevices: deviceLimit.default(INCLUDED_DEVICES),
    modules: z.array(z.enum(["full", "core", "image", "pdf", "document", "media", "music", "video"])).max(8).optional(),
    otp: z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit code from the email"),
  })
  .strict()
  .superRefine(refineTypeFields)
  .superRefine((v, ctx) => {
    if (v.transactionId && !v.paymentDone) {
      ctx.addIssue({ code: "custom", path: ["transactionId"], message: "A transaction ID can only be recorded for a paid user" });
    }
    if (v.modules && !v.paymentDone) {
      ctx.addIssue({ code: "custom", path: ["modules"], message: "Modules can be recorded only for a paid user" });
    }
    if (v.modules && new Set(v.modules).size !== v.modules.length) {
      ctx.addIssue({ code: "custom", path: ["modules"], message: "Each module can be selected only once" });
    }
  });

export const updateUserSchema = z.object({ ...profileShape, maxDevices: deviceLimit.optional() }).strict().superRefine(refineTypeFields);

export const paymentSchema = z
  .object({
    paymentDone: z.boolean(),
    paymentValue,
    transactionId: transactionIdSchema.nullish(),
    note: z.string().trim().max(500).optional(),
  })
  .strict()
  .superRefine((v, ctx) => {
    if (v.transactionId && !v.paymentDone) {
      ctx.addIssue({ code: "custom", path: ["transactionId"], message: "A transaction ID can only be recorded for a paid user" });
    }
  });

export const statusSchema = z
  .object({
    licenseStatus: z.enum(["ACTIVE", "SUSPENDED", "EXPIRED"]),
    authorizeUnpaid: z.boolean().default(false),
    reason: z.string().trim().max(500).optional(),
  })
  .strict();

export const listQuerySchema = z.object({
  search: z.string().trim().max(120).optional(),
  userType: z.enum(["STUDENT", "EMPLOYEE", "BUSINESS"]).optional(),
  payment: z.enum(["paid", "unpaid"]).optional(),
  license: z.enum(["ACTIVE", "SUSPENDED", "EXPIRED"]).optional(),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
  sort: z.enum(["createdAt", "name", "email", "paymentValue"]).default("createdAt"),
  order: z.enum(["asc", "desc"]).default("desc"),
});

export const deleteSchema = z.object({ confirmEmail: z.string().trim().min(1) }).strict();

// ---------------------------------------------------------------------------
// Serialisation
// ---------------------------------------------------------------------------

/** Finds a license by the primary email or the backup email. */
export async function findUserByLoginEmail(email: string) {
  return prisma.user.findFirst({ where: { OR: [{ email }, { backupEmail: email }] } });
}

async function assertEmailAvailable(email: string, exceptUserId?: string) {
  const taken = await prisma.user.findFirst({
    where: {
      OR: [{ email }, { backupEmail: email }],
      ...(exceptUserId ? { id: { not: exceptUserId } } : {}),
    },
    select: { id: true },
  });
  if (taken) throw new AppError(409, ErrorCode.EMAIL_IN_USE, "A user with this email already exists");
}

export function serializeUser(user: User, activeDevices?: number) {
  return {
    id: user.id,
    name: user.name,
    phone: user.phone,
    email: user.email,
    backupEmail: user.backupEmail,
    userType: user.userType,
    educationLevel: user.educationLevel,
    profession: user.profession,
    paymentDone: user.paymentDone,
    paymentValue: user.paymentValue.toFixed(2),
    paymentUpdatedAt: user.paymentUpdatedAt,
    paymentTransactionId: user.paymentTransactionId,
    licenseStatus: user.licenseStatus,
    allowUnpaidActivation: user.allowUnpaidActivation,
    licenseStatusUpdatedAt: user.licenseStatusUpdatedAt,
    licenseEligible: isLicenseEligible(user),
    licenseExpiresAt: user.licenseExpiresAt,
    maxDevices: user.maxDevices,
    extraDevices: user.extraDevices,
    modules: storedModules(user),
    ...(activeDevices !== undefined ? { activeDevices } : {}),
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
  };
}


export function serializeDevice(d: Device) {
  return {
    id: d.id,
    deviceName: d.deviceName,
    maskedDeviceId: maskDeviceIdHash(d.deviceIdHash),
    platform: d.platform,
    status: d.status,
    keyAlgorithm: d.keyAlgorithm,
    activatedAt: d.activatedAt,
    lastSeenAt: d.lastSeenAt,
    loggedOutAt: d.loggedOutAt,
    revokedAt: d.revokedAt,
    revokeReason: d.revokeReason,
    replacedById: d.replacedById,
    createdAt: d.createdAt,
  };
}

const activeDeviceCount = { _count: { select: { devices: { where: { status: "ACTIVE" as const } } } } };

// ---------------------------------------------------------------------------
// Queries
// ---------------------------------------------------------------------------

export async function listUsers(q: z.infer<typeof listQuerySchema>) {
  const where = userWhere(q);

  const [total, users] = await prisma.$transaction([
    prisma.user.count({ where }),
    prisma.user.findMany({
      where,
      orderBy: [{ [q.sort]: q.order }, { id: "asc" }],
      skip: (q.page - 1) * q.pageSize,
      take: q.pageSize,
      include: activeDeviceCount,
    }),
  ]);

  return {
    items: users.map((u) => serializeUser(u, u._count.devices)),
    pagination: { page: q.page, pageSize: q.pageSize, total, totalPages: Math.max(1, Math.ceil(total / q.pageSize)) },
  };
}

/** All users matching the list filters (no paging), for exports. */
export async function findUsersForExport(q: z.infer<typeof listQuerySchema>, limit: number) {
  const users = await prisma.user.findMany({
    where: userWhere(q),
    orderBy: [{ [q.sort]: q.order }, { id: "asc" }],
    take: limit,
    include: activeDeviceCount,
  });
  return users.map((u) => serializeUser(u, u._count.devices));
}

function userWhere(q: z.infer<typeof listQuerySchema>): Prisma.UserWhereInput {
  const where: Prisma.UserWhereInput = {};
  if (q.search) {
    const digits = q.search.replace(/[^\d+]/g, "");
    where.OR = [
      { name: { contains: q.search, mode: "insensitive" } },
      { email: { contains: q.search, mode: "insensitive" } },
      { backupEmail: { contains: q.search, mode: "insensitive" } },
      { phone: { contains: q.search } },
      ...(digits.length >= 3 && digits !== q.search ? [{ phone: { contains: digits } }] : []),
    ];
  }
  if (q.userType) where.userType = q.userType;
  if (q.payment) where.paymentDone = q.payment === "paid";
  if (q.license) where.licenseStatus = q.license;
  return where;
}

export async function getStats() {
  const [totalUsers, students, employees, businesses, paidUsers, activeLicenses, suspendedLicenses, collected, activeDevices] =
    await prisma.$transaction([
      prisma.user.count(),
      prisma.user.count({ where: { userType: "STUDENT" } }),
      prisma.user.count({ where: { userType: "EMPLOYEE" } }),
      prisma.user.count({ where: { userType: "BUSINESS" } }),
      prisma.user.count({ where: { paymentDone: true } }),
      prisma.user.count({ where: { licenseStatus: "ACTIVE" } }),
      prisma.user.count({ where: { licenseStatus: "SUSPENDED" } }),
      prisma.user.aggregate({ _sum: { paymentValue: true }, where: { paymentDone: true } }),
      prisma.device.count({ where: { status: "ACTIVE" } }),
    ]);
  return {
    totalUsers,
    students,
    employees,
    businesses,
    paidUsers,
    unpaidUsers: totalUsers - paidUsers,
    activeLicenses,
    suspendedLicenses,
    totalPaymentCollected: (collected._sum.paymentValue ?? new Prisma.Decimal(0)).toFixed(2),
    activeDevices,
  };
}

export async function getUserDetails(id: string) {
  const user = await prisma.user.findUnique({
    where: { id },
    include: {
      devices: { orderBy: [{ status: "asc" }, { lastSeenAt: "desc" }] },
      auditLogs: { orderBy: { createdAt: "desc" }, take: 50, include: { admin: { select: { email: true } } } },
      payments: { orderBy: { paidAt: "desc" }, take: 50, include: { admin: { select: { email: true } } } },
    },
  });
  if (!user) throw notFound("User not found");
  const activeDevices = user.devices.filter((d) => d.status === "ACTIVE").length;
  return {
    user: serializeUser(user, activeDevices),
    devices: user.devices.map(serializeDevice),
    payments: user.payments.map((p) => serializePayment(p)),
    activity: user.auditLogs.map((a) => ({
      id: a.id,
      action: a.action,
      actorType: a.actorType,
      adminEmail: a.admin?.email ?? null,
      deviceId: a.deviceId,
      ip: a.ip,
      metadata: a.metadata,
      createdAt: a.createdAt,
    })),
  };
}

export async function getUserDevices(id: string) {
  const user = await prisma.user.findUnique({ where: { id }, select: { id: true, maxDevices: true } });
  if (!user) throw notFound("User not found");
  const devices = await prisma.device.findMany({
    where: { userId: id },
    orderBy: [{ status: "asc" }, { lastSeenAt: "desc" }],
  });
  return {
    activeDevices: devices.filter((d) => d.status === "ACTIVE").length,
    maxDevices: user.maxDevices,
    devices: devices.map(serializeDevice),
  };
}

// ---------------------------------------------------------------------------
// Mutations
// ---------------------------------------------------------------------------

function typeFields(input: TypeFields) {
  if (input.userType === "STUDENT") return { educationLevel: input.educationLevel as "SCHOOL" | "UG" | "PG", profession: null };
  if (input.userType === "EMPLOYEE") return { educationLevel: null, profession: input.profession!.trim() };
  return { educationLevel: null, profession: null };
}

function rethrowUniqueEmail(err: unknown): never {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
    throw new AppError(409, ErrorCode.EMAIL_IN_USE, "A user with this email already exists");
  }
  throw err;
}

function createPurchaseGrant(input: z.infer<typeof createUserSchema>): PurchaseGrant {
  const extraDevices = Math.max(0, input.maxDevices - INCLUDED_DEVICES);
  if (!input.paymentDone) {
    return { core: false, image: false, pdf: false, document: false, music: false, video: false, extraDevices: 0 };
  }
  const flags = input.modules
    ? parseModuleList(input.modules)
    : { core: true, image: true, pdf: true, document: true, music: false, video: false };
  if (!flags.image && !flags.pdf && !flags.document && !flags.music && !flags.video) {
    throw new AppError(409, ErrorCode.CONFLICT, "A paid license needs at least one of Image, PDF, Document, Music, or Video");
  }
  return { ...flags, extraDevices };
}

export async function createUser(input: z.infer<typeof createUserSchema>, adminId: string, ip: string | null) {
  await assertEmailAvailable(input.email);
  const licenseStatus = input.licenseStatus ?? (input.paymentDone ? "ACTIVE" : "SUSPENDED");
  if (licenseStatus === "ACTIVE" && !input.paymentDone && !input.authorizeUnpaid) {
    throw new AppError(409, ErrorCode.PAYMENT_REQUIRED, "Unpaid users cannot be activated without explicit authorisation");
  }
  const grant = createPurchaseGrant(input);
  const now = new Date();
  let invoiceId: string | null = null;
  let created: Awaited<ReturnType<typeof serializeUser>>;
  try {
    created = await prisma.$transaction(async (tx) => {
      await consumeSignupCode(tx, input.email, input.otp, adminId, ip);
      const user = await tx.user.create({
        data: {
          name: input.name,
          phone: input.phone,
          email: input.email,
          userType: input.userType,
          ...typeFields(input),
          paymentDone: input.paymentDone,
          paymentValue: new Prisma.Decimal(input.paymentValue),
          paymentUpdatedAt: now,
          paymentTransactionId: input.paymentDone ? (input.transactionId ?? null) : null,
          licenseStatus,
          allowUnpaidActivation: licenseStatus === "ACTIVE" && !input.paymentDone && input.authorizeUnpaid,
          licenseStatusUpdatedAt: now,
          maxDevices: input.maxDevices,
          extraDevices: Math.max(0, input.maxDevices - INCLUDED_DEVICES),
          moduleCore: grant.core,
          moduleImage: grant.image,
          modulePdf: grant.pdf,
          moduleDocument: grant.document,
          moduleMusic: grant.music,
          moduleVideo: grant.video,
        },
      });
      if (input.paymentDone) {
        const payment = await recordManualPayment(tx, {
          userId: user.id,
          email: user.email,
          amount: user.paymentValue,
          transactionId: input.transactionId ?? null,
          note: "Recorded when the user was created",
          adminId,
        });
        await tx.payment.update({
          where: { id: payment.id },
          data: {
            grantCore: grant.image && grant.pdf && grant.document,
            grantImage: grant.image,
            grantPdf: grant.pdf,
            grantDocument: grant.document,
            grantMusic: grant.music,
            grantVideo: grant.video,
            extraDevices: grant.extraDevices,
          },
        });
        invoiceId = await createInvoice(tx, payment.id);
      }
      await audit(
        {
          action: "USER_CREATED",
          actorType: "ADMIN",
          adminId,
          userId: user.id,
          ip,
          metadata: {
            email: user.email,
            userType: user.userType,
            paymentDone: user.paymentDone,
            paymentValue: user.paymentValue.toFixed(2),
            ...(user.paymentTransactionId ? { transactionId: user.paymentTransactionId } : {}),
            licenseStatus: user.licenseStatus,
            allowUnpaidActivation: user.allowUnpaidActivation,
            maxDevices: user.maxDevices,
          },
        },
        tx,
      );
      return serializeUser(user, 0);
    });
  } catch (err) {
    rethrowUniqueEmail(err);
  }
  await deliverInvoice(invoiceId);
  return created;
}

/**
 * Public sign-up from the website form. Payment and license fields are not accepted:
 * the customer always starts unpaid and suspended until an admin records payment.
 */
export const registerSchema = z
  .object({
    ...profileShape,
    // Honeypot: hidden in the form, so only bots fill it.
    website: z.string().max(200).optional(),
  })
  .strict()
  .superRefine(refineTypeFields);

export async function registerUser(input: z.infer<typeof registerSchema>, ip: string | null) {
  await assertEmailAvailable(input.email);
  const now = new Date();
  try {
    return await prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          name: input.name,
          phone: input.phone,
          email: input.email,
          userType: input.userType,
          ...typeFields(input),
          paymentDone: false,
          paymentValue: new Prisma.Decimal(0),
          paymentUpdatedAt: now,
          licenseStatus: "SUSPENDED",
          allowUnpaidActivation: false,
          licenseStatusUpdatedAt: now,
        },
      });
      await audit(
        {
          action: "USER_CREATED",
          actorType: "CUSTOMER",
          userId: user.id,
          ip,
          metadata: { email: user.email, userType: user.userType, source: "public_form" },
        },
        tx,
      );
      return { name: user.name, email: user.email, userType: user.userType, status: "PENDING_PAYMENT" as const };
    });
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
      throw new AppError(409, ErrorCode.EMAIL_IN_USE, "This email is already registered. Please contact support if you need help.");
    }
    throw err;
  }
}

export async function updateUser(id: string, input: z.infer<typeof updateUserSchema>, adminId: string, ip: string | null) {
  const existing = await prisma.user.findUnique({ where: { id } });
  if (!existing) throw notFound("User not found");
  if (input.email !== existing.email) await assertEmailAvailable(input.email, id);
  if (existing.backupEmail && input.email === existing.backupEmail) {
    throw new AppError(409, ErrorCode.EMAIL_IN_USE, "The license email cannot be the same as the backup email");
  }
  if (input.maxDevices !== undefined && input.maxDevices < existing.maxDevices) {
    const active = await prisma.device.count({ where: { userId: id, status: "ACTIVE" } });
    if (active > input.maxDevices) {
      throw new AppError(
        409,
        ErrorCode.USER_HAS_ACTIVE_DEVICES,
        `This account already has ${active} active device${active === 1 ? "" : "s"}. Revoke one before lowering the limit.`,
        { activeDevices: active, maxDevices: input.maxDevices },
      );
    }
  }
  const data = {
    name: input.name,
    phone: input.phone,
    email: input.email,
    userType: input.userType,
    ...(input.maxDevices !== undefined
      ? { maxDevices: input.maxDevices, extraDevices: Math.max(0, input.maxDevices - INCLUDED_DEVICES) }
      : {}),
    ...typeFields(input),
  };
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  for (const [k, v] of Object.entries(data)) {
    const before = existing[k as keyof User];
    if (before !== v) changes[k] = { from: before, to: v };
  }
  try {
    return await prisma.$transaction(async (tx) => {
      const user = await tx.user.update({ where: { id }, data });
      if (Object.keys(changes).length) {
        await audit({ action: "USER_UPDATED", actorType: "ADMIN", adminId, userId: id, ip, metadata: { changes } as Prisma.InputJsonValue }, tx);
      }
      const activeDevices = await tx.device.count({ where: { userId: id, status: "ACTIVE" } });
      return serializeUser(user, activeDevices);
    });
  } catch (err) {
    rethrowUniqueEmail(err);
  }
}

export async function updatePayment(id: string, input: z.infer<typeof paymentSchema>, adminId: string, ip: string | null) {
  let invoiceId: string | null = null;
  const user = await prisma.$transaction(async (tx) => {
    const existing = await tx.user.findUnique({ where: { id } });
    if (!existing) throw notFound("User not found");
    const newValue = new Prisma.Decimal(input.paymentValue);
    const transactionId = input.transactionId ?? null;

    // A payment row is recorded when the user becomes paid, or when a new transaction ID is entered.
    const newTransaction = transactionId !== null && transactionId !== existing.paymentTransactionId;
    if (input.paymentDone && (!existing.paymentDone || newTransaction)) {
      const amount = existing.paymentDone ? Prisma.Decimal.max(0, newValue.sub(existing.paymentValue)) : newValue;
      const payment = await recordManualPayment(tx, { userId: id, email: existing.email, amount, transactionId, note: input.note, adminId });
      await tx.payment.update({
        where: { id: payment.id },
        data: {
          grantCore: !existing.moduleImage || !existing.modulePdf || !existing.moduleDocument,
          grantImage: !existing.moduleImage,
          grantPdf: !existing.modulePdf,
          grantDocument: !existing.moduleDocument,
          extraDevices: 0,
        },
      });
      invoiceId = await createInvoice(tx, payment.id);
    }

    const user = await tx.user.update({
      where: { id },
      data: {
        paymentDone: input.paymentDone,
        paymentValue: newValue,
        paymentUpdatedAt: new Date(),
        paymentTransactionId: input.paymentDone ? (transactionId ?? existing.paymentTransactionId) : null,
        // Once paid, the unpaid override is no longer needed.
        ...(input.paymentDone
          ? { allowUnpaidActivation: false, moduleCore: true, moduleImage: true, modulePdf: true, moduleDocument: true }
          : { moduleCore: false, moduleImage: false, modulePdf: false, moduleDocument: false, moduleMusic: false, moduleVideo: false }),
      },
    });
    await audit(
      {
        action: "PAYMENT_UPDATED",
        actorType: "ADMIN",
        adminId,
        userId: id,
        ip,
        metadata: {
          from: { paymentDone: existing.paymentDone, paymentValue: existing.paymentValue.toFixed(2) },
          to: { paymentDone: user.paymentDone, paymentValue: user.paymentValue.toFixed(2) },
          ...(transactionId ? { transactionId } : {}),
          ...(input.note ? { note: input.note } : {}),
        },
      },
      tx,
    );
    const activeDevices = await tx.device.count({ where: { userId: id, status: "ACTIVE" } });
    return serializeUser(user, activeDevices);
  });
  await deliverInvoice(invoiceId);
  return user;
}

export async function updateLicenseStatus(id: string, input: z.infer<typeof statusSchema>, adminId: string, ip: string | null) {
  return prisma.$transaction(async (tx) => {
    const existing = await tx.user.findUnique({ where: { id } });
    if (!existing) throw notFound("User not found");

    const activating = input.licenseStatus === "ACTIVE";
    if (activating && !existing.paymentDone && !input.authorizeUnpaid) {
      throw new AppError(
        409,
        ErrorCode.PAYMENT_REQUIRED,
        "Payment is pending. Set authorizeUnpaid to true to explicitly activate an unpaid license.",
      );
    }

    const user = await tx.user.update({
      where: { id },
      data: {
        licenseStatus: input.licenseStatus,
        licenseStatusUpdatedAt: new Date(),
        // Unpaid overrides are scoped to a single explicit activation.
        allowUnpaidActivation: activating && !existing.paymentDone ? true : false,
      },
    });

    const action =
      input.licenseStatus === "ACTIVE" ? "LICENSE_ACTIVATED" : input.licenseStatus === "SUSPENDED" ? "LICENSE_SUSPENDED" : "LICENSE_EXPIRED";
    await audit(
      {
        action,
        actorType: "ADMIN",
        adminId,
        userId: id,
        ip,
        metadata: {
          from: existing.licenseStatus,
          to: user.licenseStatus,
          unpaidOverride: user.allowUnpaidActivation,
          ...(input.reason ? { reason: input.reason } : {}),
        },
      },
      tx,
    );
    const activeDevices = await tx.device.count({ where: { userId: id, status: "ACTIVE" } });
    return serializeUser(user, activeDevices);
  });
}

/**
 * Safe deletion: the admin must re-type the user's email, and users with ACTIVE
 * devices must have them revoked first. Audit history is retained (userId is
 * nulled by the FK, a snapshot is kept in metadata).
 */
export async function deleteUser(id: string, input: z.infer<typeof deleteSchema>, adminId: string, ip: string | null) {
  await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${id}::uuid FOR UPDATE`;
    const user = await tx.user.findUnique({ where: { id } });
    if (!user) throw notFound("User not found");
    if (normaliseEmail(input.confirmEmail) !== user.email) {
      throw new AppError(400, ErrorCode.VALIDATION_ERROR, "Confirmation email does not match the user's email");
    }
    const active = await tx.device.count({ where: { userId: id, status: "ACTIVE" } });
    if (active > 0) {
      throw new AppError(409, ErrorCode.USER_HAS_ACTIVE_DEVICES, `Revoke the user's ${active} active device(s) before deleting`, {
        activeDevices: active,
      });
    }
    await audit(
      {
        action: "USER_DELETED",
        actorType: "ADMIN",
        adminId,
        userId: id,
        ip,
        metadata: {
          deletedUserId: id,
          name: user.name,
          email: user.email,
          paymentDone: user.paymentDone,
          paymentValue: user.paymentValue.toFixed(2),
        },
      },
      tx,
    );
    await tx.user.delete({ where: { id } });
  });
}

export const modulesSchema = z
  .object({
    core: z.boolean().optional(),
    image: z.boolean().optional(),
    pdf: z.boolean().optional(),
    document: z.boolean().optional(),
    music: z.boolean(),
    video: z.boolean(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.core === undefined && value.image === undefined && value.pdf === undefined && value.document === undefined) {
      ctx.addIssue({ code: "custom", path: ["core"], message: "Provide Core or at least one of Image, PDF, or Document" });
    }
  });

/** Admin removal or restoration of purchased modules. Takes effect on the next license check. */
export async function updateModules(id: string, input: z.infer<typeof modulesSchema>, adminId: string, ip: string | null) {
  return prisma.$transaction(async (tx) => {
    const existing = await tx.user.findUnique({ where: { id } });
    if (!existing) throw notFound("User not found");
    const suiteFlagsProvided = input.image !== undefined || input.pdf !== undefined || input.document !== undefined;
    const image = suiteFlagsProvided ? (input.image ?? existing.moduleImage) : (input.core ?? existing.moduleCore);
    const pdf = suiteFlagsProvided ? (input.pdf ?? existing.modulePdf) : (input.core ?? existing.moduleCore);
    const document = suiteFlagsProvided ? (input.document ?? existing.moduleDocument) : (input.core ?? existing.moduleCore);
    const core = image || pdf || document;
    const user = await tx.user.update({
      where: { id },
      data: {
        moduleImage: image,
        modulePdf: pdf,
        moduleDocument: document,
        moduleCore: core,
        moduleMusic: input.music,
        moduleVideo: input.video,
      },
    });
    await audit(
      {
        action: "USER_UPDATED",
        actorType: "ADMIN",
        adminId,
        userId: id,
        ip,
        metadata: {
          modules: {
            from: storedModules(existing),
            to: storedModules(user),
          },
        },
      },
      tx,
    );
    const activeDevices = await tx.device.count({ where: { userId: id, status: "ACTIVE" } });
    return serializeUser(user, activeDevices);
  });
}

export const backupEmailSchema = z
  .object({
    backupEmail: z.union([z.email("Enter a valid email address").max(254).transform(normaliseEmail), z.null()]),
    otp: z.string().trim().regex(/^\d{6}$/, "Enter the 6-digit code from the email").optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.backupEmail && !value.otp) {
      ctx.addIssue({ code: "custom", path: ["otp"], message: "Enter the 6-digit code emailed to the backup address" });
    }
  });

/** Add, change, or clear the backup email used for Electron sign-in and recovery. */
export async function updateBackupEmail(id: string, input: z.infer<typeof backupEmailSchema>, adminId: string, ip: string | null) {
  const existing = await prisma.user.findUnique({ where: { id } });
  if (!existing) throw notFound("User not found");
  const backupEmail = input.backupEmail;
  if (backupEmail) {
    if (backupEmail === existing.email) {
      throw new AppError(409, ErrorCode.EMAIL_IN_USE, "The backup email must be different from the license email");
    }
    await assertEmailAvailable(backupEmail, id);
  }
  if (backupEmail === existing.backupEmail) {
    const activeDevices = await prisma.device.count({ where: { userId: id, status: "ACTIVE" } });
    return serializeUser(existing, activeDevices);
  }
  try {
    return await prisma.$transaction(async (tx) => {
      if (backupEmail) await consumeSignupCode(tx, backupEmail, input.otp!, adminId, ip, "BACKUP_EMAIL");
      const user = await tx.user.update({ where: { id }, data: { backupEmail } });
      await audit(
        {
          action: "USER_UPDATED",
          actorType: "ADMIN",
          adminId,
          userId: id,
          ip,
          metadata: { changes: { backupEmail: { from: existing.backupEmail, to: backupEmail } } },
        },
        tx,
      );
      const activeDevices = await tx.device.count({ where: { userId: id, status: "ACTIVE" } });
      return serializeUser(user, activeDevices);
    });
  } catch (err) {
    rethrowUniqueEmail(err);
  }
}
