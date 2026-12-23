import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import type { Server } from "node:http";
import { app, db, redis, withTenant } from "../src/app.ts";
import { proposeWrite } from "../src/guard.ts";
import { createKey } from "../src/keys.ts";

const admin = new pg.Pool({
  connectionString: "postgresql://postgres:password123@localhost:5432/ag_db",
});

const tenantA = crypto.randomUUID();
const tenantB = crypto.randomUUID();
const custA = crypto.randomUUID();

let server: Server;
let base = "";
let keyA = "";
let keyB = "";
let appKeyA = "";
let appKeyB = "";

before(async () => {
  await admin.query("INSERT INTO tenants (id, name) VALUES ($1,'appr-a'), ($2,'appr-b')", [tenantA, tenantB]);
  await admin.query("INSERT INTO customers (id, tenant_id, name, phone) VALUES ($1,$2,'Ravi','9000000021')", [custA, tenantA]);
  keyA = await createKey(admin, tenantA, "approver", "Ravi");
  keyB = await createKey(admin, tenantB, "approver", "Meena");
  appKeyA = await createKey(admin, tenantA, "app", "website");
  appKeyB = await createKey(admin, tenantB, "app", "website");
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});

after(async () => {
  server.close();
  for (const t of ["api_keys", "audit_log", "pending_actions", "doc_chunks", "invoices", "customers"]) {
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

async function proposePayAll(): Promise<string> {
  const p = await withTenant(tenantA, (c) => 
    proposeWrite(c, tenantA, {
      action: "update",
      table: "invoices",
      where: { customer_id: custA, status: "pending" },
      values: { status: "paid" },
    }),
  );
  return p.id;
}

function call(method: string, id: string, opts: { key?: string | null; body?: unknown } = {}) {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.key !== null) headers.authorization = `Bearer ${opts.key ?? keyA}`;
  return fetch(`${base}/approvals/${id}`, {
    method,
    headers,
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
}

test("no key or an unknown key -> 401; app key -> 403", async () => {
  const id = await proposePayAll();
  for (const key of [null, "", "agk_wrong", keyA + "x", keyA.slice(0, -1)]) {
    assert.equal((await call("GET", id, { key })).status, 401, `key=${key}`);
  }
  assert.equal((await call("GET", id, { key: appKeyA })).status, 403);
  assert.equal((await call("POST", id, { key: appKeyA, body: {} })).status, 403);
});

test("a revoked key stops working", async () => {
  const id = await proposePayAll();
  const key = await createKey(admin, tenantA, "approver", "leaver");
  assert.equal((await call("GET", id, { key })).status, 200);
  await admin.query("UPDATE api_keys SET revoked_at = NOW() WHERE tenant_id = $1 AND name = 'leaver'", [tenantA]);
  assert.equal((await call("GET", id, { key })).status, 401);
});

test("the key decides the shop for /docs and /ask, whatever the headers say", async () => {
  const post = (path: string, key: string | null, body: unknown) =>
    fetch(base + path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-tenant-id": tenantA,
        ...(key && { authorization: `Bearer ${key}` }),
      },
      body: JSON.stringify(body),
    });
  const text = "The safe code for shop A is 4471.";
  assert.equal((await post("/docs", null, { text })).status, 401);
  assert.equal((await post("/ask", null, { question: text })).status, 401);
  assert.equal((await post("/ask", keyA, { question: text })).status, 403);
  assert.equal((await post("/docs", appKeyA, { text })).status, 201);
  assert.equal((await (await post("/ask", appKeyA, { question: text })).json()).answer, text);
  assert.equal((await (await post("/ask", appKeyB, { question: text })).json()).answer, null);
});

test("the app's database role cannot read keys, only look one up", async () => {
  await assert.rejects(db.query("SELECT * FROM api_keys"), /permission denied/);
});

test("GET shows a FRESH dry run (rows added after propose are counted), and changes nothing", async () => {
  await admin.query("UPDATE invoices SET status = 'paid' WHERE tenant_id = $1", [tenantA]);
  const inv1 = await newInvoice();
  const id = await proposePayAll();
  const inv2 = await newInvoice();

  const r = await call("GET", id);
  assert.equal(r.status, 200);
  const view = await r.json();
  assert.match(view.sql_text, /^UPDATE invoices /);
  assert.deepEqual(view.args, ["paid", custA, "pending"]);
  assert.match(view.sql_hash, /^[0-9a-f]{64}$/);
  assert.equal(view.preview.rowCount, 2, "fresh, not the stored 1");
  assert.deepEqual(view.customers, { [custA]: "Ravi" });
  assert.deepEqual(view.preview.rows.map((r: any) => [r.before.status, r.after.status]), [["pending", "paid"], ["pending", "paid"]]);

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

  const body = { approve: true, sqlHash: view.sql_hash, rowsHash: view.preview.rowsHash };
  const r1 = await call("POST", id, { body });
  assert.equal(r1.status, 200);
  assert.deepEqual(await r1.json(), { status: "executed", rowCount: 1 });
  const s = (await admin.query("SELECT status FROM invoices WHERE id = $1", [inv])).rows[0].status;
  assert.equal(s, "paid");
  const log = (await admin.query("SELECT args FROM audit_log WHERE args->>'pending_id' = $1", [id])).rows[0].args;
  assert.equal(log.approver_name, "Ravi", "the log names the person, taken from the key");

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
  assert.equal((await call("POST", id, { body: { approve: true, rowsHash: view.preview.rowsHash } })).status, 400, "hash is required");

  const stale = await call("POST", id, {
    body: { approve: true, sqlHash: view.sql_hash, rowsHash: "0".repeat(64) },
  });
  assert.equal(stale.status, 409);
  assert.equal((await stale.json()).status, "stale");

  assert.equal((await call("GET", id, { key: keyB })).status, 404);
  assert.equal(
    (await call("POST", id, { key: keyB, body: { approve: true, sqlHash: view.sql_hash, rowsHash: view.preview.rowsHash } })).status,
    404,
  );
});

test("the waiting list needs an approver key, shows only this shop, and drops decided requests", async () => {
  const list = (key?: string) =>
    fetch(`${base}/approvals`, { headers: key ? { authorization: `Bearer ${key}` } : {} });
  await admin.query("UPDATE pending_actions SET status = 'rejected' WHERE tenant_id = $1", [tenantA]);
  const first = await proposePayAll();
  const second = await proposePayAll();

  assert.equal((await list()).status, 401);
  assert.equal((await list(appKeyA)).status, 403);
  assert.deepEqual(await (await list(keyB)).json(), { approver: "Meena", ids: [], auto: [], autoTotal: 0, customers: {} });
  assert.deepEqual(await (await list(keyA)).json(), { approver: "Ravi", ids: [first, second], auto: [], autoTotal: 0, customers: {} });

  const view = await (await call("GET", first)).json();
  const no = await call("POST", first, {
    body: { approve: false, sqlHash: view.sql_hash, rowsHash: view.preview.rowsHash },
  });
  assert.equal(no.status, 200);
  assert.deepEqual((await (await list(keyA)).json()).ids, [second]);
});

test("the approval page is served with a policy that blocks injected scripts", async () => {
  const r = await fetch(`${base}/approve`);
  assert.equal(r.status, 200);
  const policy = r.headers.get("content-security-policy") ?? "";
  assert.match(policy, /default-src 'none'; script-src 'self';/);
  assert.match(policy, /frame-ancestors 'none'/);
  assert.doesNotMatch(policy, /unsafe-inline/);
});
