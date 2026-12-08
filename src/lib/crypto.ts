import crypto from "node:crypto";
import { config } from "../config.js";

export function hmac(key: string, value: string): string {
  return crypto.createHmac("sha256", key).update(value).digest("hex");
}

export function sha256(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

export function safeEqualHex(a: string, b: string): boolean {
  const ab = Buffer.from(a, "hex");
  const bb = Buffer.from(b, "hex");
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

export function randomToken(bytes = 32): string {
  return crypto.randomBytes(bytes).toString("base64url");
}

/** Uniformly distributed 6-digit code from the CSPRNG. */
export function generateOtp(): string {
  return crypto.randomInt(0, 1_000_000).toString().padStart(6, "0");
}

export function hashOtp(otpId: string, otp: string): string {
  return hmac(config.secrets.otpPepper, `${otpId}:${otp}`);
}

export function hashDeviceId(rawDeviceId: string): string {
  return hmac(config.secrets.deviceIdPepper, rawDeviceId);
}

/** HMAC of a normalised MAC address. Prefixed so it cannot collide with a device id hash. */
export function hashMachineAddress(macAddress: string): string {
  return hmac(config.secrets.deviceIdPepper, `mac:${macAddress}`);
}

export function hashSessionToken(token: string): string {
  return sha256(token);
}

export function maskDeviceIdHash(hash: string): string {
  return `${hash.slice(0, 4)}••••${hash.slice(-4)}`.toUpperCase();
}

export function normaliseEmail(email: string): string {
  return email.trim().toLowerCase();
}
