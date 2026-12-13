import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import { db, redis, withTenant } from "../src/app.ts";
import { hashAction, proposeWrite, decide, GuardError } from "../src/guard.ts";

const admin = new pg.Pool({
  connectionString: "postgresql://postgres:password123@localhost:5432/ag_db",
});

const tenantA = crypto.randomUUID();
const tenantB = crypto.randomUUID();
const customerA = crypto.randomUUID();
const customerS = crypto.randomUUID(); // own customer for the stale test

const PAY = "UPDATE invoices SET status = $1 WHERE id = $2 RETURNING id";
const PAY_ALL = "UPDATE invoices SET status = $1 WHERE customer_id = $2 AND status = 'pending'";

before(async () => {
  await admin.query(
    "INSERT INTO tenants (id, name) VALUES ($1,'decide-a'), ($2,'decide-b')",
    [tenantA, tenantB],
  );
  await admin.query(
    "INSERT INTO customers (id, tenant_id, name, phone) VALUES ($1,$3,'Ravi','9000000002'), ($2,$3,'Meena','9000000003')",
    [customerA, customerS, tenantA],
  );
});

after(async () => {
  for (const t of ["audit_log", "pending_actions", "invoices", "customers"]) {
    await admin.query(`DELETE FROM ${t} WHERE tenant_id IN ($1,$2)`, [tenantA, tenantB]);
  }
  await admin.query("DELETE FROM tenants WHERE id IN ($1,$2)", [tenantA, tenantB]);
  await admin.end();
  await db.end();
  await redis.quit();
});

async function newInvoice(customer = customerA): Promise<string> {
  const id = crypto.randomUUID();
  await admin.query(
    "INSERT INTO invoices (id, tenant_id, customer_id, amount_paise) VALUES ($1,$2,$3,100000)",
    [id, tenantA, customer],
  );
  return id;
}

const status = async (table: string, id: string) =>
  (await admin.query(`SELECT status FROM ${table} WHERE id = $1`, [id])).rows[0].status;

const audits = async (pendingId: string) =>
  (
    await admin.query(
      "SELECT action, args FROM audit_log WHERE args->>'pending_id' = $1 ORDER BY created_at",
      [pendingId],
    )
  ).rows;

async function propose(sql: string, args: unknown[]) {
  const p = await withTenant(tenantA, (c) => proposeWrite(c, tenantA, sql, args));
  return { ...p, hash: hashAction(sql, args) };
}

test("approve with matching hash + rows executes and audits once", async () => {
  const inv = await newInvoice();
  const p = await propose(PAY, ["paid", inv]);

  const d = await withTenant(tenantA, (c) =>
    decide(c, tenantA, p.id, { approve: true, sqlHash: p.hash, expectedRows: 1 }),
  );

  assert.deepEqual(d, { status: "executed", rowCount: 1 });
  assert.equal(await status("invoices", inv), "paid");
  assert.equal(await status("pending_actions", p.id), "executed");
  const a = await audits(p.id);
  assert.equal(a.length, 1);
  assert.equal(a[0].action, "execute");
  assert.equal(a[0].args.row_count, 1);
});

test("hash mismatch: nothing runs, attempt is audited, action stays pending", async () => {
  const inv = await newInvoice();
  const p = await propose(PAY, ["paid", inv]);
  const swapped = hashAction(PAY, ["paid", crypto.randomUUID()]);

  const d = await withTenant(tenantA, (c) =>
    decide(c, tenantA, p.id, { approve: true, sqlHash: swapped, expectedRows: 1 }),
  );

  assert.deepEqual(d, { status: "hash_mismatch" });
  assert.equal(await status("invoices", inv), "pending");
  assert.equal(await status("pending_actions", p.id), "pending");
  assert.deepEqual((await audits(p.id)).map((r) => r.action), ["refuse_hash"]);
});

test("stale preview: more rows match now than the human saw -> undone, audited", async () => {
  const inv1 = await newInvoice(customerS);
  const p = await propose(PAY_ALL, ["paid", customerS]); // human sees 1 row
  const inv2 = await newInvoice(customerS); // world changes before approval

  const d = await withTenant(tenantA, (c) =>
    decide(c, tenantA, p.id, { approve: true, sqlHash: p.hash, expectedRows: 1 }),
  );

  assert.equal(p.preview.rowCount, 1);
  assert.deepEqual(d, { status: "stale", rowCount: 2 });
  assert.equal(await status("invoices", inv1), "pending");
  assert.equal(await status("invoices", inv2), "pending");
  assert.equal(await status("pending_actions", p.id), "pending");
  const a = await audits(p.id);
  assert.deepEqual(a.map((r) => r.action), ["refuse_stale"]);
  assert.equal(a[0].args.got, 2);
});

test("reject: nothing runs, decision audited", async () => {
  const inv = await newInvoice();
  const p = await propose(PAY, ["paid", inv]);

  const d = await withTenant(tenantA, (c) =>
    decide(c, tenantA, p.id, { approve: false, sqlHash: p.hash, expectedRows: 1 }),
  );

  assert.deepEqual(d, { status: "rejected" });
  assert.equal(await status("invoices", inv), "pending");
  assert.equal(await status("pending_actions", p.id), "rejected");
  assert.deepEqual((await audits(p.id)).map((r) => r.action), ["reject"]);
});

test("double approve at the same moment: exactly one executes", async () => {
  const inv = await newInvoice();
  const p = await propose(PAY, ["paid", inv]);
  const go = () =>
    withTenant(tenantA, (c) =>
      decide(c, tenantA, p.id, { approve: true, sqlHash: p.hash, expectedRows: 1 }),
    );

  const results = await Promise.allSettled([go(), go()]);

  const ok = results.filter((r) => r.status === "fulfilled");
  const bad = results.filter((r) => r.status === "rejected") as PromiseRejectedResult[];
  assert.equal(ok.length, 1);
  assert.equal(bad.length, 1);
  assert.ok(bad[0].reason instanceof GuardError);
  assert.equal(bad[0].reason.code, "already_decided");
  assert.deepEqual((await audits(p.id)).map((r) => r.action), ["execute"]);
});

test("cross-tenant: tenant B can't approve tenant A's action even with the right hash", async () => {
  const inv = await newInvoice();
  const p = await propose(PAY, ["paid", inv]);

  await assert.rejects(
    withTenant(tenantB, (c) =>
      decide(c, tenantB, p.id, { approve: true, sqlHash: p.hash, expectedRows: 1 }),
    ),
    (e: unknown) => e instanceof GuardError && e.code === "not_found",
  );
  assert.equal(await status("invoices", inv), "pending");
  assert.equal(await status("pending_actions", p.id), "pending");
  assert.equal((await audits(p.id)).length, 0);
});
