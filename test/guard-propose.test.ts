import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { db, redis, withTenant } from "../src/app.ts";
import { buildWrite, ChangeError, hashAction, previewAction, proposeWrite, type Change } from "../src/guard.ts";

const admin = new pg.Pool({
  connectionString: "postgresql://postgres:password123@localhost:5432/ag_db",
});

const tenantA = crypto.randomUUID();
const tenantB = crypto.randomUUID();
const customerA = crypto.randomUUID();
const invoiceA = crypto.randomUUID();

const PAY: Change = { action: "update", table: "invoices", where: { id: invoiceA }, values: { status: "paid" } };

before(async () => {
  await admin.query(
    "INSERT INTO tenants (id, name) VALUES ($1,'guard-a'), ($2,'guard-b')",
    [tenantA, tenantB],
  );
  await admin.query(
    "INSERT INTO customers (id, tenant_id, name, phone) VALUES ($1,$2,'Kadri Tyres','9000000001')",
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
  const p = await withTenant(tenantA, (c) => proposeWrite(c, tenantA, PAY));

  assert.equal(p.preview.rowCount, 1);
  assert.equal(p.preview.rows[0].before!.status, "pending");
  assert.equal(p.preview.rows[0].after!.status, "paid");
  assert.equal(await invoiceStatus(), "pending", "dry run must not commit");

  const row = (await admin.query("SELECT * FROM pending_actions WHERE id = $1", [p.id])).rows[0];
  assert.equal(row.tenant_id, tenantA);
  assert.equal(row.status, "pending");
  assert.deepEqual(row.args, ["paid", invoiceA]);
  assert.equal(row.sql_hash, hashAction(row.sql_text, row.args));
  assert.equal(row.sql_hash, p.sqlHash);
});

test("cross-tenant: tenant B's dry run can't see or touch tenant A's invoice", async () => {
  const p = await withTenant(tenantB, (c) => proposeWrite(c, tenantB, PAY));
  assert.equal(p.preview.rowCount, 0);
  assert.equal(await invoiceStatus(), "pending");
});

const refused: [string, unknown][] = [
  ["table that is not on the list", { action: "delete", table: "audit_log", where: { id: "x" } }],
  ["SQL in the table name", { action: "delete", table: "invoices; DROP TABLE invoices", where: { id: "x" } }],
  ["inherited object name as a table", { action: "delete", table: "constructor", where: { id: "x" } }],
  ["tenant_id in values", { action: "update", table: "invoices", where: { id: "x" }, values: { tenant_id: tenantB } }],
  ["tenant_id in where", { action: "delete", table: "invoices", where: { tenant_id: tenantB } }],
  ["SQL in a column name", { action: "update", table: "invoices", where: { "id = id OR id": "x" }, values: { status: "paid" } }],
  ["update without where", { action: "update", table: "invoices", values: { status: "paid" } }],
  ["delete with empty where", { action: "delete", table: "invoices", where: {} }],
  ["where null", { action: "delete", table: "customers", where: { phone: null } }],
  ["insert with where", { action: "insert", table: "customers", where: { id: "x" }, values: { name: "x" } }],
  ["delete with values", { action: "delete", table: "customers", where: { id: "x" }, values: { name: "x" } }],
];
for (const [name, change] of refused) {
  test(`refused before any SQL is built: ${name}`, () => {
    assert.throws(() => buildWrite(tenantA, change as Change), ChangeError);
  });
}

test("SQL inside a value stays plain text", async () => {
  const evil = "x'; DELETE FROM invoices; --";
  const p = await withTenant(tenantA, (c) =>
    proposeWrite(c, tenantA, { ...PAY, values: { status: evil } }),
  );
  assert.equal(p.preview.rows[0].after!.status, evil);
  assert.equal(await invoiceStatus(), "pending");
});

const stored = async (sql: string) => {
  const id = crypto.randomUUID();
  await admin.query(
    "INSERT INTO pending_actions (id, tenant_id, sql_text, sql_hash) VALUES ($1,$2,$3,$4)",
    [id, tenantA, sql, hashAction(sql, [])],
  );
  return withTenant(tenantA, (c) => previewAction(c, id));
};

test("stored SQL that is not one plain write never runs", async () => {
  await assert.rejects(stored("SET LOCAL app.tenant_id = 'x'"), /only INSERT, UPDATE or DELETE/);
  await assert.rejects(stored("COMMIT"), /only INSERT, UPDATE or DELETE/);
  await assert.rejects(stored("DELETE FROM invoices; DELETE FROM customers"), /multiple commands/);
});

test("a slow write is cut off", async () => {
  await assert.rejects(stored("DELETE FROM invoices WHERE pg_sleep(5) IS NULL"), /statement timeout/);
});
