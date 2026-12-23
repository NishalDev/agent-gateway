import type { PGlite, Transaction } from "@electric-sql/pglite";
import type pg from "pg";
import { decide, GuardError, previewAction, proposeWrite, recentAuto, type Change } from "../src/guard.ts";

const SHOP = "11111111-1111-4111-8111-111111111111";
const KADRI = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const BEJAI = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const SURATHKAL = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const KADRI_INVOICE = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const SURATHKAL_INVOICE = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const APPROVER = { id: "browser", name: "You" };

const asClient = (tx: Transaction) =>
  ({
    query: async (input: string | { text: string; values?: unknown[] }, params?: unknown[]) => {
      const text = typeof input === "string" ? input : input.text;
      const values = typeof input === "string" ? params : input.values;
      const result = await tx.query(text, values as any[]);
      return { ...result, rowCount: result.affectedRows };
    },
  }) as unknown as pg.PoolClient;

export async function openShop(db: PGlite, migrations: string[]) {
  for (const sql of migrations) await db.exec(sql.replace("DATABASE ag_db", "DATABASE postgres"));
  await db.exec(`
    INSERT INTO tenants (id, name) VALUES ('${SHOP}', 'Your shop');
    INSERT INTO customers (id, tenant_id, name, phone) VALUES
      ('${KADRI}', '${SHOP}', 'Kadri Tyres', '9000000011'),
      ('${BEJAI}', '${SHOP}', 'Bejai Prnit House', '9000000012'),
      ('${SURATHKAL}', '${SHOP}', 'Surathkal Marine Works', '9000000013');
    INSERT INTO invoices (id, tenant_id, customer_id, amount_paise, status) VALUES
      ('${KADRI_INVOICE}', '${SHOP}', '${KADRI}', 1864000, 'pending'),
      (gen_random_uuid(), '${SHOP}', '${BEJAI}', 427500, 'paid'),
      ('${SURATHKAL_INVOICE}', '${SHOP}', '${SURATHKAL}', 6190000, 'pending');
  `);

  const asShop = <T>(fn: (client: pg.PoolClient) => Promise<T>) =>
    db.transaction(async (tx) => {
      await tx.exec(`SET LOCAL ROLE app_user; SET LOCAL app.tenant_id = '${SHOP}'`);
      return fn(asClient(tx));
    });

  const propose = (change: Change) => asShop((c) => proposeWrite(c, SHOP, change));

  const markPaid = (id: string) =>
    propose({ action: "update", table: "invoices", where: { id }, values: { status: "paid" } });

  await propose({ action: "update", table: "customers", where: { id: BEJAI }, values: { name: "Bejai Print House" } });

  return {
    async reset() {
      await db.query("UPDATE pending_actions SET status = 'rejected' WHERE status = 'pending'");
    },
    pay: () => markPaid(KADRI_INVOICE),
    async payOther() {
      await db.query("UPDATE invoices SET status = 'pending' WHERE id = $1", [SURATHKAL_INVOICE]);
      return markPaid(SURATHKAL_INVOICE);
    },
    refundOther: () => db.query("UPDATE invoices SET status = 'refunded' WHERE id = $1", [SURATHKAL_INVOICE]),
    async changePhone() {
      await db.query("UPDATE customers SET phone = '9000000011' WHERE id = $1", [KADRI]);
      return propose({ action: "update", table: "customers", where: { id: KADRI }, values: { phone: "9000000077" } });
    },
    async state() {
      const rows = await db.query<{ id: string; name: string; phone: string; paise: number; status: string }>(
        "SELECT c.id, c.name, c.phone, i.amount_paise::int AS paise, i.status FROM invoices i JOIN customers c ON c.id = i.customer_id WHERE i.tenant_id = $1 ORDER BY c.id",
        [SHOP],
      );
      const log = await db.query<{ action: string }>(
        "SELECT action FROM audit_log WHERE tenant_id = $1 ORDER BY created_at DESC LIMIT 5",
        [SHOP],
      );
      return { rows: rows.rows, log: log.rows };
    },
    async approvals(path: string, body?: { approve: boolean; sqlHash: string; rowsHash: string }) {
      const id = path.split("/")[2];
      if (!id) {
        return asShop(async (c) => {
          const waiting = await c.query(
            "SELECT id FROM pending_actions WHERE status = 'pending' ORDER BY created_at LIMIT 20",
          );
          return { status: 200, body: { approver: APPROVER.name, ids: waiting.rows.map((r) => r.id), ...(await recentAuto(c)) } };
        });
      }
      if (!body) {
        const view = await asShop((c) => previewAction(c, id));
        return view ? { status: 200, body: view } : { status: 404, body: { error: "not_found" } };
      }
      try {
        const result = await asShop((c) => decide(c, SHOP, id, APPROVER, body));
        return { status: 200, body: result };
      } catch (err) {
        if (err instanceof GuardError) return { status: 409, body: { error: err.code } };
        throw err;
      }
    },
  };
}

export type Shop = Awaited<ReturnType<typeof openShop>>;
