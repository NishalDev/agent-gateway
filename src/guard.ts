import { createHash } from "node:crypto";

export function hashAction(sqlText: string, args: unknown[]): string {
  const data = JSON.stringify([sqlText, args]);
  const hashedData = createHash("sha256").update(data).digest("hex");
  return hashedData;
}
