import pg from "pg";
import { createKey } from "../src/keys.ts";

const [tenantId, role, name] = process.argv.slice(2);
if (!tenantId || !name || (role !== "app" && role !== "approver")) {
  console.error("usage: npm run create-key -- <tenant-id> <app|approver> <name>");
  process.exit(1);
}

const admin = new pg.Pool({
  connectionString:
    process.env.DATABASE_URL ??
    "postgresql://postgres:password123@localhost:5432/ag_db",
});
try {
  console.log(await createKey(admin, tenantId, role, name));
} finally {
  await admin.end();
}
