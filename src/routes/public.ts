import { Router } from "express";
import { z } from "zod";
import { config } from "../config.js";
import { AppError, ErrorCode } from "../lib/errors.js";
import { clientIp, ok, routeParam, validate } from "../lib/http.js";
import { makeLimiter, ipAndEmailKey, type RateLimitSettings } from "../lib/rateLimit.js";
import { registerSchema, registerUser } from "../services/users.js";
import {
  accountTokenSchema,
  checkoutSchema,
  getAccount,
  getCatalog,
  getCheckoutOrder,
  requestAccountOtp,
  requestOtpSchema,
  startCheckout,
  verifyAccountOtp,
  verifyAccountToken,
  verifyOtpSchema,
} from "../services/checkout.js";

/** Drops blank form fields so an empty `<select>`/`<input>` counts as "not provided". */
function withoutBlanks(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object") return {};
  return Object.fromEntries(Object.entries(body).filter(([, v]) => !(typeof v === "string" && v.trim() === "")));
}

function bearer(header: string | undefined): string | null {
  if (!header) return null;
  const match = header.match(/^Bearer\s+(.+)$/i);
  return match?.[1]?.trim() || null;
}

/** Public website endpoints (no admin cookies). */
export function publicRouter(limits: RateLimitSettings): Router {
  const router = Router();

  router.post("/register", makeLimiter(limits.publicRegister), async (req, res) => {
    if (!config.publicForm.registrationEnabled) {
      throw new AppError(403, ErrorCode.FORBIDDEN, "Registration is currently closed");
    }
    const input = validate(registerSchema, withoutBlanks(req.body));
    if (input.website) {
      ok(res, { name: input.name, email: input.email, userType: input.userType, status: "PENDING_PAYMENT" }, 201);
      return;
    }
    ok(res, await registerUser(input, clientIp(req)), 201);
  });

  router.get("/products", (_req, res) => {
    ok(res, getCatalog());
  });

  router.post("/checkout", makeLimiter(limits.publicCheckout), async (req, res) => {
    ok(res, await startCheckout(validate(checkoutSchema, req.body), clientIp(req)), 201);
  });

  router.get("/checkout/:id", async (req, res) => {
    const id = validate(z.uuid(), routeParam(req, "id"));
    ok(res, await getCheckoutOrder(id));
  });

  router.post("/account/request-otp", makeLimiter(limits.otpRequest), makeLimiter(limits.otpRequest, ipAndEmailKey), async (req, res) => {
    ok(res, await requestAccountOtp(validate(requestOtpSchema, req.body), clientIp(req)));
  });

  router.post("/account/verify-otp", makeLimiter(limits.otpVerify), makeLimiter(limits.otpVerify, ipAndEmailKey), async (req, res) => {
    ok(res, await verifyAccountOtp(validate(verifyOtpSchema, req.body), clientIp(req)));
  });

  router.get("/account", async (req, res) => {
    const token = bearer(req.header("authorization"));
    if (!token) throw new AppError(401, ErrorCode.UNAUTHORIZED, "Sign in again to view this account");
    ok(res, await getAccount(verifyAccountToken(token)));
  });

  router.post("/account", async (req, res) => {
    const token = bearer(req.header("authorization")) ?? validate(accountTokenSchema, req.body).accountToken;
    ok(res, await getAccount(verifyAccountToken(token)));
  });

  return router;
}
