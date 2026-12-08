import type { CookieOptions, RequestHandler } from "express";
import jwt from "jsonwebtoken";
import { config } from "../config.js";
import { prisma } from "../db.js";
import { AppError, ErrorCode } from "../lib/errors.js";

export const ADMIN_COOKIE = "qc_admin_session";
const JWT_ISSUER = "qbits-licensing";
const JWT_AUDIENCE = "qbits-admin";

export function adminCookieOptions(): CookieOptions {
  return {
    httpOnly: true,
    secure: config.isProduction,
    sameSite: "strict",
    path: "/api/admin",
    maxAge: config.adminSessionTtlMs,
  };
}

export function signAdminToken(adminId: string, sessionId: string): string {
  return jwt.sign({ sid: sessionId }, config.secrets.adminJwt, {
    algorithm: "HS256",
    subject: adminId,
    issuer: JWT_ISSUER,
    audience: JWT_AUDIENCE,
    expiresIn: Math.floor(config.adminSessionTtlMs / 1000),
  });
}

/**
 * CSRF defence in depth: the session cookie is SameSite=Strict, and every
 * state-changing admin request must carry a custom header, which browsers will
 * only send cross-origin after a CORS preflight that our allow-list rejects.
 */
export const requireCsrfHeader: RequestHandler = (req, _res, next) => {
  if (["GET", "HEAD", "OPTIONS"].includes(req.method)) return next();
  if (req.get("x-requested-with") !== "XMLHttpRequest") {
    return next(new AppError(403, ErrorCode.CSRF_CHECK_FAILED, "Missing X-Requested-With header"));
  }
  next();
};

export const requireAdmin: RequestHandler = async (req, _res, next) => {
  const token: unknown = req.cookies?.[ADMIN_COOKIE];
  if (typeof token !== "string" || !token) {
    return next(new AppError(401, ErrorCode.UNAUTHORIZED, "Authentication required"));
  }

  let payload: jwt.JwtPayload;
  try {
    payload = jwt.verify(token, config.secrets.adminJwt, {
      algorithms: ["HS256"],
      issuer: JWT_ISSUER,
      audience: JWT_AUDIENCE,
    }) as jwt.JwtPayload;
  } catch {
    return next(new AppError(401, ErrorCode.UNAUTHORIZED, "Session is invalid or has expired"));
  }

  const session = await prisma.adminSession.findUnique({
    where: { id: String(payload.sid) },
    include: { admin: { select: { id: true, email: true } } },
  });
  if (!session || session.revokedAt || session.expiresAt <= new Date() || session.adminId !== payload.sub) {
    return next(new AppError(401, ErrorCode.UNAUTHORIZED, "Session is invalid or has expired"));
  }

  req.admin = { id: session.admin.id, email: session.admin.email, sessionId: session.id };
  next();
};
