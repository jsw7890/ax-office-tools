import { readFileSync } from "node:fs";
import pg from "pg";

const url = process.env.SUPABASE_DB_URL;
if (!url) {
  console.error("SUPABASE_DB_URL 없음");
  process.exit(1);
}

async function main() {
  const sql = readFileSync(new URL("../supabase/migrations/0006_ax_web_schema.sql", import.meta.url), "utf8");
  const client = new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
  await client.connect();
  try {
    await client.query(sql);
    console.log("ax 스키마 마이그레이션 적용 완료");
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});