import { createClient } from "@supabase/supabase-js";

async function main() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) process.exit(1);
  const db = createClient(url, key, {
    db: { schema: "ax" },
    global: { headers: { "Accept-Profile": "ax", "Content-Profile": "ax" } },
  });
  const chunk = await db.from("regulation_chunks").select("id").limit(1).single();
  if (chunk.error) throw chunk.error;
  const vec = Array.from({ length: 1024 }, (_, i) => (i === 0 ? 0.1 : 0));
  const asString = `[${vec.join(",")}]`;
  const ins = await db.from("regulation_embeddings").insert({
    chunk_id: chunk.data.id,
    part: 999,
    model: "bge-m3",
    part_text: "test",
    embedding: asString,
  });
  console.log({ error: ins.error?.message ?? null, code: ins.error?.code });
  if (!ins.error) {
    await db.from("regulation_embeddings").delete().eq("chunk_id", chunk.data.id).eq("part", 999);
  }
  const ins2 = await db.from("regulation_embeddings").insert({
    chunk_id: chunk.data.id,
    part: 998,
    model: "bge-m3",
    part_text: "test2",
    embedding: vec,
  });
  console.log({ arrayFormat: ins2.error?.message ?? "ok" });
  if (!ins2.error) {
    await db.from("regulation_embeddings").delete().eq("chunk_id", chunk.data.id).eq("part", 998);
  }
}

main();