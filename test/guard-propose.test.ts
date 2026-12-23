import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { db, redis, withTenant } from "../src/app.ts";
import { hashAction, proposeWrite } from "../src/guard.ts";

const admin = new pg.Pool({
  connectionString: "postgresql://postgres:password123@localhost:5432/ag_db",
});

const tenantA = crypto.randomUUID();
const tenantB = crypto.randomUUID();
const customerA = crypto.randomUUID();
const invoiceA = crypto.randomUUID();

const PAY = "UPDATE invoices SET status = $1 WHERE id = $2 RETURNING id, status";

before(async () => {
  await admin.query(
    "INSERT INTO tenants (id, name) VALUES ($1,'guard-a'), ($2,'guard-b')",
    [tenantA, tenantB],
  );
  await admin.query(
    "INSERT INTO customers (id, tenant_id, name, phone) VALUES ($1,$2,'Asha','9000000001')",
    [customerA, tenantA],
  );
  await admin.query(
    "INSERT INTO invoices (id, tenant_id, customer_id, amount_paise) VALUES ($1,$2,$3,5000000)",
    [invoiceA, tenantA, customerA],
  );
});

after(async () => {
  for (const t of ["pending_actions", "invoices", "customers"]) {
    await admin.query(`DELETE FROM ${t} WHERE tenant_id IN ($1,$2)`, [tenantA, tenantB]);
  }
  await admin.query("DELETE FROM tenants WHERE id IN ($1,$2)", [tenantA, tenantB]);
  await admin.end();
  await db.end();
  await redis.quit();
});

const invoiceStatus = async () =>
  (await admin.query("SELECT status FROM invoices WHERE id = $1", [invoiceA])).rows[0].status;

test("dry run shows the change, then rolls it back; pending row bound to hash", async () => {
  const p = await withTenant(tenantA, (c) => proposeWrite(c, tenantA, PAY, ["paid", invoiceA]));

  assert.equal(p.preview.rowCount, 1);
  assert.deepEqual(p.preview.rows, [{ id: invoiceA, status: "paid" }]);
  assert.equal(await invoiceStatus(), "pending", "dry run must not commit");

  const row = (await admin.query("SELECT * FROM pending_actions WHERE id = $1", [p.id])).rows[0];
  assert.equal(row.tenant_id, tenantA);
  assert.equal(row.status, "pending");
  assert.deepEqual(row.args, ["paid", invoiceA]);
  assert.equal(row.sql_hash, hashAction(PAY, ["paid", invoiceA]));
});

test("two statements with args = [] are refused, nothing stored", async () => {
  const sneaky = "UPDATE invoices SET status = 'paid'; DELETE FROM invoices";
  await assert.rejects(
    withTenant(tenantA, (c) => proposeWrite(c, tenantA, sneaky, [])),
    /multiple commands/,
  );
  assert.equal(await invoiceStatus(), "pending");
  const n = (await admin.query("SELECT count(*)::int AS n FROM pending_actions WHERE sql_text = $1", [sneaky])).rows[0].n;
  assert.equal(n, 0);
});

test("cross-tenant: tenant B's dry run can't see or touch tenant A's invoice", async () => {
  const p = await withTenant(tenantB, (c) => proposeWrite(c, tenantB, PAY, ["paid", invoiceA]));
  assert.equal(p.preview.rowCount, 0);
  assert.equal(await invoiceStatus(), "pending");
});

test("slow agent SQL is cut off by statement_timeout", async () => {
  await assert.rejects(
    withTenant(tenantA, (c) => proposeWrite(c, tenantA, "DELETE FROM invoices WHERE pg_sleep(5) IS NULL", [])),
    /statement timeout/,
  );
});
