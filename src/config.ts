import "dotenv/config";
import { z } from "zod";

const bool = z
  .enum(["true", "false", "1", "0"])
  .default("false")
  .transform((v) => v === "true" || v === "1");

const secret = z.string().min(32, "must be at least 32 characters");

const schema = z
  .object({
    NODE_ENV: z.enum(["development", "production", "test"]).default("development"),
    PORT: z.coerce.number().int().positive().default(4000),
    CORS_ORIGINS: z.string().default("http://localhost:5173"),
    TRUST_PROXY: bool,
    PUBLIC_REGISTRATION_ENABLED: z
      .enum(["true", "false", "1", "0"])
      .default("true")
      .transform((v) => v === "true" || v === "1"),
    PUBLIC_FORM_ORIGINS: z.string().default(""),

    EXPORT_TIMEZONE: z
      .string()
      .default("Asia/Kolkata")
      .refine((tz) => {
        try {
          new Intl.DateTimeFormat("en-GB", { timeZone: tz });
          return true;
        } catch {
          return false;
        }
      }, "must be a valid IANA time zone"),

    RAZORPAY_WEBHOOK_SECRET: z.string().default(""),
    RAZORPAY_KEY_ID: z.string().default(""),
    RAZORPAY_KEY_SECRET: z.string().default(""),
    RAZORPAY_AUTO_ACTIVATE: z
      .enum(["true", "false", "1", "0"])
      .default("true")
      .transform((v) => v === "true" || v === "1"),

    DATABASE_URL: z.string().min(1),

    ADMIN_JWT_SECRET: secret,
    LICENSE_TOKEN_SECRET: secret,
    OTP_PEPPER: secret,
    DEVICE_ID_PEPPER: secret,

    ADMIN_SESSION_TTL_HOURS: z.coerce.number().positive().max(24 * 7).default(8),

    OTP_TTL_SECONDS: z.coerce.number().int().positive().default(300),
    OTP_RESEND_COOLDOWN_SECONDS: z.coerce.number().int().nonnegative().default(60),
    OTP_MAX_ATTEMPTS: z.coerce.number().int().positive().default(5),
    OTP_MAX_PER_HOUR: z.coerce.number().int().positive().default(5),
    AUTH_TOKEN_TTL_SECONDS: z.coerce.number().int().positive().default(600),

    HEARTBEAT_INTERVAL_SECONDS: z.coerce.number().int().positive().default(900),
    DEVICE_STALE_AFTER_HOURS: z.coerce.number().positive().default(168),
    STALE_SWEEP_INTERVAL_SECONDS: z.coerce.number().int().nonnegative().default(600),

    RECOVERY_MAX_REPLACEMENTS: z.coerce.number().int().nonnegative().default(2),
    RECOVERY_WINDOW_DAYS: z.coerce.number().int().positive().default(30),

    SMTP_HOST: z.string().default(""),
    SMTP_PORT: z.coerce.number().int().positive().default(587),
    SMTP_SECURE: bool,
    SMTP_USER: z.string().default(""),
    SMTP_PASS: z.string().default(""),
    MAIL_FROM: z.string().default("Qbits Convert <no-reply@localhost>"),
    SUPPORT_EMAIL: z.string().default(""),

    MAILER_URL: z
      .string()
      .default("")
      .transform((value) => value.trim().replace(/\/+$/, ""))
      .refine((value) => {
        if (!value) return true;
        try {
          const url = new URL(value);
          return url.protocol === "http:" || url.protocol === "https:";
        } catch {
          return false;
        }
      }, "must be an absolute http(s) URL"),
    MAILER_API_KEY: z.string().default(""),
  })
  .superRefine((env, ctx) => {
    const staleSeconds = env.DEVICE_STALE_AFTER_HOURS * 3600;
    if (staleSeconds < env.HEARTBEAT_INTERVAL_SECONDS * 3) {
      ctx.addIssue({
        code: "custom",
        path: ["DEVICE_STALE_AFTER_HOURS"],
        message: "must be at least 3x HEARTBEAT_INTERVAL_SECONDS so a single missed heartbeat never releases a slot",
      });
    }
    if (env.NODE_ENV === "production") {
      if (!env.MAILER_URL) {
        ctx.addIssue({ code: "custom", path: ["MAILER_URL"], message: "is required in production" });
      }
      if (env.MAILER_API_KEY.length < 16) {
        ctx.addIssue({ code: "custom", path: ["MAILER_API_KEY"], message: "must be at least 16 characters in production" });
      }
    } else if (env.MAILER_API_KEY && !env.MAILER_URL) {
      ctx.addIssue({ code: "custom", path: ["MAILER_URL"], message: "is required when MAILER_API_KEY is set" });
    } else if (env.MAILER_URL && env.MAILER_API_KEY && env.MAILER_API_KEY.length < 16) {
      ctx.addIssue({ code: "custom", path: ["MAILER_API_KEY"], message: "must be at least 16 characters" });
    }
  });

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  const issues = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`).join("\n");
  throw new Error(`Invalid environment configuration:\n${issues}`);
}

const env = parsed.data;

export const config = {
  env: env.NODE_ENV,
  isProduction: env.NODE_ENV === "production",
  isTest: env.NODE_ENV === "test",
  port: env.PORT,
  corsOrigins: env.CORS_ORIGINS.split(",").map((o) => o.trim()).filter(Boolean),
  trustProxy: env.TRUST_PROXY,

  publicForm: {
    registrationEnabled: env.PUBLIC_REGISTRATION_ENABLED,
    /** Empty = any origin may call the public endpoints (they use no cookies). */
    origins: env.PUBLIC_FORM_ORIGINS.split(",").map((o) => o.trim()).filter(Boolean),
  },

  secrets: {
    adminJwt: env.ADMIN_JWT_SECRET,
    licenseToken: env.LICENSE_TOKEN_SECRET,
    otpPepper: env.OTP_PEPPER,
    deviceIdPepper: env.DEVICE_ID_PEPPER,
  },

  exportTimeZone: env.EXPORT_TIMEZONE,

  razorpay: {
    webhookSecret: env.RAZORPAY_WEBHOOK_SECRET,
    keyId: env.RAZORPAY_KEY_ID,
    keySecret: env.RAZORPAY_KEY_SECRET,
    autoActivate: env.RAZORPAY_AUTO_ACTIVATE,
  },

  adminSessionTtlMs: env.ADMIN_SESSION_TTL_HOURS * 3600_000,

  otp: {
    ttlMs: env.OTP_TTL_SECONDS * 1000,
    resendCooldownMs: env.OTP_RESEND_COOLDOWN_SECONDS * 1000,
    maxAttempts: env.OTP_MAX_ATTEMPTS,
    maxPerHour: env.OTP_MAX_PER_HOUR,
    authTokenTtlSeconds: env.AUTH_TOKEN_TTL_SECONDS,
  },

  devices: {
    maxActive: 2,
    heartbeatIntervalSeconds: env.HEARTBEAT_INTERVAL_SECONDS,
    staleAfterMs: env.DEVICE_STALE_AFTER_HOURS * 3600_000,
    sweepIntervalMs: env.STALE_SWEEP_INTERVAL_SECONDS * 1000,
    challengeTtlMs: 2 * 60_000,
  },

  recovery: {
    maxReplacements: env.RECOVERY_MAX_REPLACEMENTS,
    windowMs: env.RECOVERY_WINDOW_DAYS * 24 * 3600_000,
  },

  smtp: {
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    secure: env.SMTP_SECURE,
    user: env.SMTP_USER,
    pass: env.SMTP_PASS,
    from: env.MAIL_FROM,
    supportEmail: env.SUPPORT_EMAIL,
  },

  /** Remote Vercel mailer. Active only when both values are set. SMTP is the local fallback. */
  mailer: {
    url: env.MAILER_URL,
    apiKey: env.MAILER_API_KEY,
  },
} as const;

export type AppConfig = typeof config;
