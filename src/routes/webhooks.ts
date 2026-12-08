import express, { Router } from "express";
import { config } from "../config.js";
import { AppError, ErrorCode } from "../lib/errors.js";
import { clientIp, ok } from "../lib/http.js";
import { handleRazorpayWebhook, verifyRazorpaySignature } from "../services/payments.js";

/** Server-to-server webhooks. Mounted before the JSON parser: signatures are computed over the raw body. */
export function webhookRouter(): Router {
  const router = Router();

  router.post("/razorpay", express.raw({ type: () => true, limit: "256kb" }), async (req, res) => {
    if (!config.razorpay.webhookSecret) {
      throw new AppError(503, ErrorCode.WEBHOOK_NOT_CONFIGURED, "Razorpay webhook secret is not configured");
    }
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!verifyRazorpaySignature(raw, req.header("x-razorpay-signature"))) {
      throw new AppError(401, ErrorCode.WEBHOOK_SIGNATURE_INVALID, "Invalid webhook signature");
    }
    let body: unknown;
    try {
      body = JSON.parse(raw.toString("utf8"));
    } catch {
      throw new AppError(400, ErrorCode.VALIDATION_ERROR, "Malformed JSON body");
    }
    ok(res, await handleRazorpayWebhook(body, clientIp(req)));
  });

  return router;
}
