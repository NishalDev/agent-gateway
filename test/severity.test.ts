import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import pg from "pg";
import type { Server } from "node:http";
import { app, db, redis, withTenant } from "../src/app.ts";
import { AUTO_LIMIT, decide, GuardError, proposeWrite, type Change } from "../src/guard.ts";
import { createKey } from "../src/keys.ts";

const admin = new pg.Pool({
  connectionString: "postgresql://postgres:password123@localhost:5432/ag_db",
});

const shops: string[] = [];
let server: Server;

before(async () => {
  server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
});

after(async () => {
  server.close();
  for (const t of ["api_keys", "audit_log", "pending_actions", "invoices", "customers"]) {
    await admin.query(`DELETE FROM ${t} WHERE tenant_id = ANY($1)`, [shops]);
  }
  await admin.query("DELETE FROM tenants WHERE id = ANY($1)", [shops]);
  await admin.end();
  await db.end();
  await redis.quit();
});

async function newShop() {
  const shop = crypto.randomUUID();
  const customer = crypto.randomUUID();
  const invoice = crypto.randomUUID();
  shops.push(shop);
  await admin.query("INSERT INTO tenants (id, name) VALUES ($1,'severity')", [shop]);
  await admin.query("INSERT INTO customers (id, tenant_id, name, phone) VALUES ($1,$2,'Kardi Tyres','9000000041')", [customer, shop]);
  await admin.query("INSERT INTO invoices (id, tenant_id, customer_id, amount_paise) VALUES ($1,$2,$3,100000)", [invoice, shop, customer]);
  const propose = (change: Change) => withTenant(shop, (c) => proposeWrite(c, shop, change));
  const rename = (name: string): Change => ({ action: "update", table: "customers", where: { id: customer }, values: { name } });
  const read = async () => {
    const customers = await admin.query("SELECT name, phone FROM customers WHERE tenant_id = $1 ORDER BY phone", [shop]);
    const invoices = await admin.query("SELECT amount_paise::int, status FROM invoices WHERE tenant_id = $1 ORDER BY amount_paise", [shop]);
    return { customers: customers.rows, invoices: invoices.rows };
  };
  const log = async () =>
    (await admin.query("SELECT action, args FROM audit_log WHERE tenant_id = $1 ORDER BY created_at", [shop])).rows;
  return { shop, customer, invoice, propose, rename, read, log };
}
type Shop = Awaited<ReturnType<typeof newShop>>;

const runsAlone: [string, (s: Shop) => Change, (data: Awaited<ReturnType<Shop["read"]>>) => void][] = [
  ["fixing one customer's name", (s) => s.rename("Kadri Tyres"), (d) => assert.equal(d.customers[0].name, "Kadri Tyres")],
  [
    "a new pending invoice",
    (s) => ({ action: "insert", table: "invoices", values: { customer_id: s.customer, amount_paise: 200000 } }),
    (d) => assert.deepEqual(d.invoices[1], { amount_paise: 200000, status: "pending" }),
  ],
];
for (const [name, change, check] of runsAlone) {
  test(`runs without a person and is logged: ${name}`, async () => {
    const s = await newShop();
    const p = await s.propose(change(s));
    assert.equal(p.status, "executed");
    check(await s.read());

    const log = await s.log();
    assert.deepEqual(log.map((r) => r.action), ["auto_execute"]);
    assert.equal(log[0].args.pending_id, p.id);
    assert.deepEqual(log[0].args.rows, p.preview.rows);

    const yes = { approve: true, sqlHash: p.sqlHash, rowsHash: p.preview.rowsHash };
    await assert.rejects(
      withTenant(s.shop, (c) => decide(c, s.shop, p.id, { id: crypto.randomUUID(), name: "Ravi" }, yes)),
      (e) => e instanceof GuardError && e.code === "already_decided",
    );
  });
}

const waits: [string, (s: Shop) => Change][] = [
  ["deleting an invoice", (s) => ({ action: "delete", table: "invoices", where: { id: s.invoice } })],
  ["marking an invoice as paid", (s) => ({ action: "update", table: "invoices", where: { id: s.invoice }, values: { status: "paid" } })],
  ["changing an amount", (s) => ({ action: "update", table: "invoices", where: { id: s.invoice }, values: { amount_paise: 1 } })],
  ["a new invoice that is already paid", (s) => ({ action: "insert", table: "invoices", values: { customer_id: s.customer, amount_paise: 1, status: "paid" } })],
  ["a new customer", () => ({ action: "insert", table: "customers", values: { name: "New", phone: "9000000043" } })],
  ["changing a phone number", (s) => ({ action: "update", table: "customers", where: { id: s.customer }, values: { phone: "9000000042" } })],
  ["hiding a phone change behind a name fix", (s) => ({ action: "update", table: "customers", where: { id: s.customer }, values: { name: "Kadri Tyres", phone: "9000000042" } })],
  ["erasing a phone number", (s) => ({ action: "update", table: "customers", where: { id: s.customer }, values: { phone: null } })],
  ["blanking a name", (s) => ({ action: "update", table: "customers", where: { id: s.customer }, values: { name: "  " } })],
  ["finding the customer by name instead of id", () => ({ action: "update", table: "customers", where: { name: "Kardi Tyres" }, values: { name: "Kadri Tyres" } })],
];
for (const [name, change] of waits) {
  test(`waits for a person: ${name}`, async () => {
    const s = await newShop();
    const before = await s.read();
    const p = await s.propose(change(s));
    assert.equal(p.status, "pending");
    assert.equal(p.preview.rowCount, 1);
    assert.deepEqual(await s.read(), before, "nothing changed");
    assert.deepEqual(await s.log(), []);
  });
}

test("another shop's customer is not touched", async () => {
  const [a, b] = [await newShop(), await newShop()];
  const p = await a.propose(b.rename("hacked"));
  assert.equal(p.status, "pending");
  assert.equal((await b.read()).customers[0].name, "Kardi Tyres");
});

test("only so many changes run alone each hour, even when they arrive together", async () => {
  const s = await newShop();
  const many = await Promise.all(
    Array.from({ length: AUTO_LIMIT + 3 }, (_, i) =>
      s.propose({ action: "insert", table: "invoices", values: { customer_id: s.customer, amount_paise: i } }),
    ),
  );
  assert.equal(many.filter((p) => p.status === "executed").length, AUTO_LIMIT);
  assert.equal((await s.read()).invoices.length, 1 + AUTO_LIMIT);
  assert.equal((await s.propose(s.rename("Kadri Tyres"))).status, "pending");

  const other = await newShop();
  assert.equal((await other.propose(other.rename("Kadri Tyres"))).status, "executed", "each shop has its own limit");

  await admin.query("UPDATE audit_log SET created_at = NOW() - INTERVAL '61 minutes' WHERE tenant_id = $1", [s.shop]);
  assert.equal((await s.propose(s.rename("Kadri Tyres"))).status, "executed", "the limit resets");
});

test("the approver can see what ran alone, for their own shop only", async () => {
  const [a, b] = [await newShop(), await newShop()];
  await a.propose(a.rename("Kadri Tyres"));
  const list = async (s: Shop) => {
    const key = await createKey(admin, s.shop, "approver", "Ravi");
    const url = `http://127.0.0.1:${(server.address() as any).port}/approvals`;
    return (await fetch(url, { headers: { authorization: `Bearer ${key}` } })).json();
  };
  const { ids, auto, autoTotal } = await list(a);
  assert.deepEqual(ids, []);
  assert.equal(auto.length, 1);
  assert.equal(autoTotal, 1);
  assert.equal(auto[0].table, "customers");
  assert.deepEqual([auto[0].rows[0].before.name, auto[0].rows[0].after.name], ["Kardi Tyres", "Kadri Tyres"]);
  assert.deepEqual((await list(b)).auto, []);

  for (let i = 1; i < AUTO_LIMIT; i++) await a.propose(a.rename(`Kadri Tyres ${i}`));
  const full = await list(a);
  assert.equal(full.auto.length, AUTO_LIMIT, "nothing from this hour is hidden");
  assert.equal(full.auto[0].rows[0].after.name, `Kadri Tyres ${AUTO_LIMIT - 1}`, "newest first");

  await admin.query(
    "INSERT INTO audit_log (tenant_id, action, args) SELECT tenant_id, action, args FROM audit_log, generate_series(1,5) WHERE tenant_id = $1",
    [a.shop],
  );
  const long = await list(a);
  assert.equal(long.auto.length, 50);
  assert.equal(long.autoTotal, AUTO_LIMIT * 6, "the total is honest when older ones are cut off");
});
