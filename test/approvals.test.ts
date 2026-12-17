import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import type { Server } from "node:http";
import { app, db, redis, withTenant } from "../src/app.ts";
import { proposeWrite } from "../src/guard.ts";

const SECRET = "test-approver-secret";
process.env.APPROVER_SECRET = SECRET;

const admin = new pg.Pool({
  connectionString: "postgresql://postgres:password123@localhost:5432/ag_db",
});

const tenantA = crypto.randomUUID();
const tenantB = crypto.randomUUID();
const custA = crypto.randomUUID();

let server: Server;
let base = "";

before(async () => {
  await admin.query("INSERT INTO tenants (id, name) VALUES ($1,'appr-a'), ($2,'appr-b')", [tenantA, tenantB]);
  await admin.query("INSERT INTO customers (id, tenant_id, name, phone) VALUES ($1,$2,'Ravi','9000000021')", [custA, tenantA]);
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});

after(async () => {
  server.close();
  for (const t of ["audit_log", "pending_actions", "invoices", "customers"]) {
    await admin.query(`DELETE FROM ${t} WHERE tenant_id IN ($1,$2)`, [tenantA, tenantB]);
  }
  await admin.query("DELETE FROM tenants WHERE id IN ($1,$2)", [tenantA, tenantB]);
  await admin.end();
  await db.end();
  await redis.quit();
});

async function newInvoice(): Promise<string> {
  const id = crypto.randomUUID();
  await admin.query("INSERT INTO invoices (id, tenant_id, customer_id, amount_paise) VALUES ($1,$2,$3,100000)", [id, tenantA, custA]);
  return id;
}

const PAY_ALL = "UPDATE invoices SET status = $1 WHERE customer_id = $2 AND status = 'pending'";

async function proposePayAll(): Promise<string> {
  const p = await withTenant(tenantA, (c) => proposeWrite(c, tenantA, PAY_ALL, ["paid", custA]));
  return p.id;
}

function call(method: string, id: string, opts: { secret?: string | null; tenant?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = { "content-type": "application/json", "x-tenant-id": opts.tenant ?? tenantA };
  if (opts.secret !== null) headers["x-approver-secret"] = opts.secret ?? SECRET;
  return fetch(`${base}/approvals/${id}`, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
}

test("no secret, wrong secret, wrong-length secret -> 401 (never 500)", async () => {
  const id = await proposePayAll();
  for (const secret of [null, "", "test-approver-secreX", "short", SECRET + "-longer"]) {
    const r = await call("GET", id, { secret });
    assert.equal(r.status, 401, `secret=${secret}`);
  }
});

test("APPROVER_SECRET unset on the server -> everyone refused", async () => {
  const id = await proposePayAll();
  delete process.env.APPROVER_SECRET;
  try {
    assert.equal((await call("GET", id)).status, 401);
    assert.equal((await call("GET", id, { secret: "" })).status, 401);
  } finally {
    process.env.APPROVER_SECRET = SECRET;
  }
});

test("GET shows a FRESH dry run (rows added after propose are counted), and changes nothing", async () => {
  await admin.query("UPDATE invoices SET status = 'paid' WHERE tenant_id = $1", [tenantA]); // clean slate
  const inv1 = await newInvoice();
  const id = await proposePayAll(); // at propose time: 1 row
  const inv2 = await newInvoice(); // world changes

  const r = await call("GET", id);
  assert.equal(r.status, 200);
  const view = await r.json();
  assert.equal(view.sql_text, PAY_ALL);
  assert.deepEqual(view.args, ["paid", custA]);
  assert.match(view.sql_hash, /^[0-9a-f]{64}$/);
  assert.equal(view.preview.rowCount, 2, "fresh, not the stored 1");

  for (const inv of [inv1, inv2]) {
    const s = (await admin.query("SELECT status FROM invoices WHERE id = $1", [inv])).rows[0].status;
    assert.equal(s, "pending", "looking must not change anything");
  }
});

test("approve with what the screen showed -> 200 executed; again -> 409", async () => {
  await admin.query("UPDATE invoices SET status = 'paid' WHERE tenant_id = $1", [tenantA]);
  const inv = await newInvoice();
  const id = await proposePayAll();
  const view = await (await call("GET", id)).json();

  const body = { approve: true, sqlHash: view.sql_hash, expectedRows: view.preview.rowCount };
  const r1 = await call("POST", id, { body });
  assert.equal(r1.status, 200);
  assert.deepEqual(await r1.json(), { status: "executed", rowCount: 1 });
  const s = (await admin.query("SELECT status FROM invoices WHERE id = $1", [inv])).rows[0].status;
  assert.equal(s, "paid");

  const r2 = await call("POST", id, { body });
  assert.equal(r2.status, 409);

  const again = await (await call("GET", id)).json();
  assert.equal(again.status, "executed");
  assert.equal(again.preview, null);
});

test("bad body -> 400; stale -> 409; other tenant -> 404", async () => {
  const id = await proposePayAll();
  const view = await (await call("GET", id)).json();

  assert.equal((await call("POST", id, { body: { approve: "yes" } })).status, 400);
  assert.equal((await call("POST", id, { body: { approve: true, expectedRows: 1 } })).status, 400, "hash is required");

  const stale = await call("POST", id, {
    body: { approve: true, sqlHash: view.sql_hash, expectedRows: view.preview.rowCount + 5 },
  });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).status, "stale");

  assert.equal((await call("GET", id, { tenant: tenantB })).status, 404);
  assert.equal(
    (await call("POST", id, { tenant: tenantB, body: { approve: true, sqlHash: view.sql_hash, expectedRows: 0 } })).status,
    404,
  );
});
