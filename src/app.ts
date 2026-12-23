import express from "express";
import pg from "pg";
import Redis from "ioredis";
import { chunkText, embed, searchChunks } from "./rag.ts";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { decide, previewAction, recentAuto, GuardError } from "./guard.ts";
import { findCaller, type Caller, type Role } from "./keys.ts";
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
app.use(
  express.static(fileURLToPath(new URL("../public", import.meta.url)), {
    extensions: ["html"],
    setHeaders: (res) => {
      res.setHeader(
        "content-security-policy",
        "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      );
      res.setHeader("referrer-policy", "no-referrer");
    },
  }),
);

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

const requireKey =
  (role: Role): express.RequestHandler =>
  async (req, res, next) => {
    const caller = await findCaller(db, req.header("authorization"));
    if (!caller) return res.status(401).json({ error: "valid API key required" });
    if (caller.role !== role) return res.status(403).json({ error: `${role} key required` });
    res.locals.caller = caller;
    next();
  };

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

app.post("/docs", requireKey("app"), async (req, res) => {
  const tenantId = (res.locals.caller as Caller).tenant_id;
  const { text } = req.body ?? {};
  if (typeof text !== "string" || !text.trim()) {
    return res.status(400).json({ error: "missing text" });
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

app.post("/ask", requireKey("app"), async (req, res) => {
  const tenantId = (res.locals.caller as Caller).tenant_id;
  const { question } = req.body ?? {};
  if (typeof question !== "string" || !question.trim()) {
    return res
      .status(400)
      .json({ error: "missing question" });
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

const DecideBody = z.object({
  approve: z.boolean(),
  sqlHash: z.string().regex(/^[0-9a-f]{64}$/),
  rowsHash: z.string().regex(/^[0-9a-f]{64}$/),
});

app.get("/approvals", requireKey("approver"), async (req, res) => {
  const { tenant_id, name } = res.locals.caller as Caller;
  const list = await withTenant(tenant_id, async (c) => {
    const waiting = await c.query(
      "SELECT id FROM pending_actions WHERE status = 'pending' ORDER BY created_at LIMIT 20",
    );
    return { ids: waiting.rows.map((r) => r.id), ...(await recentAuto(c)) };
  });
  return res.json({ approver: name, ...list });
});

app.get("/approvals/:id", requireKey("approver"), async (req, res) => {
  const { tenant_id } = res.locals.caller as Caller;
  const id = req.params.id as string;
  if (!UUID_RE.test(id)) return res.status(404).json({ error: "not_found" });
  const view = await withTenant(tenant_id, (c) => previewAction(c, id));
  if (!view) return res.status(404).json({ error: "not_found" });
  return res.json(view);
});

app.post("/approvals/:id", requireKey("approver"), async (req, res) => {
  const caller = res.locals.caller as Caller;
  const id = req.params.id as string;
  if (!UUID_RE.test(id)) return res.status(404).json({ error: "not_found" });
  const body = DecideBody.safeParse(req.body);
  if (!body.success)
    return res
      .status(400)
      .json({ error: "approve, sqlHash, rowsHash required" });
  try {
    const d = await withTenant(caller.tenant_id, (c) =>
      decide(c, caller.tenant_id, id, caller, body.data),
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
