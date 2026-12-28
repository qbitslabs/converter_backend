import { Router } from "express";
import argon2 from "argon2";
import { z } from "zod";
import { config } from "../config.js";
import { prisma } from "../db.js";
import { audit } from "../lib/audit.js";
import { normaliseEmail } from "../lib/crypto.js";
import { AppError, ErrorCode } from "../lib/errors.js";
import { clientIp, ok, routeParam, validate } from "../lib/http.js";
import { makeLimiter, ipAndEmailKey, type RateLimitSettings } from "../lib/rateLimit.js";
import { ADMIN_COOKIE, adminCookieOptions, requireAdmin, requireCsrfHeader, signAdminToken } from "../middleware/adminAuth.js";
import * as users from "../services/users.js";
import * as payments from "../services/payments.js";
import { adminRevokeDevice } from "../services/devices.js";
import { sendBackupEmailCode, sendBackupEmailCodeSchema, sendSignupCode, sendSignupCodeSchema } from "../services/signupCode.js";
import { getInvoice, listInvoiceSchema, listInvoices, resendInvoice } from "../services/invoices.js";
import { auditQuerySchema, listAuditLogs } from "../services/auditLogs.js";
import { exportToExcel } from "../services/exports.js";

const loginSchema = z
  .object({
    email: z.email().max(254).transform(normaliseEmail),
    password: z.string().min(1).max(256),
  })
  .strict();

const uuidParam = z.uuid("Invalid id");
const exportKind = z.enum(["users", "payments", "audit-logs"]);
const revokeSchema = z.object({ reason: z.string().trim().max(500).optional() }).strict();

// Verifying against a dummy hash for unknown emails keeps response timing uniform.
const DUMMY_HASH_PROMISE = argon2.hash("qbits-dummy-password-for-timing", { type: argon2.argon2id });

export function adminRouter(limits: RateLimitSettings): Router {
  const router = Router();
  router.use(requireCsrfHeader);

  const loginLimiter = makeLimiter(limits.adminLogin);
  const loginEmailLimiter = makeLimiter(limits.adminLogin, ipAndEmailKey);

  router.post("/login", loginLimiter, loginEmailLimiter, async (req, res) => {
    const { email, password } = validate(loginSchema, req.body);
    const ip = clientIp(req);
    const admin = await prisma.admin.findUnique({ where: { email } });
    const valid = admin
      ? await argon2.verify(admin.passwordHash, password)
      : (await argon2.verify(await DUMMY_HASH_PROMISE, password), false);

    if (!admin || !valid) {
      await audit({ action: "ADMIN_LOGIN_FAILED", actorType: "ADMIN", adminId: admin?.id ?? null, ip, metadata: { email } });
      throw new AppError(401, ErrorCode.INVALID_CREDENTIALS, "Invalid email or password");
    }

    const session = await prisma.adminSession.create({
      data: {
        adminId: admin.id,
        expiresAt: new Date(Date.now() + config.adminSessionTtlMs),
        ip,
        userAgent: req.get("user-agent")?.slice(0, 300) ?? null,
      },
    });
    await audit({ action: "ADMIN_LOGIN", actorType: "ADMIN", adminId: admin.id, ip });
    res.cookie(ADMIN_COOKIE, signAdminToken(admin.id, session.id), adminCookieOptions());
    ok(res, { admin: { id: admin.id, email: admin.email }, expiresAt: session.expiresAt });
  });

  router.use(requireAdmin, makeLimiter(limits.adminApi));

  router.post("/logout", async (req, res) => {
    await prisma.adminSession.update({ where: { id: req.admin!.sessionId }, data: { revokedAt: new Date() } });
    await audit({ action: "ADMIN_LOGOUT", actorType: "ADMIN", adminId: req.admin!.id, ip: clientIp(req) });
    const { maxAge: _maxAge, ...clearOpts } = adminCookieOptions();
    res.clearCookie(ADMIN_COOKIE, clearOpts);
    ok(res, { loggedOut: true });
  });

  router.get("/me", (req, res) => {
    ok(res, { admin: { id: req.admin!.id, email: req.admin!.email } });
  });

  router.get("/stats", async (_req, res) => {
    ok(res, await users.getStats());
  });

  router.get("/export/:kind", async (req, res) => {
    const kind = validate(exportKind, routeParam(req, "kind"));
    const { buffer, filename, rows } = await exportToExcel(kind, req.query as Record<string, unknown>, req.admin!.id, clientIp(req));
    res
      .status(200)
      .set({
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Content-Length": String(buffer.length),
        "X-Export-Rows": String(rows),
        "Access-Control-Expose-Headers": "Content-Disposition, X-Export-Rows",
      })
      .end(buffer);
  });

  router.get("/audit-logs", async (req, res) => {
    ok(res, await listAuditLogs(validate(auditQuerySchema, req.query)));
  });

  router.get("/invoices", async (req, res) => {
    ok(res, await listInvoices(validate(listInvoiceSchema, req.query)));
  });

  router.get("/invoices/:id", async (req, res) => {
    ok(res, { invoice: await getInvoice(validate(uuidParam, routeParam(req, "id"))) });
  });

  router.post("/invoices/:id/resend", async (req, res) => {
    ok(res, { invoice: await resendInvoice(validate(uuidParam, routeParam(req, "id"))) });
  });

  router.get("/users", async (req, res) => {
    ok(res, await users.listUsers(validate(users.listQuerySchema, req.query)));
  });

  router.post("/users/email-code", async (req, res) => {
    const { email } = validate(sendSignupCodeSchema, req.body);
    ok(res, await sendSignupCode(email, req.admin!.id, clientIp(req)));
  });

  router.post("/users", async (req, res) => {
    const input = validate(users.createUserSchema, req.body);
    ok(res, { user: await users.createUser(input, req.admin!.id, clientIp(req)) }, 201);
  });

  router.get("/users/:id", async (req, res) => {
    const id = validate(uuidParam, routeParam(req, "id"));
    ok(res, await users.getUserDetails(id));
  });

  router.put("/users/:id", async (req, res) => {
    const id = validate(uuidParam, routeParam(req, "id"));
    const input = validate(users.updateUserSchema, req.body);
    ok(res, { user: await users.updateUser(id, input, req.admin!.id, clientIp(req)) });
  });

  router.delete("/users/:id", async (req, res) => {
    const id = validate(uuidParam, routeParam(req, "id"));
    const input = validate(users.deleteSchema, req.body);
    await users.deleteUser(id, input, req.admin!.id, clientIp(req));
    ok(res, { deleted: true });
  });

  router.patch("/users/:id/status", async (req, res) => {
    const id = validate(uuidParam, routeParam(req, "id"));
    const input = validate(users.statusSchema, req.body);
    ok(res, { user: await users.updateLicenseStatus(id, input, req.admin!.id, clientIp(req)) });
  });

  router.patch("/users/:id/payment", async (req, res) => {
    const id = validate(uuidParam, routeParam(req, "id"));
    const input = validate(users.paymentSchema, req.body);
    ok(res, { user: await users.updatePayment(id, input, req.admin!.id, clientIp(req)) });
  });

  router.patch("/users/:id/modules", async (req, res) => {
    const id = validate(uuidParam, routeParam(req, "id"));
    const input = validate(users.modulesSchema, req.body);
    ok(res, { user: await users.updateModules(id, input, req.admin!.id, clientIp(req)) });
  });

  router.post("/users/:id/backup-email-code", async (req, res) => {
    const id = validate(uuidParam, routeParam(req, "id"));
    const { backupEmail } = validate(sendBackupEmailCodeSchema, req.body);
    ok(res, await sendBackupEmailCode(id, backupEmail, req.admin!.id, clientIp(req)));
  });

  router.patch("/users/:id/backup-email", async (req, res) => {
    const id = validate(uuidParam, routeParam(req, "id"));
    const input = validate(users.backupEmailSchema, req.body);
    ok(res, { user: await users.updateBackupEmail(id, input, req.admin!.id, clientIp(req)) });
  });

  router.get("/users/:id/devices", async (req, res) => {
    const id = validate(uuidParam, routeParam(req, "id"));
    ok(res, await users.getUserDevices(id));
  });

  router.post("/devices/:id/revoke", async (req, res) => {
    const id = validate(uuidParam, routeParam(req, "id"));
    const { reason } = validate(revokeSchema, req.body);
    ok(res, await adminRevokeDevice(id, req.admin!.id, clientIp(req), reason));
  });

  router.get("/payments", async (req, res) => {
    ok(res, await payments.listPayments(validate(payments.paymentListQuerySchema, req.query)));
  });

  router.post("/payments/:id/assign", async (req, res) => {
    const id = validate(uuidParam, routeParam(req, "id"));
    ok(res, await payments.assignPayment(id, validate(payments.assignSchema, req.body), req.admin!.id, clientIp(req)));
  });

  return router;
}
