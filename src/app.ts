import express from "express";
import helmet from "helmet";
import cors from "cors";
import cookieParser from "cookie-parser";
import { config } from "./config.js";
import { errorHandler, notFoundHandler } from "./lib/errors.js";
import { defaultRateLimits, type RateLimitSettings } from "./lib/rateLimit.js";
import { adminRouter } from "./routes/admin.js";
import { licenseRouter } from "./routes/license.js";
import { publicRouter } from "./routes/public.js";
import { webhookRouter } from "./routes/webhooks.js";

export interface AppOptions {
  rateLimits?: Partial<RateLimitSettings>;
}

export function createApp(options: AppOptions = {}) {
  const limits: RateLimitSettings = { ...defaultRateLimits, ...options.rateLimits };
  const app = express();

  app.disable("x-powered-by");
  if (config.trustProxy) app.set("trust proxy", 1);

  app.use(helmet());
  if (config.isProduction) {
    // Reject plain-HTTP traffic in production (TLS is terminated by the proxy when TRUST_PROXY=1).
    app.use((req, res, next) => {
      if (req.secure) return next();
      res.status(403).json({ ok: false, error: { code: "FORBIDDEN", message: "HTTPS is required" } });
    });
  }

  // Admin API: credentialed CORS restricted to the dashboard origin allow-list.
  app.use(
    "/api/admin",
    cors({
      origin: (origin, cb) => cb(null, !origin || config.corsOrigins.includes(origin)),
      credentials: true,
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
      allowedHeaders: ["Content-Type", "X-Requested-With"],
      maxAge: 600,
    }),
  );
  // License API: called by the desktop app (no browser origin, no cookies).
  app.use("/api/license", cors({ origin: false }));
  // Public website form: no cookies, so any allowed origin is safe.
  app.use(
    "/api/public",
    cors({
      origin: (origin, cb) => cb(null, config.publicForm.origins.length === 0 || !origin || config.publicForm.origins.includes(origin)),
      credentials: false,
      methods: ["GET", "POST"],
      allowedHeaders: ["Content-Type", "Authorization"],
      maxAge: 600,
    }),
  );

  app.use("/api/webhooks", cors({ origin: false }), webhookRouter());

  app.use(express.json({ limit: "32kb" }));
  app.use("/api/public", express.urlencoded({ extended: false, limit: "32kb" }));
  app.use(cookieParser());
  app.use((_req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    next();
  });

  app.get("/api/health", (_req, res) => {
    res.json({ ok: true, data: { status: "up", time: new Date().toISOString() } });
  });

  app.use("/api/admin", adminRouter(limits));
  app.use("/api/license", licenseRouter(limits));
  app.use("/api/public", publicRouter(limits));

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
