import { createHash } from "node:crypto";
import type pg from "pg";

export function hashAction(sqlText: string, args: unknown[]): string {
  const data = JSON.stringify([sqlText, args]);
  const hashedData = createHash("sha256").update(data).digest("hex");
  return hashedData;
}
export interface Proposal {
  id: string;
  preview: { rowCount: number; rows: unknown[] };
}

export async function proposeWrite(
  client: pg.PoolClient,
  tenantId: string,
  sqlText: string,
  args: unknown[],
): Promise<Proposal> {
  await client.query("SET LOCAL statement_timeout = '2s'");
  await client.query("SAVEPOINT dry_run");
  const result = await client.query({
    text: sqlText,
    values: args,
    queryMode: "extended",
  } as any);
  await client.query("ROLLBACK TO SAVEPOINT dry_run");
  const res = await client.query(
    "INSERT INTO pending_actions (tenant_id, sql_text, args, sql_hash) VALUES ($1,$2,$3,$4) RETURNING id",
    [tenantId, sqlText, JSON.stringify(args), hashAction(sqlText, args)],
  );
  const id = res.rows[0].id;
  return { id, preview: { rowCount: result.rowCount ?? 0, rows: result.rows } };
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
  expectedRows: number;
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
  input: DecideInput,
): Promise<Decision> {
  const res = await client.query(
    "SELECT sql_text, args, sql_hash, status FROM pending_actions WHERE id = $1 FOR UPDATE",
    [id],
  );
  const row = res.rows[0];

  if (!row) throw new GuardError("not_found"); // RLS: other tenant's id looks like "not there"
  if (row.status !== "pending") throw new GuardError("already_decided"); // checked AFTER the lock

  const facts = { pending_id: id, sql_hash: row.sql_hash };

  if (row.sql_hash !== input.sqlHash) {
    await audit(client, tenantId, "refuse_hash", {
      ...facts,
      got: input.sqlHash,
    });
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

  await client.query("SET LOCAL statement_timeout = '2s'");
  await client.query("SAVEPOINT execute");

  const result = await client.query({
    text: row.sql_text,
    values: row.args,
    queryMode: "extended",
  } as any);
  const rowCount = result.rowCount ?? 0;

  if (rowCount !== input.expectedRows) {
    await client.query("ROLLBACK TO SAVEPOINT execute");
    await audit(client, tenantId, "refuse_stale", {
      ...facts,
      expected: input.expectedRows,
      got: rowCount,
    });
    return { status: "stale", rowCount };
  }

  await client.query(
    "UPDATE pending_actions SET status = 'executed', decided_at = NOW() WHERE id = $1",
    [id],
  );
  await audit(client, tenantId, "execute", { ...facts, row_count: rowCount });
  return { status: "executed", rowCount };
}
export interface ActionView {
  id: string;
  sql_text: string;
  args: unknown[];
  sql_hash: string;
  status: string;
  preview: { rowCount: number; rows: unknown[] } | null; // null once decided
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
  if (!row) return null; // RLS: other tenant's id looks like "not there"

  const view: ActionView = { id, ...row, preview: null };
  if (row.status !== "pending") return view;
  await client.query("SET LOCAL statement_timeout = '2s'");
  await client.query("SAVEPOINT dry_run");
  const result = await client.query({
    text: row.sql_text,
    values: row.args,
    queryMode: "extended",
  } as any);
  await client.query("ROLLBACK TO SAVEPOINT dry_run");

  return { ...view, preview: { rows: result.rows, rowCount: result.rowCount ?? 0 } };
}
