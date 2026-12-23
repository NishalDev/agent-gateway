import { createHash, randomBytes } from "node:crypto";
import type pg from "pg";

export type Role = "app" | "approver";
export interface Caller {
  id: string;
  tenant_id: string;
  name: string;
  role: Role;
}

const hashKey = (key: string) => createHash("sha256").update(key).digest("hex");

export async function createKey(
  admin: pg.Pool,
  tenantId: string,
  role: Role,
  name: string,
): Promise<string> {
  const key = `agk_${randomBytes(32).toString("base64url")}`;
  await admin.query(
    "INSERT INTO api_keys (tenant_id, role, name, key_hash) VALUES ($1,$2,$3,$4)",
    [tenantId, role, name, hashKey(key)],
  );
  return key;
}

export async function findCaller(db: pg.Pool, header: string | undefined): Promise<Caller | null> {
  const key = header?.match(/^Bearer (\S+)$/)?.[1];
  if (!key) return null;
  const res = await db.query<Caller>("SELECT * FROM find_api_key($1)", [hashKey(key)]);
  return res.rows[0] ?? null;
}
