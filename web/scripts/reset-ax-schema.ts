import pg from "pg";

const url = process.env.SUPABASE_DB_URL;
if (!url) process.exit(1);

async function main() {
  const client = new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
  await client.connect();
  await client.query("drop schema if exists ax cascade");
  await client.end();
  console.log("ax schema dropped");
}

main();