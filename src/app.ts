import express from "express";
import pg from "pg";
import Redis from "ioredis";
import { chunkText, embed, searchChunks } from "./rag.ts";
import { randomUUID } from "node:crypto";
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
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
    await client.query("SELECT set_config('app.tenant_id', $1, true)", [
      tenantId,
    ]);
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

app.post("/docs", async (req, res) => {
  const tenantId = req.header("x-tenant-id");
  const { text } = req.body ?? {};
  if (
    !tenantId ||
    !UUID_RE.test(tenantId) ||
    typeof text !== "string" ||
    !text.trim()
  ) {
    return res.status(400).json({ error: "missing valid tenantId or text" });
  }
  const docId = randomUUID();
  const chunks = chunkText(text);
  const vectors = await Promise.all(chunks.map(embed));
  await withTenant(tenantId, async (client) => {
    for (let i = 0; i < vectors.length; i++) {
      await client.query(
        "INSERT INTO doc_chunks (tenant_id, doc_id, chunk_index, content, embedding) VALUES ($1,$2,$3,$4,$5)",
        [tenantId, docId, i, chunks[i], JSON.stringify(vectors[i])],
      );
    }
  });
  return res.status(201).json({ docId, chunks: chunks.length });
});

export const MAX_DISTANCE = 0.7;

app.post("/ask", async (req, res) => {
  const tenantId = req.header("x-tenant-id");
  const { question } = req.body ?? {};
  if (
    !tenantId ||
    !UUID_RE.test(tenantId) ||
    typeof question !== "string" ||
    !question.trim()
  ) {
    return res
      .status(400)
      .json({ error: "missing valid tenantId or question" });
  }

  const hits = await withTenant(tenantId, async (client) => {
    const chunks = await searchChunks(client, question, 3);
    return chunks;
  });
  if (hits.length == 0 || hits[0].distance > MAX_DISTANCE)
    return res.status(200).json({ answer: null, sources: [] });
  return res.json({
    answer: hits[0].content,
    sources: hits.map((h) => ({
      docId: h.doc_id,
      chunk: h.chunk_index,
      distance: Number(h.distance),
    })),
  });
});
