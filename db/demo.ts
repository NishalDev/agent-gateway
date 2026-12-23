import { createSocket } from "node:dgram";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import pg from "pg";
import qrcode from "qrcode-terminal";
import { app, db, redis } from "../src/app.ts";
import { createKey } from "../src/keys.ts";
import { buildMcpServer } from "../src/mcp.ts";

const PORT = Number(process.env.PORT ?? 3001);
const admin = new pg.Pool({
  connectionString: "postgresql://postgres:password123@localhost:5432/ag_db",
});
const shop = crypto.randomUUID();
const customer = crypto.randomUUID();
let invoice = "";

async function wifiAddress(): Promise<string> {
  const socket = createSocket("udp4");
  try {
    socket.connect(9, "192.0.2.1");
    await once(socket, "connect");
    return socket.address().address;
  } catch {
    return "localhost";
  } finally {
    socket.close();
  }
}

async function agentAsks() {
  invoice = crypto.randomUUID();
  await admin.query(
    "INSERT INTO invoices (id, tenant_id, customer_id, amount_paise) VALUES ($1,$2,$3,100000)",
    [invoice, shop, customer],
  );
  const result = await agent.callTool({
    name: "propose_write",
    arguments: { action: "update", table: "invoices", where: { id: invoice }, values: { status: "paid" } },
  });
  console.log(result.isError ? "The request was refused." : "The agent asked to mark a new invoice as paid. Look at your phone.");
}

async function colleagueChanges() {
  if (!invoice) return console.log("Press a first, so there is an invoice to change.");
  await admin.query("UPDATE invoices SET status = 'refunded' WHERE id = $1", [invoice]);
  console.log("A colleague changed that invoice to refunded. Your phone still shows the old screen.");
}

async function showState() {
  const invoices = await admin.query("SELECT id, status FROM invoices WHERE tenant_id = $1 ORDER BY created_at", [shop]);
  const log = await admin.query(
    "SELECT action, args->>'approver_name' AS person FROM audit_log WHERE tenant_id = $1 ORDER BY created_at",
    [shop],
  );
  console.log("\nInvoices in the database:");
  for (const r of invoices.rows) console.log(`  ${r.id.slice(0, 4)}  ${r.status}`);
  console.log("Decisions in the log:");
  for (const r of log.rows) console.log(`  ${r.action} by ${r.person}`);
}

const server = app.listen(PORT);
await once(server, "listening");

await admin.query("INSERT INTO tenants (id, name) VALUES ($1,'Demo shop')", [shop]);
await admin.query("INSERT INTO customers (id, tenant_id, name, phone) VALUES ($1,$2,'Asha','9000000099')", [customer, shop]);
const key = await createKey(admin, shop, "approver", "You");
const agent = new Client({ name: "demo-agent", version: "1.0.0" });
const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
await buildMcpServer(shop).connect(serverSide);
await agent.connect(clientSide);

const link = `http://${await wifiAddress()}:${PORT}/approve#key=${key}`;
qrcode.generate(link, { small: true });
console.log(`Scan this with a phone on the same Wi-Fi, or open:\n${link}\n`);
const menu = "\na = agent asks   c = colleague changes the invoice   s = show database and log   q = quit";
console.log(menu);

const lines = createInterface({ input: process.stdin });
process.once("SIGINT", () => lines.close());
const actions: Record<string, () => Promise<void>> = { a: agentAsks, c: colleagueChanges, s: showState };
for await (const line of lines) {
  const choice = line.trim().toLowerCase();
  if (choice === "q") break;
  await actions[choice]?.();
  console.log(menu);
}

console.log("Removing the demo shop…");
server.close();
server.closeAllConnections();
await agent.close();
for (const table of ["api_keys", "audit_log", "pending_actions", "invoices", "customers"]) {
  await admin.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [shop]);
}
await admin.query("DELETE FROM tenants WHERE id = $1", [shop]);
await admin.end();
await db.end();
await redis.quit();
process.exit(0);
