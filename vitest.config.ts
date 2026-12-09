import { defineConfig } from "vitest/config";

const TEST_DB_URL = "postgresql://postgres:postgres@localhost:5434/qbits_test";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    globalSetup: ["tests/globalSetup.ts"],
    setupFiles: ["tests/setup.ts"],
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 180_000,
    env: {
      NODE_ENV: "test",
      DATABASE_URL: TEST_DB_URL,
      DIRECT_URL: TEST_DB_URL,
      ADMIN_JWT_SECRET: "test-admin-jwt-secret-0123456789abcdefghijkl",
      LICENSE_TOKEN_SECRET: "test-license-token-secret-0123456789abcdefgh",
      OTP_PEPPER: "test-otp-pepper-0123456789abcdefghijklmnopqrs",
      DEVICE_ID_PEPPER: "test-device-pepper-0123456789abcdefghijklmnop",
      CORS_ORIGINS: "http://localhost:5173",
      SMTP_HOST: "",
      MAILER_URL: "",
      MAILER_API_KEY: "",
      HEARTBEAT_INTERVAL_SECONDS: "900",
      DEVICE_STALE_AFTER_HOURS: "168",
      STALE_SWEEP_INTERVAL_SECONDS: "0",
      RECOVERY_MAX_REPLACEMENTS: "2",
      RECOVERY_WINDOW_DAYS: "30",
      RAZORPAY_WEBHOOK_SECRET: "test-razorpay-webhook-secret",
      RAZORPAY_AUTO_ACTIVATE: "true",
    },
  },
});
