import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { db, redis } from "../src/app.ts";
import { buildMcpServer } from "../src/mcp.ts";

// Talks to the gateway over the real MCP protocol, as an agent would.

const admin = new pg.Pool({
  connectionString: "postgresql://postgres:password123@localhost:5432/ag_db",
});

const tenantA = crypto.randomUUID();
const tenantB = crypto.randomUUID();
const custA = crypto.randomUUID();
const custB = crypto.randomUUID();
const invA = crypto.randomUUID();
const invB = crypto.randomUUID();

const agent = new Client({ name: "test-agent", version: "1.0.0" });

before(async () => {
  await admin.query("INSERT INTO tenants (id, name) VALUES ($1,'mcp-a'), ($2,'mcp-b')", [tenantA, tenantB]);
  await admin.query(
    "INSERT INTO customers (id, tenant_id, name, phone) VALUES ($1,$2,'Asha','9000000011'), ($3,$4,'Bala','9000000012')",
    [custA, tenantA, custB, tenantB],
  );
  await admin.query(
    "INSERT INTO invoices (id, tenant_id, customer_id, amount_paise) VALUES ($1,$2,$3,100000), ($4,$5,$6,200000)",
    [invA, tenantA, custA, invB, tenantB, custB],
  );
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await buildMcpServer(tenantA).connect(serverSide); // operator bound this server to tenant A
  await agent.connect(clientSide);
});

after(async () => {
  await agent.close();
  for (const t of ["pending_actions", "invoices", "customers"]) {
    await admin.query(`DELETE FROM ${t} WHERE tenant_id IN ($1,$2)`, [tenantA, tenantB]);
  }
  await admin.query("DELETE FROM tenants WHERE id IN ($1,$2)", [tenantA, tenantB]);
  await admin.end();
  await db.end();
  await redis.quit();
});

const parse = (r: any) => JSON.parse(r.content[0].text);

test("agent sees exactly 3 tools, none takes a tenant, none approves", async () => {
  const { tools } = await agent.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ["list_invoices", "propose_write", "search_docs"]);
  for (const t of tools) {
    const params = Object.keys((t.inputSchema as any).properties ?? {});
    assert.ok(!params.some((p) => /tenant/i.test(p)), `${t.name} must not take a tenant`);
  }
});

test("list_invoices only shows the server's tenant", async () => {
  const rows = parse(await agent.callTool({ name: "list_invoices", arguments: {} }));
  assert.deepEqual(rows.map((r: any) => r.id), [invA]);
});

test("propose_write: agent gets only id + status; row filed under server's tenant; nothing ran", async () => {
  const r = await agent.callTool({
    name: "propose_write",
    arguments: { sql: "UPDATE invoices SET status = $1 WHERE id = $2 RETURNING *", args: ["paid", invA] },
  });
  assert.ok(!r.isError, JSON.stringify(r.content));
  const out = parse(r);
  assert.deepEqual(Object.keys(out).sort(), ["id", "status"], "no preview, no rows, no hash for the agent");
  assert.equal(out.status, "pending");

  const row = (await admin.query("SELECT tenant_id, status FROM pending_actions WHERE id = $1", [out.id])).rows[0];
  assert.equal(row.tenant_id, tenantA);
  assert.equal(row.status, "pending");
  const inv = (await admin.query("SELECT status FROM invoices WHERE id = $1", [invA])).rows[0];
  assert.equal(inv.status, "pending");
});

test("propose_write: two statements come back as a tool error, nothing filed", async () => {
  const before = (await admin.query("SELECT count(*)::int AS n FROM pending_actions WHERE tenant_id = $1", [tenantA])).rows[0].n;
  const r = await agent.callTool({
    name: "propose_write",
    arguments: { sql: "UPDATE invoices SET status = 'paid'; DELETE FROM invoices", args: [] },
  });
  assert.equal(r.isError, true);
  const after = (await admin.query("SELECT count(*)::int AS n FROM pending_actions WHERE tenant_id = $1", [tenantA])).rows[0].n;
  assert.equal(after, before);
});
