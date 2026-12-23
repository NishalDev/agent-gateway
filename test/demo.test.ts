import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { PGlite } from "@electric-sql/pglite";
import { openShop, type Shop } from "../demo/shop.ts";

let shop: Shop;
beforeEach(async () => {
  const files = ["001_init", "003_guard", "004_lock_tenant"];
  shop = await openShop(new PGlite(), await Promise.all(files.map((f) => readFile(`db/${f}.sql`, "utf8"))));
});

const look = async (id: string) => (await shop.approvals(`/approvals/${id}`)).body as any;
const answer = async (id: string, view: any, approve = true) =>
  (await shop.approvals(`/approvals/${id}`, { approve, sqlHash: view.sql_hash, rowsHash: view.preview.rowsHash }))
    .body as any;

const statusOf = async (name: string) => (await shop.state()).rows.find((r) => r.name === name)!.status;

test("browser demo: a yes changes the invoice and is logged", async () => {
  const { id, status } = await shop.pay();
  assert.equal(status, "pending");
  assert.equal(await statusOf("Kadri Tyres"), "pending");
  assert.equal((await answer(id, await look(id))).status, "executed");
  assert.equal(await statusOf("Kadri Tyres"), "paid");
  assert.equal((await shop.state()).log[0].action, "execute");
});

test("browser demo: a yes is refused after the invoice is refunded", async () => {
  const { id } = await shop.payOther();
  const view = await look(id);
  await shop.refundOther();
  assert.equal((await answer(id, view)).status, "stale");
  assert.equal(await statusOf("Surathkal Marine Works"), "refunded");
});

test("browser demo: a phone change waits, and a no keeps the old number", async () => {
  const { id, status } = await shop.changePhone();
  assert.equal(status, "pending");
  assert.equal((await answer(id, await look(id), false)).status, "rejected");
  assert.equal((await shop.state()).rows[0].phone, "9000000011");
});

test("browser demo: a spelling fix runs alone, and reset empties the phone", async () => {
  assert.equal(await statusOf("Bejai Print House"), "paid");
  assert.deepEqual((await shop.state()).log.map((l) => l.action), ["auto_execute"]);
  await shop.payOther();
  await shop.reset();
  assert.deepEqual(((await shop.approvals("/approvals")).body as any).ids, []);
});
