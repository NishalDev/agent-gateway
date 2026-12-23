import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import pg from "pg";
import { app, db, redis } from "../src/app.ts";
import { createKey } from "../src/keys.ts";

type Q = { q: string; expect: string | null };
const { docs, questions } = JSON.parse(
  readFileSync(new URL("./evals/questions.json", import.meta.url), "utf8"),
) as { docs: string[]; questions: Q[] };

const admin = new pg.Pool({
  connectionString: "postgresql://postgres:password123@localhost:5432/ag_db",
});
const tenantId = crypto.randomUUID();
const emptyTenant = crypto.randomUUID();
let key = "";
let emptyKey = "";
const server = app.listen(0);
await once(server, "listening");
const base = `http://localhost:${(server.address() as AddressInfo).port}`;

const post = (path: string, body: object) =>
  fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });

before(async () => {
  await admin.query("INSERT INTO tenants (id, name) VALUES ($1,'eval'), ($2,'eval-empty')", [tenantId, emptyTenant]);
  key = await createKey(admin, tenantId, "app", "evals");
  emptyKey = await createKey(admin, emptyTenant, "app", "evals");
  for (const text of docs)
    assert.equal((await post("/docs", { text })).status, 201);
});

after(async () => {
  await admin.query("DELETE FROM doc_chunks WHERE tenant_id = $1", [tenantId]);
  await admin.query("DELETE FROM api_keys WHERE tenant_id IN ($1,$2)", [tenantId, emptyTenant]);
  await admin.query("DELETE FROM tenants WHERE id IN ($1,$2)", [tenantId, emptyTenant]);
  await admin.end();
  await new Promise((r) => server.close(r));
  await db.end();
  await redis.quit();
});

test("RAG evals: right source for answerable, refusal for unanswerable", async () => {
  const rows = [];
  for (const { q, expect } of questions) {
    const body = await (await post("/ask", { question: q })).json();
    const best = body.sources[0]?.distance ?? null;
    const ok =
      expect === null
        ? body.answer === null
        : typeof body.answer === "string" && body.answer.includes(expect);
    rows.push({
      q,
      expect: expect ?? "(refuse)",
      best: best?.toFixed(3) ?? "-",
      ok,
    });
  }
  console.table(rows);
  const failed = rows.filter((r) => !r.ok).map((r) => r.q);
  assert.deepEqual(failed, [], `failed: ${failed.join(" | ")}`);
});

test("tenant with no docs → 200 refusal, not a 500", async () => {
  const res = await fetch(base + "/ask", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${emptyKey}` },
    body: JSON.stringify({ question: "How long do refunds take?" }),
  });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { answer: null, sources: [] });
});
