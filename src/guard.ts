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
