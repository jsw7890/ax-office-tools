import pg from "pg";

const url = process.env.SUPABASE_DB_URL;
const MODEL = process.env.EMBED_MODEL ?? "bge-m3";

async function embedOllama(texts: string[]): Promise<number[][] | null> {
  const host = process.env.OLLAMA_HOST ?? "http://127.0.0.1:11434";
  try {
    const res = await fetch(`${host}/api/embed`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: MODEL, input: texts }),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { embeddings?: number[][] };
    return body.embeddings ?? null;
  } catch {
    return null;
  }
}

function splitParts(content: string): string[] {
  if (content.length <= 700) return [content];
  return content
    .split(/(?=^\s*[①-⑳])/m)
    .map((part) => part.trim())
    .filter(Boolean);
}

async function main() {
  if (!url) {
    console.error("SUPABASE_DB_URL 없음");
    process.exit(1);
  }
  const client = new pg.Client({ connectionString: url, ssl: { rejectUnauthorized: false } });
  await client.connect();
  try {
    const rows = await client.query(
      "select id, article_no, heading, content from ax.regulation_chunks order by sort_order",
    );
    let embedded = 0;
    for (const row of rows.rows) {
      const parts = splitParts(String(row.content)).map(
        (part) => `근로기준법 ${row.article_no}(${row.heading})\n${part}`,
      );
      const vectors = await embedOllama(parts);
      if (!vectors) {
        console.error("bge-m3 임베딩 실패 — 로컬 Ollama bge-m3 또는 배포 후 Workers AI 적재 경로 필요");
        process.exit(2);
      }
      await client.query("delete from ax.regulation_embeddings where chunk_id = $1 and model = $2", [row.id, MODEL]);
      for (let i = 0; i < parts.length; i += 1) {
        await client.query(
          `insert into ax.regulation_embeddings (chunk_id, part, model, part_text, embedding)
           values ($1,$2,$3,$4,$5::vector)`,
          [row.id, i, MODEL, parts[i], JSON.stringify(vectors[i])],
        );
      }
      embedded += 1;
    }
    const stats = await client.query(
      "select count(*)::int as parts, count(distinct chunk_id)::int as chunks from ax.regulation_embeddings where model = $1",
      [MODEL],
    );
    console.log({ embeddedChunks: embedded, ...stats.rows[0] });
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});