import EmbeddedPostgres from "embedded-postgres";
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const PORT = 5434;
const DB = "qbits_test";
const URL = `postgresql://postgres:postgres@localhost:${PORT}/${DB}`;

/** Boots a throwaway PostgreSQL server and applies the real migrations to it. */
export default async function setup() {
  const databaseDir = path.resolve(".test-pg");
  fs.rmSync(databaseDir, { recursive: true, force: true });

  const pg = new EmbeddedPostgres({
    databaseDir,
    port: PORT,
    user: "postgres",
    password: "postgres",
    // Cleanup is done below with retries; the library's own removal fails on Windows file locks.
    persistent: true,
    onLog: () => {},
    onError: () => {},
  });
  await pg.initialise();
  await pg.start();
  await pg.createDatabase(DB);

  execSync("npx prisma migrate deploy", {
    stdio: "pipe",
    env: { ...process.env, DATABASE_URL: URL, DIRECT_URL: URL },
  });

  return async () => {
    await pg.stop();
    try {
      // Windows can hold the data directory briefly after the server exits.
      fs.rmSync(databaseDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    } catch {
      // Removed on the next run instead.
    }
  };
}
