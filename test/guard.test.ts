import { test } from "node:test";
import assert from "node:assert/strict";
import { hashAction } from "../src/guard.ts";

const SQL = "UPDATE invoices SET status = $1 WHERE id = $2";

test("hash is 64 lowercase hex (matches the DB CHECK)", () => {
  assert.match(hashAction(SQL, ["paid", "a"]), /^[0-9a-f]{64}$/);
});

test("same sql + args → same hash", () => {
  assert.equal(hashAction(SQL, ["paid", "a"]), hashAction(SQL, ["paid", "a"]));
});

test("different arg → different hash", () => {
  assert.notEqual(hashAction(SQL, ["paid", "a"]), hashAction(SQL, ["paid", "b"]));
});

test("different sql → different hash", () => {
  assert.notEqual(hashAction(SQL, ["paid"]), hashAction(SQL + " OR true", ["paid"]));
});

test("no gluing ambiguity: ['a,b'] vs ['a','b']", () => {
  assert.notEqual(hashAction(SQL, ["a,b"]), hashAction(SQL, ["a", "b"]));
});

test("no type blur: 1 vs '1'", () => {
  assert.notEqual(hashAction(SQL, [1]), hashAction(SQL, ["1"]));
});
