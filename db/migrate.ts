import { readdir, readFile } from "node:fs/promises";
import pg from "pg";

const files = await readdir("db");
const validSqlFiles = files.filter((f) => f.endsWith(".sql")).sort();

const pool = new pg.Pool({
  connectionString:
    process.env.DATABASE_URL ??
    "postgresql://postgres:password123@localhost:5432/ag_db",
});

await pool.query(
  "CREATE TABLE IF NOT EXISTS schema_migrations (name text primary key, applied_at timestamptz default now())",
);

const client = await pool.connect();
const result = await pool.query("SELECT name FROM schema_migrations");
const names = result.rows.map((r) => r.name);

for (const file of validSqlFiles) {
  if (names.includes(file)) {
    continue;
  }
  await applyFile(file);
}

async function applyFile(file: string) {
  try {
    await client.query("BEGIN");
    const sql = await readFile("db/" + file, "utf-8");
    await client.query(sql);
    await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [
      file,
    ]);
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  }
}

client.release();
await pool.end();
