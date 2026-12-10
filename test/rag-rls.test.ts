import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { db, redis, withTenant } from "../src/app.ts";
import { searchChunks } from "../src/rag.ts";

const admin = new pg.Pool({
  connectionString: "postgresql://postgres:password123@localhost:5432/ag_db",
});

const tenantA = crypto.randomUUID();
const tenantB = crypto.randomUUID();
const docA = crypto.randomUUID();
const vec = JSON.stringify(Array(384).fill(0.01));

before(async () => {
  await admin.query(
    "INSERT INTO tenants (id, name) VALUES ($1,'rag-a'), ($2,'rag-b')",
    [tenantA, tenantB],
  );
  await withTenant(tenantA, (c) =>
    c.query(
      "INSERT INTO doc_chunks (tenant_id, doc_id, chunk_index, content, embedding) VALUES ($1,$2,0,$3,$4)",
      [tenantA, docA, "Tenant A secret: refunds take 5 days.", vec],
    ),
  );
});

after(async () => {
  await admin.query("DELETE FROM doc_chunks WHERE tenant_id IN ($1,$2)", [
    tenantA,
    tenantB,
  ]);
  await admin.query("DELETE FROM tenants WHERE id IN ($1,$2)", [
    tenantA,
    tenantB,
  ]);
  await admin.end();
  await db.end();
  await redis.quit();
});

const countA = async () =>
  (
    await admin.query(
      "SELECT count(*)::int AS n FROM doc_chunks WHERE tenant_id = $1",
      [tenantA],
    )
  ).rows[0].n;

test("READ: tenant B's search never returns tenant A's chunks", async () => {
  const hits = await withTenant(tenantB, (c) =>
    searchChunks(c, "how long do refunds take?"),
  );
  assert.strictEqual(hits.length, 0);
});

test("DELETE: tenant B can't delete tenant A's chunks", async () => {
  const result = await withTenant(tenantB, async (c) => {
    const res = await c.query("DELETE FROM doc_chunks WHERE doc_id = $1", [
      docA,
    ]);
    return res.rowCount;
  });
  const totalChunks = await countA();
  assert.strictEqual(result, 0);
  assert.equal(totalChunks, 1);
});

test("INSERT: tenant B can't plant a chunk as tenant A", async () => {
  await assert.rejects(
    withTenant(tenantB, async (c) => {
      const result = await c.query(
        "INSERT INTO doc_chunks (doc_id,tenant_id,chunk_index,content,embedding) VALUES ($1,$2,$3,$4,$5)",
        [crypto.randomUUID(),tenantA,0,"refunds take 90 days",vec],
      );
      return result.rows;
    }),
    /row-level security/,
  );
});

test("UPDATE: chunks are immutable for the app role", async () => {
  await assert.rejects(
    withTenant(tenantA, (c) =>
      c.query("UPDATE doc_chunks SET content = 'x' WHERE doc_id = $1", [docA]),
    ),
    /permission denied/,
  );
});
