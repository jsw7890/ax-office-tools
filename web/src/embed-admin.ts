import type { Env } from "./env.ts";
import type { AxClient } from "./supabase.ts";
import { EMBED_MODEL_WORKERS } from "./workers-ai.ts";

const STORE_MODEL = "bge-m3";
const BATCH_CHUNKS = 20;
const VECTOR_DIM = 1024;

function splitParts(content: string): string[] {
  if (content.length <= 700) return [content];
  return content
    .split(/(?=^\s*[①-⑳])/m)
    .map((part) => part.trim())
    .filter(Boolean);
}

export async function embedTextsWorkers(env: Env, texts: string[]): Promise<number[][] | null> {
  if (texts.length === 0) return [];
  try {
    const result = await env.AI.run(EMBED_MODEL_WORKERS, { text: texts });
    const data = result as { data?: number[][] };
    const rows = data.data;
    if (!rows || rows.length !== texts.length) return null;
    for (const vector of rows) {
      if (!vector || vector.length !== VECTOR_DIM) return null;
    }
    return rows;
  } catch {
    return null;
  }
}

async function embeddedChunkIds(db: AxClient): Promise<Set<string>> {
  const { data, error } = await db.from("regulation_embeddings").select("chunk_id").eq("model", STORE_MODEL);
  if (error) throw error;
  return new Set((data ?? []).map((row) => String(row.chunk_id)));
}

export async function embedRegulationsBatch(env: Env, db: AxClient): Promise<{ done: number; remaining: number; model: string; dim: number }> {
  const have = await embeddedChunkIds(db);
  const { data: chunks, error } = await db
    .from("regulation_chunks")
    .select("id, article_no, heading, content, sort_order")
    .order("sort_order");
  if (error) throw error;
  const pending = (chunks ?? []).filter((row) => !have.has(String(row.id))).slice(0, BATCH_CHUNKS);
  let done = 0;
  for (const row of pending) {
    const parts = splitParts(String(row.content)).map(
      (part) => `근로기준법 ${row.article_no}(${row.heading})\n${part}`,
    );
    const vectors = await embedTextsWorkers(env, parts);
    if (!vectors) throw new Error("Workers AI 임베딩 실패 (@cf/baai/bge-m3, 1024차원)");
    await db.from("regulation_embeddings").delete().eq("chunk_id", row.id).eq("model", STORE_MODEL);
    for (let i = 0; i < parts.length; i += 1) {
      const { error: insErr } = await db.from("regulation_embeddings").insert({
        chunk_id: row.id,
        part: i,
        model: STORE_MODEL,
        part_text: parts[i],
        embedding: JSON.stringify(vectors[i]),
      });
      if (insErr) throw insErr;
    }
    have.add(String(row.id));
    done += 1;
  }
  const remaining = (chunks ?? []).filter((row) => !have.has(String(row.id))).length;
  return { done, remaining, model: STORE_MODEL, dim: VECTOR_DIM };
}