import { Router } from "express";
import { clientIp, ok, validate } from "../lib/http.js";
import { makeLimiter, ipAndEmailKey, type RateLimitSettings } from "../lib/rateLimit.js";
import { requestOtp, requestOtpSchema, verifyOtp, verifyOtpSchema } from "../services/otp.js";
import {
  activateDevice,
  activateSchema,
  challengeSchema,
  heartbeat,
  issueChallenge,
  licenseStatus,
  logoutDevice,
  recoverDevice,
  recoverSchema,
  replaceDevice,
  replaceSchema,
  resetPc,
  resetPcSchema,
  sessionActionSchema,
} from "../services/devices.js";

/** Customer licensing API consumed by the Qbits Convert desktop app (future integration). */
export function licenseRouter(limits: RateLimitSettings): Router {
  const router = Router();
  router.use(makeLimiter(limits.licenseApi));

  router.post("/request-otp", makeLimiter(limits.otpRequest), async (req, res) => {
    ok(res, await requestOtp(validate(requestOtpSchema, req.body), clientIp(req)));
  });

  router.post("/verify-otp", makeLimiter(limits.otpVerify), makeLimiter(limits.otpVerify, ipAndEmailKey), async (req, res) => {
    ok(res, await verifyOtp(validate(verifyOtpSchema, req.body), clientIp(req)));
  });

  router.post("/challenge", async (req, res) => {
    const { action } = validate(challengeSchema, req.body);
    ok(res, await issueChallenge(action, clientIp(req)), 201);
  });

  router.post("/activate-device", async (req, res) => {
    ok(res, await activateDevice(validate(activateSchema, req.body), clientIp(req)));
  });

  router.post("/heartbeat", async (req, res) => {
    ok(res, await heartbeat(validate(sessionActionSchema, req.body)));
  });

  router.post("/status", async (req, res) => {
    ok(res, await licenseStatus(validate(sessionActionSchema, req.body)));
  });

  router.post("/logout", async (req, res) => {
    ok(res, await logoutDevice(validate(sessionActionSchema, req.body), clientIp(req)));
  });

  const recoveryLimiter = makeLimiter(limits.recovery);
  router.post("/recover-device", recoveryLimiter, async (req, res) => {
    ok(res, await recoverDevice(validate(recoverSchema, req.body), clientIp(req)));
  });

  router.post("/replace-device", recoveryLimiter, async (req, res) => {
    ok(res, await replaceDevice(validate(replaceSchema, req.body), clientIp(req)));
  });

  router.post("/reset-pc", recoveryLimiter, async (req, res) => {
    ok(res, await resetPc(validate(resetPcSchema, req.body), clientIp(req)));
  });

  return router;
}
