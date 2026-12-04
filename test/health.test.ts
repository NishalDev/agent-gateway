import { test, after } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { app, db, redis } from "../src/app.ts";

const server = app.listen(0);
await once(server, "listening");
const { port } = server.address() as AddressInfo;

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await db.end();
  await redis.quit();
});

test("GET /health → 200 when db and redis are up", async () => {
  const res = await fetch(`http://localhost:${port}/health`);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.status, "ok");
  assert.equal(body.services.database, "up");
  assert.equal(body.services.cache, "up");
});
