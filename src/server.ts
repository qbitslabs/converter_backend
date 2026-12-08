import { config } from "./config.js";
import { createApp } from "./app.js";
import { prisma } from "./db.js";
import { runMaintenance } from "./services/devices.js";

const app = createApp();

const server = app.listen(config.port, () => {
  console.log(`[licensing] API listening on http://localhost:${config.port} (${config.env})`);
  if (!config.smtp.host) console.warn("[licensing] SMTP_HOST is not set: emails (OTPs) will NOT be delivered.");
});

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
  clearInterval(sweeper);
  server.close(async () => {
    await prisma.$disconnect();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
