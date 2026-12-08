import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { db, redis, withTenant } from "../src/app.ts";

const admin = new pg.Pool({
  connectionString: "postgresql://postgres:password123@localhost:5432/ag_db",
});

const tenantAId = crypto.randomUUID();
const tenantBId = crypto.randomUUID();
const customerAId = crypto.randomUUID();
const customerBId = crypto.randomUUID();
const invoiceAId = crypto.randomUUID();
const invoiceBId1 = crypto.randomUUID();
const invoiceBId2 = crypto.randomUUID();

before(async () => {
  await admin.query("INSERT INTO tenants (id, name) VALUES ($1,$2)", [
    tenantAId,
    "Josh",
  ]);
  await admin.query(
    "INSERT INTO customers (id, tenant_id, name, phone) VALUES ($1,$2,$3,$4)",
    [customerAId, tenantAId, "simon", "+91987654321"],
  );
  await admin.query(
    "INSERT INTO invoices (id, tenant_id, customer_id, amount_paise) VALUES ($1,$2,$3,$4)",
    [invoiceAId, tenantAId, customerAId, 99999],
  );

  await admin.query("INSERT INTO tenants (id, name) VALUES ($1,$2)", [
    tenantBId,
    "Ravi",
  ]);
  await admin.query(
    "INSERT INTO customers (id, tenant_id, name, phone) VALUES ($1,$2,$3,$4)",
    [customerBId, tenantBId, "tobi", "+91987654322"],
  );
  await admin.query(
    "INSERT INTO invoices (id, tenant_id, customer_id, amount_paise) VALUES ($1,$2,$3,$4)",
    [invoiceBId1, tenantBId, customerBId, 111111],
  );
  await admin.query(
    "INSERT INTO invoices (id, tenant_id, customer_id, amount_paise) VALUES ($1,$2,$3,$4)",
    [invoiceBId2, tenantBId, customerBId, 222222],
  );
});

after(async () => {
  await admin.query("DELETE FROM invoices WHERE id = $1", [invoiceAId]);
  await admin.query("DELETE FROM invoices WHERE id = $1", [invoiceBId1]);
  await admin.query("DELETE FROM invoices WHERE id = $1", [invoiceBId2]);
  await admin.query("DELETE FROM customers WHERE id = $1", [customerAId]);
  await admin.query("DELETE FROM customers WHERE id = $1", [customerBId]);
  await admin.query("DELETE FROM tenants WHERE id = $1", [tenantAId]);
  await admin.query("DELETE FROM tenants WHERE id = $1", [tenantBId]);
  await admin.end();
  await db.end();
  await redis.quit();
});

test("no tenant set -> sees 0 invoices", async () => {
  const result = await db.query("SELECT count(*)::int AS n FROM invoices");
  assert.equal(result.rows[0].n, 0);
});

test("tenant A sees only its own invoice", async () => {
  const invoices = await withTenant(tenantAId, async (client) => {
    const result = await client.query("SELECT * FROM invoices");
    return result;
  });
  assert.strictEqual(invoices.rows.length, 1);
  assert.equal(invoices.rows[0]?.id, invoiceAId);
});

test("tenant A can't update or delete tenant B's invoice", async () => {
  const updateInvoice = await withTenant(tenantAId, async (client) => {
    const result = await client.query(
      "UPDATE invoices SET status = 'void' WHERE id = $1",
      [invoiceBId1],
    );
    return result.rowCount;
  });
  assert.strictEqual(updateInvoice, 0);
  const deleteInvoice = await withTenant(tenantAId, async (client) => {
    const result = await client.query("DELETE FROM invoices WHERE id = $1", [
      invoiceBId1,
    ]);
    return result.rowCount;
  });
  assert.strictEqual(deleteInvoice, 0);
});

test("tenant A can't insert a row for tenant B", async () => {
  await assert.rejects(
    withTenant(tenantAId, async (client) => {
      const result = await client.query(
        "INSERT INTO invoices (id, tenant_id, customer_id, amount_paise) VALUES ($1,$2,$3,$4)",
        [crypto.randomUUID(), tenantBId, customerBId, 292929],
      );
      return result.rows;
    }),
    /row-level security/,
  );
});

test("superuser bypass RLS", async () => {
  const invoices = await admin.query(
    "SELECT COUNT(*)::int AS n FROM invoices WHERE  tenant_id IN ($1,$2)",
    [tenantAId, tenantBId],
  );
  assert.equal(invoices.rows[0].n, 3);
});
