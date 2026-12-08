import { Router } from "express";
import { config } from "../config.js";
import { AppError, ErrorCode } from "../lib/errors.js";
import { clientIp, ok, validate } from "../lib/http.js";
import { makeLimiter, type RateLimitSettings } from "../lib/rateLimit.js";
import { registerSchema, registerUser } from "../services/users.js";

/** Drops blank form fields so an empty `<select>`/`<input>` counts as "not provided". */
function withoutBlanks(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== "object") return {};
  return Object.fromEntries(Object.entries(body).filter(([, v]) => !(typeof v === "string" && v.trim() === "")));
}

/** Public website endpoints (no auth). */
export function publicRouter(limits: RateLimitSettings): Router {
  const router = Router();

  router.post("/register", makeLimiter(limits.publicRegister), async (req, res) => {
    if (!config.publicForm.registrationEnabled) {
      throw new AppError(403, ErrorCode.FORBIDDEN, "Registration is currently closed");
    }
    const input = validate(registerSchema, withoutBlanks(req.body));
    if (input.website) {
      // Bot filled the honeypot: answer like a success without storing anything.
      ok(res, { name: input.name, email: input.email, userType: input.userType, status: "PENDING_PAYMENT" }, 201);
      return;
    }
    ok(res, await registerUser(input, clientIp(req)), 201);
  });

  return router;
}
