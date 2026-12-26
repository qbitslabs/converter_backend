import { rateLimit, ipKeyGenerator } from "express-rate-limit";
import type { Request } from "express";
import { ErrorCode } from "./errors.js";

export interface LimitSpec {
  windowMs: number;
  limit: number;
}

export interface RateLimitSettings {
  adminLogin: LimitSpec;
  adminApi: LimitSpec;
  otpRequest: LimitSpec;
  otpVerify: LimitSpec;
  licenseApi: LimitSpec;
  recovery: LimitSpec;
  publicRegister: LimitSpec;
  publicCheckout: LimitSpec;
}

export const defaultRateLimits: RateLimitSettings = {
  adminLogin: { windowMs: 15 * 60_000, limit: 10 },
  adminApi: { windowMs: 60_000, limit: 300 },
  otpRequest: { windowMs: 15 * 60_000, limit: 10 },
  otpVerify: { windowMs: 15 * 60_000, limit: 30 },
  licenseApi: { windowMs: 60_000, limit: 120 },
  recovery: { windowMs: 60 * 60_000, limit: 10 },
  publicRegister: { windowMs: 60 * 60_000, limit: 10 },
  publicCheckout: { windowMs: 60 * 60_000, limit: 20 },
};

export function makeLimiter(spec: LimitSpec, keyFn?: (req: Request) => string) {
  return rateLimit({
    windowMs: spec.windowMs,
    limit: spec.limit,
    standardHeaders: "draft-8",
    legacyHeaders: false,
    keyGenerator: keyFn ?? ((req) => ipKeyGenerator(req.ip ?? "unknown")),
    handler: (_req, res, _next, options) => {
      res.status(options.statusCode).json({
        ok: false,
        error: {
          code: ErrorCode.RATE_LIMITED,
          message: "Too many requests. Please try again later.",
          details: { retryAfterSeconds: Math.ceil(spec.windowMs / 1000) },
        },
      });
    },
  });
}

/** Rate-limit key combining client IP and a normalised email from the body. */
export function ipAndEmailKey(req: Request): string {
  const email = typeof req.body?.email === "string" ? req.body.email.trim().toLowerCase() : "";
  return `${ipKeyGenerator(req.ip ?? "unknown")}|${email}`;
}
