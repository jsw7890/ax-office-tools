import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import pg from "pg";

const url = process.env.SUPABASE_DB_URL;
if (!url) {
  console.error("SUPABASE_DB_URL 없음");
  process.exit(1);
}

async function main() {
  const dir = path.join(process.cwd(), "..", "data", "regulations");
  const files = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  const client = new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
  await client.connect();
  try {
    await client.query("delete from ax.regulation_embeddings");
    await client.query("delete from ax.regulation_chunks");
    await client.query("delete from ax.regulation_docs");
    for (const file of files) {
      const doc = JSON.parse(readFileSync(path.join(dir, file), "utf8"));
      const inserted = await client.query(
        `insert into ax.regulation_docs (title, publisher, source_url, base_date, is_sample)
         values ($1,$2,$3,$4,$5) returning id`,
        [doc.title, doc.publisher, doc.sourceUrl, doc.baseDate, doc.isSample ?? true],
      );
      const docId = inserted.rows[0].id;
      for (const chunk of doc.chunks) {
        await client.query(
          `insert into ax.regulation_chunks (doc_id, article_no, heading, content, sort_order)
           values ($1,$2,$3,$4,$5)`,
          [docId, chunk.articleNo, chunk.heading, chunk.content, chunk.sortOrder],
        );
      }
    }
    const count = await client.query("select count(*)::int as n from ax.regulation_chunks");
    console.log({ chunks: count.rows[0].n });
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});