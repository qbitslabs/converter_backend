/**
 * Starts a persistent local PostgreSQL server (embedded binaries from npm) for
 * development when Supabase / a system Postgres is not available.
 *
 *   npm run db:local
 *
 * Connection string: postgresql://postgres:postgres@localhost:5433/qbits_licensing
 */
import EmbeddedPostgres from "embedded-postgres";
import fs from "node:fs";
import path from "node:path";

const port = Number(process.env.LOCAL_PG_PORT ?? 5433);
const databaseDir = path.resolve(process.env.LOCAL_PG_DIR ?? ".local-pg");
const dbName = process.env.LOCAL_PG_DB ?? "qbits_licensing";

const pg = new EmbeddedPostgres({
  databaseDir,
  port,
  user: "postgres",
  password: "postgres",
  persistent: true,
  onLog: () => {},
});

async function main() {
  const fresh = !fs.existsSync(path.join(databaseDir, "PG_VERSION"));
  if (fresh) await pg.initialise();
  await pg.start();
  try {
    await pg.createDatabase(dbName);
  } catch {
    // already exists
  }
  console.log(`Local PostgreSQL ready: postgresql://postgres:postgres@localhost:${port}/${dbName}`);
  console.log("Press Ctrl+C to stop.");

  const shutdown = async () => {
    await pg.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch(async (err) => {
  console.error(err);
  await pg.stop().catch(() => {});
  process.exit(1);
});
