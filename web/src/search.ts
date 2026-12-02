import {
  NOT_FOUND_ANSWER,
  OFF_TOPIC_ANSWER,
  answerFromChunks,
  rankKeywordHits,
  type DraftAnswer,
  type ProvidedChunk,
} from "../../shared/chat/answer.ts";
import type { AxClient } from "./supabase.ts";

export const SIMILARITY_THRESHOLD = 0.45;

const OFF_TOPIC =
  /날씨|맛집|점심\s*메뉴|농담|스포츠|영화|게임|주식|코인|연예|번역해|코드\s*짜|노래|운세/;

function rejectHybrid(question: string): DraftAnswer {
  const normalized = question.replace(/\s+/g, " ").trim();
  if (OFF_TOPIC.test(normalized) && !/제\d+조/.test(normalized)) {
    return { answer: OFF_TOPIC_ANSWER, citations: [], suggestHelpdesk: false };
  }
  return { answer: NOT_FOUND_ANSWER, citations: [], suggestHelpdesk: true };
}

function filterMinorArticles(question: string, chunks: ProvidedChunk[]): ProvidedChunk[] {
  const asksAboutMinors = /연소|미성년|18세|15세|고등|청소년/.test(question.replace(/\s+/g, " ").trim());
  return chunks.filter((chunk) => {
    const minorOnly = /15세 이상 18세 미만/.test(chunk.content) || chunk.articleNo === "제69조";
    return !(minorOnly && !asksAboutMinors);
  });
}

function draftFromChunks(question: string, picked: ProvidedChunk[]): DraftAnswer {
  const citations = picked.map((chunk) => ({
    chunkId: chunk.id,
    docTitle: chunk.title,
    articleNo: chunk.articleNo,
    heading: chunk.heading,
    baseDate: chunk.baseDate,
    sourceUrl: chunk.sourceUrl,
    excerpt: chunk.content,
  }));
  const answer = picked
    .map((chunk) => `${chunk.articleNo}(${chunk.heading})\n${chunk.content.slice(0, 700)}\n출처: ${chunk.title} ${chunk.articleNo} (기준일 ${chunk.baseDate})`)
    .join("\n\n");
  return { answer, citations, suggestHelpdesk: false };
}

export async function hybridSearch(
  db: AxClient,
  question: string,
  chunks: ProvidedChunk[],
  questionVector: number[] | null,
  model: string,
): Promise<{ draft: DraftAnswer; searchMode: "hybrid" | "keyword"; questionVector?: number[] }> {
  if (!questionVector) {
    return { draft: answerFromChunks(question, chunks), searchMode: "keyword" };
  }

  const { count } = await db.from("regulation_embeddings").select("*", { count: "exact", head: true }).eq("model", model);
  if (!count) {
    return { draft: answerFromChunks(question, chunks), searchMode: "keyword" };
  }

  const keywordIds = rankKeywordHits(question, chunks)
    .slice(0, 20)
    .map((hit) => hit.id);

  const { data, error } = await db.rpc("hybrid_regulation_search", {
    query_embedding: JSON.stringify(questionVector),
    embed_model: model,
    keyword_chunk_ids: keywordIds,
  });

  if (error || !data) {
    return { draft: answerFromChunks(question, chunks), searchMode: "keyword" };
  }

  const picked: { chunk: ProvidedChunk; similarity: number }[] = [];
  for (const row of data as Array<{ id: string; similarity: number | null }>) {
    const found = chunks.find((chunk) => chunk.id === String(row.id));
    if (found) picked.push({ chunk: found, similarity: Number(row.similarity ?? 0) });
  }
  const filtered = filterMinorArticles(
    question,
    picked.map((item) => item.chunk),
  ).slice(0, 3);
  const topSimilarity = picked.find((item) => filtered.some((chunk) => chunk.id === item.chunk.id))?.similarity ?? 0;
  const keywordAnswered = answerFromChunks(question, chunks).citations.length > 0;

  if (filtered.length === 0 || (!keywordAnswered && topSimilarity < SIMILARITY_THRESHOLD)) {
    return { draft: rejectHybrid(question), searchMode: "hybrid", questionVector };
  }
  return { draft: draftFromChunks(question, filtered), searchMode: "hybrid", questionVector };
}