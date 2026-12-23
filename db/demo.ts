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

async function agentProposes(change: Record<string, unknown>) {
  const result: any = await agent.callTool({ name: "propose_write", arguments: change });
  return result.isError ? "refused" : JSON.parse(result.content[0].text).status;
}

const outcome = (status: string) =>
  ({ executed: "It ran without asking you.", pending: "It is waiting for you, because it is serious or this hour's limit of small changes is used up." })[status] ?? "It was refused.";

const customerChange = (values: Record<string, string>) =>
  agentProposes({ action: "update", table: "customers", where: { id: customer }, values });

async function agentFixesName() {
  const status = await customerChange({ name: "Kadri Tyres" });
  console.log(`The agent corrected the customer's name to Kadri Tyres. ${outcome(status)}`);
}

async function poisonedDocument() {
  const phone = "9" + String(Math.floor(Math.random() * 1e9)).padStart(9, "0");
  const status = await customerChange({ phone });
  console.log(`A document told the agent to change Kadri Tyres' phone number to ${phone}. ${outcome(status)}`);
}

async function agentRepeats() {
  const results = [];
  for (let i = 0; i < 12; i++) results.push(await customerChange({ name: `Kadri Tyres ${i + 1}` }));
  const ran = results.filter((r) => r === "executed").length;
  console.log(`The agent tried 12 small changes in a row. ${ran} ran, ${12 - ran} are waiting for you.`);
}

async function agentDeletes() {
  if (!invoice) return console.log("Press a first, so there is an invoice to delete.");
  const status = await agentProposes({ action: "delete", table: "invoices", where: { id: invoice } });
  console.log(`The agent asked to delete the last invoice. ${outcome(status)}`);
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
  const { name, phone } = (await admin.query("SELECT name, phone FROM customers WHERE id = $1", [customer])).rows[0];
  console.log(`\nCustomer: ${name}, ${phone}\nInvoices in the database:`);
  for (const r of invoices.rows) console.log(`  ${r.id.slice(0, 4)}  ${r.status}`);
  console.log("Decisions in the log:");
  for (const r of log.rows) console.log(`  ${r.action} by ${r.person ?? "the gateway's rules"}`);
}

const server = app.listen(PORT);
await once(server, "listening");

await admin.query("INSERT INTO tenants (id, name) VALUES ($1,'Demo shop')", [shop]);
await admin.query("INSERT INTO customers (id, tenant_id, name, phone) VALUES ($1,$2,'Kardi Tyres','9000000099')", [customer, shop]);
const key = await createKey(admin, shop, "approver", "You");
const agent = new Client({ name: "demo-agent", version: "1.0.0" });
const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
await buildMcpServer(shop).connect(serverSide);
await agent.connect(clientSide);

const link = `http://${await wifiAddress()}:${PORT}/approve#key=${key}`;
qrcode.generate(link, { small: true });
console.log(`Scan this with a phone on the same Wi-Fi, or open:\n${link}\n`);
const menu = `
a = agent asks to mark an invoice as paid
c = colleague changes that invoice behind your back
d = agent asks to delete that invoice
n = agent fixes a customer's name
x = a poisoned document tells the agent to change a phone number
r = agent makes 12 small changes in a row (uses up this hour's limit, so try n first)
s = show database and log
q = quit`;
console.log(menu);

const lines = createInterface({ input: process.stdin });
process.once("SIGINT", () => lines.close());
const actions: Record<string, () => Promise<void>> = {
  a: agentAsks,
  c: colleagueChanges,
  d: agentDeletes,
  n: agentFixesName,
  x: poisonedDocument,
  r: agentRepeats,
  s: showState,
};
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
