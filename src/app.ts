import express from "express";
import pg from "pg";
import Redis from "ioredis";

const DATABASE_URL =
  process.env.DATABASE_URL ??
  "postgresql://postgres:password123@localhost:5432/ag_db";
const REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379";

export const db = new pg.Pool({ connectionString: DATABASE_URL });
export const redis = new Redis(REDIS_URL);

export const app = express();
app.use(express.json());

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
