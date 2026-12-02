import type { Env } from "./env.ts";
import type { AxClient } from "./supabase.ts";
import {
  EmbedBatchError,
  embedTextsWorkers,
  formatPgVector,
  MAX_TEXTS_PER_AI_CALL,
} from "./workers-embed.ts";

const STORE_MODEL = "bge-m3";
/** Worker 무료 플랜 하위요청 50: (list×2) + chunk당(delete+ai+insert) ≤ 50 → 최대 16, 여유 8 */
export const BATCH_CHUNKS = 8;

export function splitParts(content: string): string[] {
  if (content.length <= 700) return [content];
  return content
    .split(/(?=^\s*[①-⑳])/m)
    .map((part) => part.trim())
    .filter(Boolean);
}

async function embeddedChunkIds(db: AxClient): Promise<Set<string>> {
  const { data, error } = await db.from("regulation_embeddings").select("chunk_id").eq("model", STORE_MODEL);
  if (error) {
    throw new EmbedBatchError("list_embedded", error.message, {
      code: error.code,
      details: error.details,
      hint: error.hint,
    });
  }
  return new Set((data ?? []).map((row) => String(row.chunk_id)));
}

async function embedAllParts(env: Env, parts: string[]): Promise<number[][]> {
  const all: number[][] = [];
  for (let i = 0; i < parts.length; i += MAX_TEXTS_PER_AI_CALL) {
    const batch = parts.slice(i, i + MAX_TEXTS_PER_AI_CALL);
    const vectors = await embedTextsWorkers(env, batch);
    all.push(...vectors);
  }
  return all;
}

export async function embedRegulationsBatch(
  env: Env,
  db: AxClient,
): Promise<{ done: number; remaining: number; model: string; dim: number }> {
  let have: Set<string>;
  try {
    have = await embeddedChunkIds(db);
  } catch (error) {
    if (error instanceof EmbedBatchError) throw error;
    throw new EmbedBatchError("list_embedded", error instanceof Error ? error.message : String(error), {});
  }

  const { data: chunks, error } = await db
    .from("regulation_chunks")
    .select("id, article_no, heading, content, sort_order")
    .order("sort_order");
  if (error) {
    throw new EmbedBatchError("list_chunks", error.message, {
      code: error.code,
      details: error.details,
      hint: error.hint,
    });
  }

  const pending = (chunks ?? []).filter((row) => !have.has(String(row.id))).slice(0, BATCH_CHUNKS);
  let done = 0;

  for (const row of pending) {
    const parts = splitParts(String(row.content)).map(
      (part) => `근로기준법 ${row.article_no}(${row.heading})\n${part}`,
    );
    const vectors = await embedAllParts(env, parts);

    const { error: delErr } = await db.from("regulation_embeddings").delete().eq("chunk_id", row.id).eq("model", STORE_MODEL);
    if (delErr) {
      throw new EmbedBatchError("insert", `delete before insert: ${delErr.message}`, {
        code: delErr.code,
        chunkId: row.id,
      });
    }

    const rows = parts.map((part_text, i) => ({
      chunk_id: row.id,
      part: i,
      model: STORE_MODEL,
      part_text,
      embedding: formatPgVector(vectors[i]),
    }));

    const { error: insErr } = await db.from("regulation_embeddings").insert(rows);
    if (insErr) {
      throw new EmbedBatchError("insert", insErr.message, {
        code: insErr.code,
        details: insErr.details,
        hint: insErr.hint,
        chunkId: row.id,
        rowCount: rows.length,
        embeddingSample: "vector_string",
      });
    }
    have.add(String(row.id));
    done += 1;
  }

  const remaining = (chunks ?? []).filter((row) => !have.has(String(row.id))).length;
  return { done, remaining, model: STORE_MODEL, dim: 1024 };
}