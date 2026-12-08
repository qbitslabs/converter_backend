import type { ErrorRequestHandler, RequestHandler } from "express";
import { Prisma } from "@prisma/client";
import { ZodError } from "zod";

export const ErrorCode = {
  VALIDATION_ERROR: "VALIDATION_ERROR",
  UNAUTHORIZED: "UNAUTHORIZED",
  INVALID_CREDENTIALS: "INVALID_CREDENTIALS",
  FORBIDDEN: "FORBIDDEN",
  CSRF_CHECK_FAILED: "CSRF_CHECK_FAILED",
  NOT_FOUND: "NOT_FOUND",
  CONFLICT: "CONFLICT",
  EMAIL_IN_USE: "EMAIL_IN_USE",
  RATE_LIMITED: "RATE_LIMITED",
  INTERNAL_ERROR: "INTERNAL_ERROR",

  USER_HAS_ACTIVE_DEVICES: "USER_HAS_ACTIVE_DEVICES",
  PAYMENT_REQUIRED: "PAYMENT_REQUIRED",
  TRANSACTION_EXISTS: "TRANSACTION_EXISTS",
  WEBHOOK_SIGNATURE_INVALID: "WEBHOOK_SIGNATURE_INVALID",
  WEBHOOK_NOT_CONFIGURED: "WEBHOOK_NOT_CONFIGURED",

  MAIL_FAILED: "MAIL_FAILED",
  OTP_COOLDOWN: "OTP_COOLDOWN",
  OTP_INVALID: "OTP_INVALID",
  OTP_EXPIRED: "OTP_EXPIRED",
  OTP_ATTEMPTS_EXCEEDED: "OTP_ATTEMPTS_EXCEEDED",
  AUTH_TOKEN_INVALID: "AUTH_TOKEN_INVALID",

  LICENSE_INACTIVE: "LICENSE_INACTIVE",
  LICENSE_NOT_REGISTERED: "LICENSE_NOT_REGISTERED",
  DEVICE_LIMIT_REACHED: "DEVICE_LIMIT_REACHED",
  DEVICE_KEY_MISMATCH: "DEVICE_KEY_MISMATCH",
  DEVICE_NOT_FOUND: "DEVICE_NOT_FOUND",
  PC_NOT_RECOGNIZED: "PC_NOT_RECOGNIZED",
  DEVICE_REVOKED: "DEVICE_REVOKED",
  INVALID_PUBLIC_KEY: "INVALID_PUBLIC_KEY",
  CHALLENGE_INVALID: "CHALLENGE_INVALID",
  SIGNATURE_INVALID: "SIGNATURE_INVALID",
  SESSION_INVALID: "SESSION_INVALID",
  SESSION_EXPIRED: "SESSION_EXPIRED",
  RECOVERY_LIMIT_REACHED: "RECOVERY_LIMIT_REACHED",
  REPLACEMENT_NOT_ALLOWED: "REPLACEMENT_NOT_ALLOWED",
} as const;

export type ErrorCodeValue = (typeof ErrorCode)[keyof typeof ErrorCode];

export class AppError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: ErrorCodeValue,
    message: string,
    public readonly details?: unknown,
  ) {
    super(message);
  }
}

export const badRequest = (message: string, details?: unknown) =>
  new AppError(400, ErrorCode.VALIDATION_ERROR, message, details);
export const notFound = (message = "Resource not found") => new AppError(404, ErrorCode.NOT_FOUND, message);

export const notFoundHandler: RequestHandler = (_req, res) => {
  res.status(404).json({ ok: false, error: { code: ErrorCode.NOT_FOUND, message: "Route not found" } });
};

export const errorHandler: ErrorRequestHandler = (err, _req, res, _next) => {
  if (err instanceof AppError) {
    res.status(err.status).json({
      ok: false,
      error: { code: err.code, message: err.message, ...(err.details !== undefined ? { details: err.details } : {}) },
    });
    return;
  }
  if (err instanceof ZodError) {
    res.status(400).json({
      ok: false,
      error: {
        code: ErrorCode.VALIDATION_ERROR,
        message: "Request validation failed",
        details: err.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
      },
    });
    return;
  }
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2025") {
    res.status(404).json({ ok: false, error: { code: ErrorCode.NOT_FOUND, message: "Resource not found" } });
    return;
  }
  if (err?.type === "entity.parse.failed") {
    res.status(400).json({ ok: false, error: { code: ErrorCode.VALIDATION_ERROR, message: "Malformed JSON body" } });
    return;
  }
  if (err?.type === "entity.too.large") {
    res.status(413).json({ ok: false, error: { code: ErrorCode.VALIDATION_ERROR, message: "Request body too large" } });
    return;
  }
  console.error("[error]", err instanceof Error ? err.stack ?? err.message : err);
  res.status(500).json({ ok: false, error: { code: ErrorCode.INTERNAL_ERROR, message: "Internal server error" } });
};
