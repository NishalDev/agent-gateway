import express from "express";
import pg from "pg";
import Redis from "ioredis";
import { chunkText, embed, searchChunks } from "./rag.ts";
import { randomUUID, createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { decide, previewAction, GuardError } from "./guard.ts";
export const UUID_RE =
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
    await client.query(
      `SET LOCAL app.tenant_id = ${client.escapeLiteral(tenantId)}`,
    );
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

function isApprover(req: express.Request): boolean {
  const expected = process.env.APPROVER_SECRET;
  const got = req.header("x-approver-secret");
  if (!expected || !got) {
    return false;
  }
  const hashA = createHash("sha256").update(expected).digest();
  const hashB = createHash("sha256").update(got).digest();

  return timingSafeEqual(hashA, hashB);
}

const DecideBody = z.object({
  approve: z.boolean(),
  sqlHash: z.string().regex(/^[0-9a-f]{64}$/),
  expectedRows: z.number().int().min(0),
});

function approverTenant(
  req: express.Request,
  res: express.Response,
): string | null {
  if (!isApprover(req)) {
    res.status(401).json({ error: "approver secret required" });
    return null;
  }
  const tenantId = req.header("x-tenant-id") ?? "";
  if (!UUID_RE.test(tenantId) || !UUID_RE.test(req.params.id as string)) {
    res.status(400).json({ error: "valid x-tenant-id and action id required" });
    return null;
  }
  return tenantId;
}

app.get("/approvals/:id", async (req, res) => {
  const tenantId = approverTenant(req, res);
  if (!tenantId) return;
  const view = await withTenant(tenantId, (c) =>
    previewAction(c, req.params.id),
  );
  if (!view) return res.status(404).json({ error: "not_found" });
  return res.json(view);
});

app.post("/approvals/:id", async (req, res) => {
  const tenantId = approverTenant(req, res);
  if (!tenantId) return;
  const body = DecideBody.safeParse(req.body);
  if (!body.success)
    return res
      .status(400)
      .json({ error: "approve, sqlHash, expectedRows required" });
  try {
    const d = await withTenant(tenantId, (c) =>
      decide(c, tenantId, req.params.id, body.data),
    );
    const ok = d.status === "executed" || d.status === "rejected";
    return res.status(ok ? 200 : 409).json(d);
  } catch (e) {
    if (e instanceof GuardError) {
      return res
        .status(e.code === "not_found" ? 404 : 409)
        .json({ error: e.code });
    }
    throw e;
  }
});
