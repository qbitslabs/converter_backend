import { config } from "./config.js";
import { createApp } from "./app.js";
import { prisma } from "./db.js";
import { startMailerHealthPoll } from "./lib/mailer.js";
import { runMaintenance } from "./services/devices.js";

const app = createApp();

const server = app.listen(config.port, () => {
  console.log(`[licensing] API listening on http://localhost:${config.port} (${config.env})`);
  if (config.mailer.url && config.mailer.apiKey) {
    console.log("[licensing] Outbound email uses the Vercel mailer.");
  } else if (config.mailer.url) {
    console.warn("[licensing] MAILER_URL is set but MAILER_API_KEY is missing; remote mail is not active.");
  } else if (config.smtp.host) {
    console.warn("[licensing] MAILER_URL is unset; using local SMTP. Render production must use the Vercel mailer.");
  } else {
    console.warn("[licensing] No mail transport is configured: emails will NOT be delivered.");
  }
});

const stopMailerHealth = startMailerHealthPoll();

let sweeper: NodeJS.Timeout | undefined;
if (config.devices.sweepIntervalMs > 0) {
  const sweep = () =>
    runMaintenance()
      .then(({ releasedStaleDevices }) => {
        if (releasedStaleDevices) console.log(`[licensing] Released ${releasedStaleDevices} stale device(s)`);
      })
      .catch((err) => console.error("[licensing] Maintenance failed:", err instanceof Error ? err.message : err));
  sweeper = setInterval(sweep, config.devices.sweepIntervalMs);
  sweeper.unref();
  void sweep();
}

async function shutdown(signal: string) {
  console.log(`[licensing] ${signal} received, shutting down`);
  stopMailerHealth();
  clearInterval(sweeper);
  server.close(async () => {
    await prisma.$disconnect();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
