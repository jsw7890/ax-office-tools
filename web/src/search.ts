import {
  NOT_FOUND_ANSWER,
  OFF_TOPIC_ANSWER,
  answerFromChunks,
  expandColloquial,
  rankKeywordHits,
  type DraftAnswer,
  type ProvidedChunk,
} from "../../shared/chat/answer.ts";
import type { AxClient } from "./supabase.ts";

export const SIMILARITY_THRESHOLD = 0.45;
export { filterMinorArticles };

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
  // "아기 낳으면"처럼 일상어로 물어도 출산 조문(제74조)을 근거에서 빼지 않도록 조문 용어를 덧붙여 판단합니다.
  const normalized = expandColloquial(question).replace(/\s+/g, " ").trim();
  const asksAboutMinors = /연소|미성년|18세|15세|고등|청소년/.test(normalized);
  const asksAboutPregnancy = /임신|임산부|출산|산전|산후|태아|유산|사산|모성|여성/.test(normalized);
  return chunks.filter((chunk) => {
    const minorOnly = /15세 이상 18세 미만/.test(chunk.content) || chunk.articleNo === "제69조";
    if (minorOnly && !asksAboutMinors) return false;
    // 임산부 보호 조문(제74조 등)은 임신·출산을 묻지 않으면 근거에서 뺍니다(연차 질문에 제74조가 붙던 노이즈).
    const pregnancyOnly = /임산부|임신/.test(chunk.heading);
    if (pregnancyOnly && !asksAboutPregnancy) return false;
    return true;
  });
}

// 근로기준법에 없는 비용·경비 주제. 질문에 이 말이 있는데 근거 조문 어디에도 같은 말이 없으면
// 비슷한 단어(예: 출장 → 제58조 근로시간)로 엉뚱하게 답하지 않고 "규정에서 확인되지 않습니다"로 거절합니다.
const UNCOVERED_TOPIC_TERMS = [
  "출장비", "여비", "교통비", "숙박비", "식비", "식대", "경비", "법인카드", "영수증", "경조사", "경조금",
  "복리후생", "비품", "주차", "명함", "회식", "출장 정산", "비용 정산", "경비 정산",
];

export function uncoveredTopicTerm(question: string, chunks: Array<{ content?: string; excerpt?: string; heading?: string }>): string | null {
  const q = question.replace(/\s+/g, " ");
  const evidence = chunks.map((c) => `${c.heading ?? ""} ${c.content ?? c.excerpt ?? ""}`).join(" ");
  for (const term of UNCOVERED_TOPIC_TERMS) {
    if (q.includes(term) && !evidence.includes(term)) return term;
  }
  return null;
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