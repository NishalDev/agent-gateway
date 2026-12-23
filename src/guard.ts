import { createHash, randomUUID } from "node:crypto";
import type pg from "pg";

const sha256 = (data: unknown) =>
  createHash("sha256").update(JSON.stringify(data)).digest("hex");

export function hashAction(sqlText: string, args: unknown[]): string {
  return sha256([sqlText, args]);
}

const WRITABLE: Record<string, string[]> = {
  customers: ["name", "phone"],
  invoices: ["customer_id", "amount_paise", "status"],
};
export const TABLES = Object.keys(WRITABLE) as [string, ...string[]];

export type Value = string | number | boolean | null;
export interface Change {
  action: "insert" | "update" | "delete";
  table: string;
  where?: Record<string, Value>;
  values?: Record<string, Value>;
}

export class ChangeError extends Error {}

export function buildWrite(tenantId: string, change: Change): { sql: string; args: Value[] } {
  const { action, table } = change;
  if (!TABLES.includes(table)) throw new ChangeError(`table must be one of: ${TABLES.join(", ")}`);
  const args: Value[] = [];
  const param = (v: Value) => `$${args.push(v)}`;
  const entries = (part: "where" | "values", allowed: string[]) => {
    const found = Object.entries(change[part] ?? {});
    if (!found.length) throw new ChangeError(`${action} needs ${part}`);
    const bad = found.find(([column]) => !allowed.includes(column));
    if (bad) throw new ChangeError(`${part} can only use: ${allowed.join(", ")}`);
    return found;
  };
  const refuse = (part: "where" | "values") => {
    if (change[part]) throw new ChangeError(`${action} does not take ${part}`);
  };
  const columns = WRITABLE[table];
  const row = (alias: string) => `to_jsonb(${alias}) - 'created_at'`;

  if (action === "insert") {
    refuse("where");
    const values = entries("values", columns);
    const names = ["id", "tenant_id", ...values.map(([column]) => column)];
    const params = [randomUUID(), tenantId, ...values.map(([, v]) => v)].map(param);
    return {
      sql: `INSERT INTO ${table} AS t (${names.join(", ")}) VALUES (${params.join(", ")}) RETURNING NULL::jsonb AS before, ${row("t")} AS after`,
      args,
    };
  }

  const values = action === "update" ? entries("values", columns) : (refuse("values"), []);
  const set = values.map(([column, v]) => `${column} = ${param(v)}`).join(", ");
  const where = entries("where", ["id", ...columns])
    .map(([column, v]) => {
      if (v === null) throw new ChangeError("where cannot use null");
      return `${column} = ${param(v)}`;
    })
    .join(" AND ");

  if (action === "delete") {
    return {
      sql: `DELETE FROM ${table} AS t WHERE ${where} RETURNING ${row("t")} AS before, NULL::jsonb AS after`,
      args,
    };
  }
  return {
    sql: `UPDATE ${table} AS t SET ${set} FROM (SELECT * FROM ${table} WHERE ${where} FOR UPDATE) AS old WHERE t.id = old.id RETURNING ${row("old")} AS before, ${row("t")} AS after`,
    args,
  };
}

export interface ChangedRow {
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
}
export interface Preview {
  rowCount: number;
  rows: ChangedRow[];
  rowsHash: string;
}

async function runWrite(
  client: pg.PoolClient,
  sqlText: string,
  args: unknown[],
): Promise<Preview> {
  if (!/^\s*(insert|update|delete)\b/i.test(sqlText)) {
    throw new Error("only INSERT, UPDATE or DELETE can run");
  }
  await client.query("SET LOCAL statement_timeout = '2s'");
  const { rows } = await client.query<ChangedRow>({
    text: sqlText,
    values: args,
    queryMode: "extended",
  } as any);
  const sorted = rows.map((r) => JSON.stringify([r.before, r.after])).sort();
  return { rowCount: rows.length, rows, rowsHash: sha256(sorted) };
}

async function dryRun(client: pg.PoolClient, sqlText: string, args: unknown[]): Promise<Preview> {
  await client.query("SAVEPOINT dry_run");
  const preview = await runWrite(client, sqlText, args);
  await client.query("ROLLBACK TO SAVEPOINT dry_run");
  return preview;
}

export const AUTO_LIMIT = 10;

function isLowSeverity({ action, table, where, values }: Change, { rowCount, rows }: Preview): boolean {
  if (rowCount !== 1) return false;
  if (action === "update" && table === "customers") {
    const oneCustomer = Object.keys(where ?? {}).join() === "id";
    const onlyName = Object.keys(values ?? {}).join() === "name";
    return oneCustomer && onlyName && typeof values?.name === "string" && values.name.trim() !== "";
  }
  return action === "insert" && table === "invoices" && rows[0].after?.status === "pending";
}

async function underAutoLimit(client: pg.PoolClient, tenantId: string): Promise<boolean> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [tenantId]);
  const res = await client.query(
    "SELECT count(*)::int AS n FROM audit_log WHERE action = 'auto_execute' AND created_at > NOW() - INTERVAL '1 hour'",
  );
  return res.rows[0].n < AUTO_LIMIT;
}

export interface Proposal {
  id: string;
  status: "pending" | "executed";
  sqlHash: string;
  preview: Preview;
}

export async function proposeWrite(
  client: pg.PoolClient,
  tenantId: string,
  change: Change,
): Promise<Proposal> {
  const { sql, args } = buildWrite(tenantId, change);
  await client.query("SAVEPOINT propose");
  const preview = await runWrite(client, sql, args);
  const runNow = isLowSeverity(change, preview) && (await underAutoLimit(client, tenantId));
  if (!runNow) await client.query("ROLLBACK TO SAVEPOINT propose");

  const status = runNow ? "executed" : "pending";
  const sqlHash = hashAction(sql, args);
  const res = await client.query(
    "INSERT INTO pending_actions (tenant_id, sql_text, args, sql_hash, status, decided_at) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id",
    [tenantId, sql, JSON.stringify(args), sqlHash, status, runNow ? new Date() : null],
  );
  const id = res.rows[0].id;
  if (runNow) {
    await audit(client, tenantId, "auto_execute", {
      pending_id: id,
      sql_hash: sqlHash,
      table: change.table,
      row_count: preview.rowCount,
      rows: preview.rows,
    });
  }
  return { id, status, sqlHash, preview };
}

export class GuardError extends Error {
  constructor(public code: "not_found" | "already_decided") {
    super(code);
  }
}

export type Decision =
  | { status: "rejected" }
  | { status: "executed"; rowCount: number }
  | { status: "hash_mismatch" }
  | { status: "stale"; rowCount: number };

export interface DecideInput {
  approve: boolean;
  sqlHash: string;
  rowsHash: string;
}

export interface Approver {
  id: string;
  name: string;
}

async function audit(
  client: pg.PoolClient,
  tenantId: string,
  action: string,
  details: Record<string, unknown>,
): Promise<void> {
  await client.query(
    "INSERT INTO audit_log (tenant_id, action, args) VALUES ($1,$2,$3)",
    [tenantId, action, JSON.stringify(details)],
  );
}

export async function decide(
  client: pg.PoolClient,
  tenantId: string,
  id: string,
  approver: Approver,
  input: DecideInput,
): Promise<Decision> {
  const res = await client.query(
    "SELECT sql_text, args, sql_hash, status FROM pending_actions WHERE id = $1 FOR UPDATE",
    [id],
  );
  const row = res.rows[0];

  if (!row) throw new GuardError("not_found");
  if (row.status !== "pending") throw new GuardError("already_decided");

  const facts = {
    pending_id: id,
    sql_hash: row.sql_hash,
    approver_key: approver.id,
    approver_name: approver.name,
  };

  if (row.sql_hash !== input.sqlHash) {
    await audit(client, tenantId, "refuse_hash", { ...facts, got: input.sqlHash });
    return { status: "hash_mismatch" };
  }

  if (!input.approve) {
    await client.query(
      "UPDATE pending_actions SET status = 'rejected', decided_at = NOW() WHERE id = $1",
      [id],
    );
    await audit(client, tenantId, "reject", facts);
    return { status: "rejected" };
  }

  await client.query("SAVEPOINT execute");
  const { rowCount, rows, rowsHash } = await runWrite(client, row.sql_text, row.args);

  if (rowsHash !== input.rowsHash) {
    await client.query("ROLLBACK TO SAVEPOINT execute");
    await audit(client, tenantId, "refuse_stale", {
      ...facts,
      expected: input.rowsHash,
      got: rowsHash,
      row_count: rowCount,
    });
    return { status: "stale", rowCount };
  }

  await client.query(
    "UPDATE pending_actions SET status = 'executed', decided_at = NOW() WHERE id = $1",
    [id],
  );
  await audit(client, tenantId, "execute", { ...facts, row_count: rowCount, rows });
  return { status: "executed", rowCount };
}

export interface ActionView {
  id: string;
  sql_text: string;
  args: unknown[];
  sql_hash: string;
  status: string;
  preview: Preview | null;
  customers: Record<string, string | null>;
}

async function customerNames(client: pg.PoolClient, rows: ChangedRow[]) {
  const ids = rows.flatMap((r) => [r.before?.customer_id, r.after?.customer_id]).filter(Boolean);
  const res = await client.query("SELECT id, name FROM customers WHERE id = ANY($1::uuid[])", [ids]);
  return Object.fromEntries(res.rows.map((r) => [r.id, r.name]));
}

export async function recentAuto(client: pg.PoolClient) {
  const res = await client.query<{ id: string; table: string; rows: ChangedRow[] }>(
    "SELECT id, args->>'table' AS table, args->'rows' AS rows FROM audit_log WHERE action = 'auto_execute' ORDER BY created_at DESC LIMIT 50",
  );
  const total = await client.query("SELECT count(*)::int AS n FROM audit_log WHERE action = 'auto_execute'");
  return {
    auto: res.rows,
    autoTotal: total.rows[0].n,
    customers: await customerNames(client, res.rows.flatMap((r) => r.rows)),
  };
}

export async function previewAction(
  client: pg.PoolClient,
  id: string,
): Promise<ActionView | null> {
  const res = await client.query(
    "SELECT sql_text, args, sql_hash, status FROM pending_actions WHERE id = $1",
    [id],
  );
  const row = res.rows[0];
  if (!row) return null;

  const preview = row.status === "pending" ? await dryRun(client, row.sql_text, row.args) : null;
  const customers = await customerNames(client, preview?.rows ?? []);
  return { id, ...row, preview, customers };
}
