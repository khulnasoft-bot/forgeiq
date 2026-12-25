import { readFile } from "node:fs/promises";
import { createServer as createHttpsServer } from "node:https";
import { join } from "node:path";
import { Pool } from "pg";
import {
  EnvironmentSecretManager,
  GITHUB_APP_SECRET_NAMES,
  GitHubPlatformStore,
  PostgresGitHubReviewQueue,
  SecretManagerError
} from "@forgeiq/github";
import { createWebhookRequestHandler } from "./server.js";

function requiredEnvironment(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required.`);
  return value;
}

function environmentInteger(name: string, defaultValue: number, minimum: number, maximum: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return defaultValue;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}.`);
  }
  return value;
}

function databaseSslConfiguration(): { rejectUnauthorized: boolean } | false {
  const mode = process.env.FORGEIQ_POSTGRES_SSL?.trim().toLowerCase();
  if (!mode || mode === "disable" || mode === "false") return false;
  if (mode === "require" || mode === "true") return { rejectUnauthorized: true };
  if (mode === "no-verify") return { rejectUnauthorized: false };
  throw new Error("FORGEIQ_POSTGRES_SSL must be disable, require, true, or no-verify.");
}

async function applyMigrations(pool: Pool): Promise<void> {
  const directory = process.env.FORGEIQ_MIGRATIONS_DIR?.trim()
    ?? join(process.cwd(), "packages", "github", "migrations");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('forgeiq.github.queue.migrations'))");
    const version = await client.query<{ server_version_num: string }>(
      "SELECT current_setting('server_version_num') AS server_version_num"
    );
    const serverVersion = Number(version.rows[0]?.server_version_num);
    if (!Number.isSafeInteger(serverVersion) || serverVersion < 160000) {
      throw new Error("ForgeIQ PostgreSQL migrations require PostgreSQL 16 or newer.");
    }
    for (const fileName of [
      "001_github_review_queue.sql",
      "002_github_review_queue_fencing.sql",
      "003_github_review_worker_heartbeats.sql",
      "004_forgeiq_platform_audit.sql",
      "005_remediation_audit.sql",
      "006_forgeiq_publication_intents.sql",
      "007_phase3_multi_tenant.sql"
    ]) {
      const sql = await readFile(join(directory, fileName), "utf8");
      await client.query(sql);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

const databaseUrl = requiredEnvironment("FORGEIQ_POSTGRES_URL");
let webhookSecret: string;
try {
  const secretManager = new EnvironmentSecretManager({
    audit: (name, operation) => {
      if (operation !== "read") console.error(`Secret access ${operation}: ${name}.`);
    }
  });
  webhookSecret = await secretManager.getSecret(GITHUB_APP_SECRET_NAMES.webhookSecret);
} catch (error) {
  if (error instanceof SecretManagerError) {
    console.error(error.message);
  } else {
    console.error("Unable to load the GitHub webhook secret.");
  }
  process.exit(1);
}
const port = Number(process.env.PORT ?? "3000");
if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
  throw new Error("PORT must be a valid TCP port.");
}
const maxBodyBytes = Number(process.env.FORGEIQ_WEBHOOK_MAX_BODY_BYTES ?? "1048576");
if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes < 1 || maxBodyBytes > 10_485_760) {
  throw new Error("FORGEIQ_WEBHOOK_MAX_BODY_BYTES must be between 1 and 10485760.");
}
const metricsBearerToken = requiredEnvironment("FORGEIQ_METRICS_BEARER_TOKEN");
if (metricsBearerToken.length > 4096) {
  throw new Error("FORGEIQ_METRICS_BEARER_TOKEN must not exceed 4096 characters.");
}

const pool = new Pool({
  connectionString: databaseUrl,
  ssl: databaseSslConfiguration(),
  max: environmentInteger("FORGEIQ_POSTGRES_POOL_MAX", 10, 1, 100),
  idleTimeoutMillis: environmentInteger("FORGEIQ_POSTGRES_IDLE_TIMEOUT_MS", 30_000, 1_000, 600_000),
  connectionTimeoutMillis: environmentInteger("FORGEIQ_POSTGRES_CONNECTION_TIMEOUT_MS", 10_000, 1_000, 120_000),
  options: `--statement_timeout=${environmentInteger("FORGEIQ_POSTGRES_STATEMENT_TIMEOUT_MS", 30_000, 1_000, 900_000)}`
});
await applyMigrations(pool);
const queue = new PostgresGitHubReviewQueue(pool);
const platformStore = new GitHubPlatformStore({ pool });
const handler = createWebhookRequestHandler({
  webhookSecret,
  queue,
  maxBodyBytes,
  metricsBearerToken,
  platformStore
});

const tlsCertificate = process.env.FORGEIQ_TLS_CERT_PATH?.trim();
const tlsKey = process.env.FORGEIQ_TLS_KEY_PATH?.trim();
const server = tlsCertificate && tlsKey
  ? createHttpsServer({
      cert: await readFile(tlsCertificate),
      key: await readFile(tlsKey)
    }, handler)
  : await import("node:http").then(({ createServer }) => createServer(handler));

server.listen(port, "0.0.0.0", () => {
  console.log(`ForgeIQ GitHub webhook receiver listening on port ${port}.`);
});

async function shutdown(signal: string): Promise<void> {
  console.log(`Received ${signal}; shutting down.`);
  server.close();
  await pool.end();
  process.exit(0);
}

process.once("SIGINT", () => void shutdown("SIGINT"));
process.once("SIGTERM", () => void shutdown("SIGTERM"));
