import type { Env } from "./env.ts";

export const EMBED_MODEL_WORKERS = "@cf/baai/bge-m3";

export const EMBED_VECTOR_DIM = 1024;
export const MAX_EMBED_TEXT_CHARS = 6000;
export const MAX_TEXTS_PER_AI_CALL = 12;

export type EmbedStage = "list_embedded" | "list_chunks" | "workers_ai" | "insert";

export class EmbedBatchError extends Error {
  readonly stage: EmbedStage;
  readonly detail: Record<string, unknown>;

  constructor(stage: EmbedStage, message: string, detail: Record<string, unknown> = {}) {
    super(message.slice(0, 300));
    this.name = "EmbedBatchError";
    this.stage = stage;
    this.detail = detail;
  }
}

function topLevelKeys(value: unknown): string[] {
  return value && typeof value === "object" && !Array.isArray(value) ? Object.keys(value as object) : [];
}

function toNumberMatrix(raw: unknown): number[][] | null {
  if (!Array.isArray(raw)) return null;
  const out: number[][] = [];
  for (const row of raw) {
    if (!Array.isArray(row)) return null;
    const nums = row.map((n) => Number(n));
    if (nums.some((n) => Number.isNaN(n))) return null;
    out.push(nums);
  }
  return out;
}

export type ParsedEmbedResponse = {
  vectors: number[][];
  shape?: number[];
  topLevelKeys: string[];
  payloadKeys: string[];
};

/** Workers AI / REST 래핑({ result })·data|embeddings 형태를 통일 */
export function parseWorkersEmbedResponse(result: unknown, expectedCount: number): ParsedEmbedResponse {
  const top = topLevelKeys(result);
  let payload: Record<string, unknown> =
    result && typeof result === "object" && !Array.isArray(result) ? (result as Record<string, unknown>) : {};
  if (payload.result && typeof payload.result === "object" && !Array.isArray(payload.result)) {
    payload = payload.result as Record<string, unknown>;
  }
  const payloadKeys = topLevelKeys(payload);
  const shape = Array.isArray(payload.shape) ? payload.shape.map((n) => Number(n)) : undefined;
  let vectors =
    toNumberMatrix(payload.data) ??
    toNumberMatrix(payload.embeddings) ??
    toNumberMatrix((payload as { Data?: unknown }).Data);

  if (!vectors && Array.isArray(payload.data) && (payload.data as unknown[]).every((row) => row instanceof Array)) {
    vectors = toNumberMatrix(payload.data);
  }

  if (!vectors) {
    throw new EmbedBatchError("workers_ai", "임베딩 응답에서 vectors를 찾지 못했습니다", {
      topLevelKeys: top,
      payloadKeys,
      shape,
      expectedCount,
    });
  }
  if (vectors.length !== expectedCount) {
    throw new EmbedBatchError("workers_ai", `임베딩 개수 불일치: 기대 ${expectedCount}, 실제 ${vectors.length}`, {
      topLevelKeys: top,
      payloadKeys,
      shape,
      expectedCount,
      actualCount: vectors.length,
    });
  }
  for (let i = 0; i < vectors.length; i += 1) {
    if (vectors[i].length !== EMBED_VECTOR_DIM) {
      throw new EmbedBatchError("workers_ai", `벡터 차원 불일치: 기대 ${EMBED_VECTOR_DIM}, 실제 ${vectors[i].length}`, {
        topLevelKeys: top,
        payloadKeys,
        shape,
        index: i,
      });
    }
  }
  return { vectors, shape, topLevelKeys: top, payloadKeys };
}

export function formatPgVector(vector: number[]): string {
  return `[${vector.join(",")}]`;
}

function clipTexts(texts: string[]): string[] {
  return texts.map((t) => (t.length > MAX_EMBED_TEXT_CHARS ? t.slice(0, MAX_EMBED_TEXT_CHARS) : t));
}

export async function embedTextsWorkers(env: Env, texts: string[]): Promise<number[][]> {
  if (texts.length === 0) return [];
  if (texts.length > MAX_TEXTS_PER_AI_CALL) {
    throw new EmbedBatchError("workers_ai", `한 번에 ${MAX_TEXTS_PER_AI_CALL}개 텍스트까지만 임베딩할 수 있습니다`, {
      textCount: texts.length,
    });
  }
  const clipped = clipTexts(texts);
  let result: unknown;
  try {
    result = await env.AI.run(EMBED_MODEL_WORKERS, { text: clipped });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new EmbedBatchError("workers_ai", message, { model: EMBED_MODEL_WORKERS, textCount: clipped.length });
  }
  return parseWorkersEmbedResponse(result, clipped.length).vectors;
}