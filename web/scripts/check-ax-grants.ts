import pg from "pg";

async function main() {
  const url = process.env.SUPABASE_DB_URL;
  if (!url) process.exit(1);
  const client = new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
  await client.connect();
  const row = (
    await client.query(`
      select
        has_schema_privilege('service_role','ax','usage') as ax_usage,
        has_schema_privilege('service_role','extensions','usage') as ext_usage,
        has_table_privilege('service_role','ax.regulation_embeddings','select') as emb_sel,
        has_table_privilege('service_role','ax.regulation_embeddings','insert') as emb_ins,
        has_table_privilege('service_role','ax.regulation_embeddings','delete') as emb_del
    `)
  ).rows[0];
  console.log(row);
  await client.end();
}

main();