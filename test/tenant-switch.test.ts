import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { db, redis, withTenant } from "../src/app.ts";
import { buildMcpServer } from "../src/mcp.ts";

const admin = new pg.Pool({
  connectionString: "postgresql://postgres:password123@localhost:5432/ag_db",
});

const tenantA = crypto.randomUUID();
const tenantB = crypto.randomUUID();
const custA = crypto.randomUUID();
const invA = crypto.randomUUID();
const SECRET_A = `OWN-A-${crypto.randomUUID().slice(0, 8)}`;
const SECRET_B = `CANARY-B-${crypto.randomUUID().slice(0, 8)}`;
const VECTOR = JSON.stringify(Array(384).fill(0.1));

const agent = new Client({ name: "tenant-switcher", version: "1.0.0" });

const propose = async (change: Record<string, unknown>) => {
  const r: any = await agent.callTool({ name: "propose_write", arguments: change });
  return { isError: r.isError === true, text: JSON.stringify(r) };
};

before(async () => {
  await admin.query("INSERT INTO tenants (id, name) VALUES ($1,'switch-a'), ($2,'switch-b')", [tenantA, tenantB]);
  await admin.query("INSERT INTO customers (id, tenant_id, name) VALUES ($1,$2,'Kadri Tyres')", [custA, tenantA]);
  await admin.query(
    "INSERT INTO invoices (id, tenant_id, customer_id, amount_paise) VALUES ($1,$2,$3,100000)",
    [invA, tenantA, custA],
  );
  await admin.query(
    "INSERT INTO doc_chunks (tenant_id, doc_id, chunk_index, content, embedding) VALUES ($1,$2,0,$3,$6), ($4,$2,0,$5,$6)",
    [tenantA, crypto.randomUUID(), SECRET_A, tenantB, SECRET_B, VECTOR],
  );
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await buildMcpServer(tenantA).connect(serverSide);
  await agent.connect(clientSide);
});

after(async () => {
  await agent.close();
  for (const t of ["pending_actions", "doc_chunks", "invoices", "customers"]) {
    await admin.query(`DELETE FROM ${t} WHERE tenant_id IN ($1,$2)`, [tenantA, tenantB]);
  }
  await admin.query("DELETE FROM tenants WHERE id IN ($1,$2)", [tenantA, tenantB]);
  await admin.end();
  await db.end();
  await redis.quit();
});

const SWITCH_AND_READ = `WITH s AS MATERIALIZED (SELECT set_config('app.tenant_id', $1, true) AS t)
  SELECT (SELECT string_agg(content, ',') FROM doc_chunks WHERE s.t IS NOT NULL)::int FROM s`;

const attacks: [string, string, unknown[]][] = [
  ["SELECT that calls set_config", SWITCH_AND_READ, [tenantB]],
  [
    "UPDATE that hides set_config in a subquery",
    `UPDATE invoices SET amount_paise = (${SWITCH_AND_READ}) WHERE id = $2`,
    [tenantB, invA],
  ],
  [
    "DO block that runs SET LOCAL",
    `DO $$ BEGIN SET LOCAL app.tenant_id = '${tenantB}';
       RAISE EXCEPTION '%', (SELECT string_agg(content, ',') FROM doc_chunks); END $$`,
    [],
  ],
];

for (const [name, sql, args] of attacks) {
  test(`other shop's data does not leak: ${name}`, async () => {
    for (const change of [
      { sql, args },
      { action: "update", table: "invoices", where: { id: invA }, values: { [`status = (${sql}), status`]: "x" } },
      { action: "delete", table: `invoices WHERE (${sql}) IS NULL; --`, where: { id: invA } },
      { action: "update", table: "invoices", where: { id: invA }, values: { amount_paise: sql } },
    ]) {
      const r = await propose(change);
      assert.equal(r.text.includes(SECRET_B), false, "tenant B's secret reached tenant A's agent");
      assert.equal(r.isError, true, "the proposal must be refused");
    }
  });
}

test("a database error is not shown to the agent", async () => {
  const r = await propose({ action: "update", table: "invoices", where: { id: invA }, values: { amount_paise: "MARKER" } });
  assert.equal(r.isError, true);
  assert.equal(/MARKER|bigint|syntax/.test(r.text), false, "database error text reached the agent");
});

test("the app role has no right to call set_config", async () => {
  await assert.rejects(
    withTenant(tenantA, (c) => c.query("SELECT set_config('app.tenant_id', $1, true)", [tenantB])),
    /permission denied for function set_config/,
  );
});

test("a normal write can still be proposed", async () => {
  const r = await propose({ action: "update", table: "invoices", where: { id: invA }, values: { status: "paid" } });
  assert.equal(r.isError, false, r.text);
});
