import { LicenseStatus, Prisma, type User } from "@prisma/client";
import type { Tx } from "../db.js";

export const INCLUDED_DEVICES = 1;
export const MAX_DEVICE_LIMIT = 20;
export const SUITE_AMOUNT = 1500;
export const CORE_BUNDLE_AMOUNT = 3999;
export const MEDIA_BUNDLE_AMOUNT = 2499;
export const FULL_PACK_AMOUNT = 6499;

export const CATALOG = {
  full: { id: "full" as const, name: "Full pack", amount: FULL_PACK_AMOUNT, detail: "Core, Music, and Video. One-time lifetime access." },
  core: { id: "core" as const, name: "Core bundle", amount: CORE_BUNDLE_AMOUNT, detail: "Image Suite, PDF Suite, and Document Suite. One-time lifetime access." },
  image: { id: "image" as const, name: "Image Suite", amount: SUITE_AMOUNT, detail: "Image conversion suite. One-time lifetime access." },
  pdf: { id: "pdf" as const, name: "PDF Suite", amount: SUITE_AMOUNT, detail: "PDF conversion suite. One-time lifetime access." },
  document: { id: "document" as const, name: "Document Suite", amount: SUITE_AMOUNT, detail: "Document conversion suite. One-time lifetime access." },
  media: { id: "media" as const, name: "Music & Video bundle", amount: MEDIA_BUNDLE_AMOUNT, detail: "Music Suite and Video Suite together. One-time lifetime access." },
  music: { id: "music" as const, name: "Music Suite", amount: SUITE_AMOUNT, detail: "Audio conversion add-on. One-time lifetime access." },
  video: { id: "video" as const, name: "Video Suite", amount: SUITE_AMOUNT, detail: "Video conversion add-on. One-time lifetime access." },
  extraDevice: { id: "device" as const, name: "Extra device", amount: 500, detail: "Adds one device beyond the included device. One-time." },
};

export type ModuleFlags = {
  core: boolean;
  image: boolean;
  pdf: boolean;
  document: boolean;
  music: boolean;
  video: boolean;
};

export interface PurchaseGrant {
  core: boolean;
  image: boolean;
  pdf: boolean;
  document: boolean;
  music: boolean;
  video: boolean;
  extraDevices: number;
}

const EMPTY_MODULES: ModuleFlags = { core: false, image: false, pdf: false, document: false, music: false, video: false };

export function catalogPayload() {
  return {
    currency: "INR",
    lifetime: true,
    includedDevices: INCLUDED_DEVICES,
    products: [CATALOG.full, CATALOG.core, CATALOG.image, CATALOG.pdf, CATALOG.document, CATALOG.media, CATALOG.music, CATALOG.video],
    extraDevice: CATALOG.extraDevice,
  };
}

/** A Core-only grant from older payments still means all three suites. */
export function normalizeGrant(grant: PurchaseGrant): PurchaseGrant {
  const bundle = grant.core && !grant.image && !grant.pdf && !grant.document;
  const image = grant.image || bundle;
  const pdf = grant.pdf || bundle;
  const document = grant.document || bundle;
  return {
    core: image || pdf || document,
    image,
    pdf,
    document,
    music: grant.music,
    video: grant.video,
    extraDevices: grant.extraDevices,
  };
}

export function selectionAmount(modules: unknown, extraDevices = 0): Prisma.Decimal {
  const names = Array.isArray(modules)
    ? modules
    : typeof modules === "string"
      ? modules.split(/[,\s]+/)
      : [];
  const set = new Set(names.filter((item): item is string => typeof item === "string").map((item) => item.trim().toLowerCase()));
  let total = 0;
  if (set.has("full") || set.has("pack")) {
    total += FULL_PACK_AMOUNT;
  } else {
    if (set.has("core")) total += CORE_BUNDLE_AMOUNT;
    else {
      if (set.has("image")) total += SUITE_AMOUNT;
      if (set.has("pdf")) total += SUITE_AMOUNT;
      if (set.has("document")) total += SUITE_AMOUNT;
    }
    if (set.has("media") || set.has("musicvideo")) total += MEDIA_BUNDLE_AMOUNT;
    else {
      if (set.has("music") || set.has("audio")) total += SUITE_AMOUNT;
      if (set.has("video")) total += SUITE_AMOUNT;
    }
  }
  total += Math.max(0, extraDevices) * CATALOG.extraDevice.amount;
  return new Prisma.Decimal(total);
}

export function purchaseAmount(grant: PurchaseGrant): Prisma.Decimal {
  const next = normalizeGrant(grant);
  if (next.image && next.pdf && next.document && next.music && next.video) {
    return new Prisma.Decimal(FULL_PACK_AMOUNT + next.extraDevices * CATALOG.extraDevice.amount);
  }
  let total = 0;
  if (next.image && next.pdf && next.document) total += CORE_BUNDLE_AMOUNT;
  else total += (Number(next.image) + Number(next.pdf) + Number(next.document)) * SUITE_AMOUNT;
  if (next.music && next.video) total += MEDIA_BUNDLE_AMOUNT;
  else {
    if (next.music) total += SUITE_AMOUNT;
    if (next.video) total += SUITE_AMOUNT;
  }
  total += next.extraDevices * CATALOG.extraDevice.amount;
  return new Prisma.Decimal(total);
}

export function isLicenseExpired(user: Pick<User, "licenseExpiresAt" | "licenseStatus">, now = new Date()): boolean {
  if (user.licenseStatus === LicenseStatus.EXPIRED) return true;
  return Boolean(user.licenseExpiresAt && user.licenseExpiresAt.getTime() <= now.getTime());
}

export function isLicenseEligible(
  user: Pick<User, "licenseStatus" | "paymentDone" | "allowUnpaidActivation" | "licenseExpiresAt">,
): boolean {
  if (isLicenseExpired(user)) return false;
  return user.licenseStatus === LicenseStatus.ACTIVE && (user.paymentDone || user.allowUnpaidActivation);
}

export function ineligibilityReason(
  user: Pick<User, "licenseStatus" | "paymentDone" | "allowUnpaidActivation" | "licenseExpiresAt">,
): string | null {
  if (isLicenseExpired(user)) return "LICENSE_EXPIRED";
  if (user.licenseStatus !== LicenseStatus.ACTIVE) return `LICENSE_${user.licenseStatus}`;
  if (!user.paymentDone && !user.allowUnpaidActivation) return "PAYMENT_REQUIRED";
  return null;
}

export function ownsCoreSuite(user: Pick<User, "moduleImage" | "modulePdf" | "moduleDocument" | "moduleCore">): boolean {
  return user.moduleImage || user.modulePdf || user.moduleDocument || user.moduleCore;
}

export function storedModules(
  user: Pick<User, "moduleCore" | "moduleImage" | "modulePdf" | "moduleDocument" | "moduleMusic" | "moduleVideo">,
): ModuleFlags {
  const legacyCore = user.moduleCore && !user.moduleImage && !user.modulePdf && !user.moduleDocument;
  const image = user.moduleImage || legacyCore;
  const pdf = user.modulePdf || legacyCore;
  const document = user.moduleDocument || legacyCore;
  return {
    core: image || pdf || document,
    image,
    pdf,
    document,
    music: user.moduleMusic,
    video: user.moduleVideo,
  };
}

/** Flags the desktop app must honour on the next online check. */
export function effectiveModules(user: User): ModuleFlags {
  if (!isLicenseEligible(user)) return { ...EMPTY_MODULES };
  return storedModules(user);
}

export function licenseExpiryIso(user: Pick<User, "licenseExpiresAt">): string | null {
  return user.licenseExpiresAt ? user.licenseExpiresAt.toISOString() : null;
}

export function licenseSnapshot(user: User) {
  return {
    status: user.licenseStatus,
    eligible: isLicenseEligible(user),
    expiresAt: licenseExpiryIso(user),
    paymentDone: user.paymentDone,
  };
}

export function entitlementPayload(user: User, activeDevices: number) {
  return {
    modules: effectiveModules(user),
    license: licenseSnapshot(user),
    devices: { active: activeDevices, max: user.maxDevices },
  };
}

export function allowedDevices(extraDevices: number): number {
  return Math.min(MAX_DEVICE_LIMIT, INCLUDED_DEVICES + Math.max(0, extraDevices));
}

export function emptyModules(): ModuleFlags {
  return { ...EMPTY_MODULES };
}

export async function applyPurchaseGrant(tx: Tx, userId: string, grant: PurchaseGrant): Promise<User> {
  const next = normalizeGrant(grant);
  await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId}::uuid FOR UPDATE`;
  const user = await tx.user.findUniqueOrThrow({ where: { id: userId } });
  const extraDevices = user.extraDevices + next.extraDevices;
  const image = user.moduleImage || next.image;
  const pdf = user.modulePdf || next.pdf;
  const document = user.moduleDocument || next.document;
  return tx.user.update({
    where: { id: userId },
    data: {
      moduleImage: image,
      modulePdf: pdf,
      moduleDocument: document,
      moduleCore: image || pdf || document,
      moduleMusic: user.moduleMusic || next.music,
      moduleVideo: user.moduleVideo || next.video,
      extraDevices,
      maxDevices: allowedDevices(extraDevices),
      licenseExpiresAt: next.core ? null : user.licenseExpiresAt,
    },
  });
}

/** Rebuild module flags and extra-device allowance from remaining captured payments. */
export async function recomputeEntitlements(tx: Tx, userId: string): Promise<User> {
  await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId}::uuid FOR UPDATE`;
  const payments = await tx.payment.findMany({
    where: { userId, status: "CAPTURED" },
    select: { grantCore: true, grantImage: true, grantPdf: true, grantDocument: true, grantMusic: true, grantVideo: true, extraDevices: true },
  });
  const grants = payments.map((p) =>
    normalizeGrant({
      core: p.grantCore,
      image: p.grantImage,
      pdf: p.grantPdf,
      document: p.grantDocument,
      music: p.grantMusic,
      video: p.grantVideo,
      extraDevices: p.extraDevices,
    }),
  );
  const image = grants.some((p) => p.image);
  const pdf = grants.some((p) => p.pdf);
  const document = grants.some((p) => p.document);
  const grantMusic = grants.some((p) => p.music);
  const grantVideo = grants.some((p) => p.video);
  const extraDevices = payments.reduce((sum, p) => sum + p.extraDevices, 0);
  return tx.user.update({
    where: { id: userId },
    data: {
      moduleImage: image,
      modulePdf: pdf,
      moduleDocument: document,
      moduleCore: image || pdf || document,
      moduleMusic: grantMusic,
      moduleVideo: grantVideo,
      extraDevices,
      maxDevices: allowedDevices(extraDevices),
    },
  });
}

export function parseModuleList(value: unknown): ModuleFlags {
  const names = Array.isArray(value)
    ? value
    : typeof value === "string"
      ? value.split(/[,\s]+/)
      : [];
  const set = new Set(names.filter((item): item is string => typeof item === "string").map((item) => item.trim().toLowerCase()));
  const full = set.has("full") || set.has("pack");
  const bundle = full || set.has("core");
  const media = full || set.has("media") || set.has("musicvideo");
  const image = bundle || set.has("image");
  const pdf = bundle || set.has("pdf");
  const document = bundle || set.has("document");
  return {
    core: image || pdf || document,
    image,
    pdf,
    document,
    music: media || set.has("music") || set.has("audio"),
    video: media || set.has("video"),
  };
}

export function grantFromModules(modules: ModuleFlags, extraDevices: number): PurchaseGrant {
  return { ...modules, extraDevices };
}
