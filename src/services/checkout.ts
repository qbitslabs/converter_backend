import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import { z } from "zod";
import type { User } from "@prisma/client";
import { config } from "../config.js";
import { prisma } from "../db.js";
import { audit } from "../lib/audit.js";
import { normaliseEmail } from "../lib/crypto.js";
import { AppError, ErrorCode, notFound } from "../lib/errors.js";
import { requestOtp, requestOtpSchema, verifyOtp, verifyOtpSchema } from "./otp.js";
import { findUserByLoginEmail } from "./users.js";
import {
  CATALOG,
  INCLUDED_DEVICES,
  MAX_DEVICE_LIMIT,
  catalogPayload,
  effectiveModules,
  emptyModules,
  grantFromModules,
  licenseSnapshot,
  ownsCoreSuite,
  parseModuleList,
  purchaseAmount,
  selectionAmount,
  storedModules,
  type PurchaseGrant,
} from "./entitlements.js";

const phone = z
  .string()
  .trim()
  .regex(/^\+?[0-9][0-9\s-]{6,18}[0-9]$/, "Enter a valid phone number");

export const checkoutSchema = z
  .object({
    name: z.string().trim().min(2).max(120),
    phone,
    email: z.email().max(254).transform(normaliseEmail),
    modules: z.array(z.enum(["full", "core", "image", "pdf", "document", "media", "music", "video"])).max(8).default([]),
    extraDevices: z.number().int().min(0).max(MAX_DEVICE_LIMIT - INCLUDED_DEVICES).default(0),
  })
  .strict()
  .superRefine((value, ctx) => {
    const unique = new Set(value.modules);
    if (unique.size !== value.modules.length) {
      ctx.addIssue({ code: "custom", path: ["modules"], message: "Each module can be purchased only once in a checkout" });
    }
    if (unique.size === 0 && value.extraDevices === 0) {
      ctx.addIssue({ code: "custom", path: ["modules"], message: "Choose at least one product or extra device" });
    }
  });

export const accountTokenSchema = z.object({ accountToken: z.string().min(20).max(2048) }).strict();

interface AccountClaims {
  sub: string;
  purpose: "ACCOUNT";
}

function wantedGrant(input: z.infer<typeof checkoutSchema>): PurchaseGrant {
  return grantFromModules(parseModuleList(input.modules), input.extraDevices);
}

function newlyGranted(user: User | null, wanted: PurchaseGrant): PurchaseGrant {
  return {
    core: false,
    image: wanted.image && !user?.moduleImage,
    pdf: wanted.pdf && !user?.modulePdf,
    document: wanted.document && !user?.moduleDocument,
    music: wanted.music && !user?.moduleMusic,
    video: wanted.video && !user?.moduleVideo,
    extraDevices: wanted.extraDevices,
  };
}

function assertPurchaseAllowed(user: User | null, wanted: PurchaseGrant, grant: PurchaseGrant) {
  const hasCore = Boolean(user && ownsCoreSuite(user)) || grant.image || grant.pdf || grant.document;
  if (wanted.extraDevices > 0 && !hasCore) {
    throw new AppError(409, ErrorCode.CONFLICT, "Extra devices can be bought only when a Core suite is active");
  }
  if (user?.moduleMusic && wanted.music) {
    throw new AppError(409, ErrorCode.CONFLICT, "Music Suite is already active on this license");
  }
  if (user?.moduleVideo && wanted.video) {
    throw new AppError(409, ErrorCode.CONFLICT, "Video Suite is already active on this license");
  }
  if (!grant.image && !grant.pdf && !grant.document && !grant.music && !grant.video && grant.extraDevices === 0) {
    throw new AppError(409, ErrorCode.CONFLICT, "Those products are already active on this license");
  }
  const nextDevices = (user?.maxDevices ?? INCLUDED_DEVICES) + grant.extraDevices;
  if (nextDevices > MAX_DEVICE_LIMIT) {
    throw new AppError(409, ErrorCode.CONFLICT, `A license can have at most ${MAX_DEVICE_LIMIT} devices`);
  }
}

async function createRazorpayOrder(amountPaise: number, receipt: string, notes: Record<string, string>) {
  if (config.isTest || (!config.razorpay.keyId && !config.razorpay.keySecret && !config.isProduction)) {
    return { id: `order_test_${crypto.randomBytes(8).toString("hex")}`, amount: amountPaise, currency: "INR" };
  }
  if (!config.razorpay.keyId || !config.razorpay.keySecret) {
    throw new AppError(503, ErrorCode.WEBHOOK_NOT_CONFIGURED, "Online checkout is not configured");
  }
  const auth = Buffer.from(`${config.razorpay.keyId}:${config.razorpay.keySecret}`).toString("base64");
  const res = await fetch("https://api.razorpay.com/v1/orders", {
    method: "POST",
    headers: { Authorization: `Basic ${auth}`, "Content-Type": "application/json" },
    body: JSON.stringify({ amount: amountPaise, currency: "INR", receipt, notes }),
  });
  const body = (await res.json().catch(() => null)) as { id?: string; amount?: number; currency?: string; error?: { description?: string } } | null;
  if (!res.ok || !body?.id) {
    throw new AppError(502, ErrorCode.INTERNAL_ERROR, body?.error?.description || "Could not start checkout");
  }
  return { id: body.id, amount: body.amount ?? amountPaise, currency: body.currency ?? "INR" };
}

export function getCatalog() {
  return {
    ...catalogPayload(),
    checkoutEnabled: Boolean(config.razorpay.keyId && config.razorpay.keySecret) || config.isTest || !config.isProduction,
  };
}

export async function startCheckout(input: z.infer<typeof checkoutSchema>, ip: string | null) {
  const wanted = wantedGrant(input);
  const existing = await findUserByLoginEmail(input.email);
  const grant = newlyGranted(existing, wanted);
  grant.core = grant.image || grant.pdf || grant.document;
  assertPurchaseAllowed(existing, wanted, grant);
  const ownsAnything = Boolean(existing && (existing.moduleImage || existing.modulePdf || existing.moduleDocument || existing.moduleMusic || existing.moduleVideo));
  const amount = ownsAnything ? purchaseAmount(grant) : selectionAmount(input.modules, input.extraDevices);
  if (amount.lte(0)) throw new AppError(400, ErrorCode.VALIDATION_ERROR, "Checkout amount must be greater than zero");

  const user =
    existing ??
    (await prisma.user.create({
      data: {
        name: input.name,
        phone: input.phone,
        email: input.email,
        userType: "BUSINESS",
        paymentDone: false,
        licenseStatus: "SUSPENDED",
        maxDevices: INCLUDED_DEVICES,
      },
    }));

  if (!existing) {
    await audit({
      action: "USER_CREATED",
      actorType: "CUSTOMER",
      userId: user.id,
      ip,
      metadata: { source: "website_checkout", email: user.email },
    });
  }

  const order = await prisma.checkoutOrder.create({
    data: {
      userId: user.id,
      email: user.email,
      name: input.name,
      phone: input.phone,
      grantCore: grant.core,
      grantImage: grant.image,
      grantPdf: grant.pdf,
      grantDocument: grant.document,
      grantMusic: grant.music,
      grantVideo: grant.video,
      extraDevices: grant.extraDevices,
      amount,
    },
  });

  const amountPaise = amount.mul(100).toNumber();
  const razorpay = await createRazorpayOrder(amountPaise, order.id.replace(/-/g, "").slice(0, 40), {
    checkout_order_id: order.id,
    user_id: user.id,
    email: user.email,
    modules: [
      grant.image ? "image" : "",
      grant.pdf ? "pdf" : "",
      grant.document ? "document" : "",
      grant.music ? "music" : "",
      grant.video ? "video" : "",
    ]
      .filter(Boolean)
      .join(","),
    extra_devices: String(grant.extraDevices),
  });

  const saved = await prisma.checkoutOrder.update({
    where: { id: order.id },
    data: { razorpayOrderId: razorpay.id },
  });

  return {
    checkoutOrderId: saved.id,
    razorpayOrderId: saved.razorpayOrderId,
    amount: saved.amount.toFixed(2),
    amountPaise,
    currency: saved.currency,
    keyId: config.razorpay.keyId || null,
    email: saved.email,
    name: saved.name,
    modules: {
      core: saved.grantCore,
      image: saved.grantImage,
      pdf: saved.grantPdf,
      document: saved.grantDocument,
      music: saved.grantMusic,
      video: saved.grantVideo,
    },
    extraDevices: saved.extraDevices,
    products: {
      core: grant.image && grant.pdf && grant.document ? CATALOG.core : null,
      image: grant.image && !(grant.pdf && grant.document) ? CATALOG.image : null,
      pdf: grant.pdf && !(grant.image && grant.document) ? CATALOG.pdf : null,
      document: grant.document && !(grant.image && grant.pdf) ? CATALOG.document : null,
      music: grant.music ? CATALOG.music : null,
      video: grant.video ? CATALOG.video : null,
    },
  };
}

export async function getCheckoutOrder(id: string) {
  const order = await prisma.checkoutOrder.findUnique({ where: { id } });
  if (!order) throw notFound("Checkout order not found");
  const user = order.userId ? await prisma.user.findUnique({ where: { id: order.userId } }) : null;
  return {
    checkoutOrderId: order.id,
    status: order.status,
    email: order.email,
    amount: order.amount.toFixed(2),
    modules: user ? storedModules(user) : emptyModules(),
    extraDevices: user?.extraDevices ?? 0,
    maxDevices: user?.maxDevices ?? INCLUDED_DEVICES,
    license: user ? licenseSnapshot(user) : null,
  };
}

export async function requestAccountOtp(input: z.infer<typeof requestOtpSchema>, ip: string | null) {
  return requestOtp({ ...input, purpose: "LOGIN" }, ip);
}

function signAccountToken(userId: string) {
  return jwt.sign({ purpose: "ACCOUNT" }, config.secrets.licenseToken, {
    subject: userId,
    expiresIn: 60 * 60,
    jwtid: crypto.randomUUID(),
  });
}

export function verifyAccountToken(token: string): string {
  try {
    const payload = jwt.verify(token, config.secrets.licenseToken) as AccountClaims & { sub?: string };
    if (payload.purpose !== "ACCOUNT" || !payload.sub) throw new Error("invalid");
    return payload.sub;
  } catch {
    throw new AppError(401, ErrorCode.UNAUTHORIZED, "Sign in again to view this account");
  }
}

export async function verifyAccountOtp(input: z.infer<typeof verifyOtpSchema>, ip: string | null) {
  const user = await findUserByLoginEmail(input.email);
  if (!user) {
    throw new AppError(404, ErrorCode.LICENSE_NOT_REGISTERED, "No license is registered for this email");
  }

  // Unpaid website accounts still need to open the account page after checkout starts.
  try {
    await verifyOtp(input, ip);
  } catch (err) {
    if (!(err instanceof AppError) || err.code !== ErrorCode.LICENSE_INACTIVE) throw err;
  }

  const fresh = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
  const devices = await prisma.device.findMany({
    where: { userId: fresh.id, status: { in: ["ACTIVE", "LOGGED_OUT"] } },
    orderBy: { lastSeenAt: "desc" },
  });
  return {
    accountToken: signAccountToken(fresh.id),
    expiresInSeconds: 3600,
    account: serializeAccount(fresh, devices),
  };
}

export async function getAccount(userId: string) {
  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw new AppError(401, ErrorCode.UNAUTHORIZED, "Sign in again to view this account");
  const devices = await prisma.device.findMany({
    where: { userId: user.id, status: { in: ["ACTIVE", "LOGGED_OUT"] } },
    orderBy: { lastSeenAt: "desc" },
  });
  return serializeAccount(user, devices);
}

function serializeAccount(
  user: User,
  devices: Array<{ id: string; deviceName: string; platform: string; status: string; lastSeenAt: Date; activatedAt: Date }>,
) {
  const modules = storedModules(user);
  const activeLicense = user.licenseStatus === "ACTIVE";
  return {
    name: user.name,
    email: user.email,
    license: licenseSnapshot(user),
    modules,
    effectiveModules: effectiveModules(user),
    extraDevices: user.extraDevices,
    devices: {
      active: devices.filter((d) => d.status === "ACTIVE").length,
      max: user.maxDevices,
      included: INCLUDED_DEVICES,
      items: devices.map((d) => ({
        id: d.id,
        deviceName: d.deviceName,
        platform: d.platform,
        status: d.status,
        lastSeenAt: d.lastSeenAt,
        activatedAt: d.activatedAt,
      })),
    },
    available: {
      core: !modules.image || !modules.pdf || !modules.document,
      image: !modules.image,
      pdf: !modules.pdf,
      document: !modules.document,
      music: !modules.music && activeLicense,
      video: !modules.video && activeLicense,
      extraDevice: modules.core && user.maxDevices < MAX_DEVICE_LIMIT,
    },
  };
}

export { requestOtpSchema, verifyOtpSchema };
