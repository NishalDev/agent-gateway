import express from "express";
import pg from "pg";
import Redis from "ioredis";

const DATABASE_URL =
  process.env.DATABASE_URL ??
  "postgresql://app_user:password@localhost:5432/ag_db";
const REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379";

export const db = new pg.Pool({ connectionString: DATABASE_URL });
export const redis = new Redis(REDIS_URL);

export const app = express();
app.use(express.json());

export async function withTenant<T>(
  tenantId: string,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantId]);
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

app.get("/health", async (req, res) => {
  const healthStatus = {
    status: "ok",
    timestamp: new Date().toISOString(),
    services: {
      database: "unknown",
      cache: "unknown",
    },
  };
  try {
    await db.query("SELECT 1");
    healthStatus.services.database = "up";
  } catch {
    healthStatus.services.database = "down";
  }
  try {
    await redis.ping();
    healthStatus.services.cache = "up";
  } catch {
    healthStatus.services.cache = "down";
  }
  if (
    healthStatus.services.database === "up" &&
    healthStatus.services.cache === "up"
  ) {
    return res.status(200).json(healthStatus);
  }
  healthStatus.status = "down";
  return res.status(503).json(healthStatus);
});
