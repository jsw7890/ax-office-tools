import {
  NOT_FOUND_ANSWER,
  OFF_TOPIC_ANSWER,
  type DraftAnswer,
} from "../../shared/chat/answer.ts";
import { parseOfficeIntent } from "../../shared/chat/intent.ts";
import type { Env } from "./env.ts";
import { hybridSearch, SIMILARITY_THRESHOLD } from "./search.ts";
import { listChunks } from "./services/data.ts";
import type { AxClient } from "./supabase.ts";
import { answerWithWorkersAi, embedQuestion } from "./workers-ai.ts";

export type EvalQuestion = { id: string; type: string; q: string; ok: string[] };

function hitTop3(item: EvalQuestion, cited: string[]): boolean {
  return item.ok.length > 0 && item.ok.some((article) => cited.includes(article));
}

function hybridRejected(draft: DraftAnswer, cited: string[]): boolean {
  return cited.length === 0 || draft.answer === NOT_FOUND_ANSWER || draft.answer === OFF_TOPIC_ANSWER;
}

function scoreCited(item: EvalQuestion, cited: string[], rejected: boolean): string {
  if (parseOfficeIntent(item.q).action !== "none") return `업무로 오분류(${parseOfficeIntent(item.q).action})`;
  if (item.ok.length === 0) return rejected ? "정상 거절" : "엉뚱한 조문";
  if (cited.length > 0 && item.ok.includes(cited[0])) return "1순위 정답";
  if (cited.some((article) => item.ok.includes(article))) return "2~3순위 정답";
  return cited.length > 0 ? "틀린 조문" : "답 못 함";
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? Math.round((sorted[mid - 1] + sorted[mid]) / 2) : sorted[mid];
}

function buildEvidence(draft: DraftAnswer): string {
  return draft.citations
    .map((c) => `${c.docTitle} ${c.articleNo}(${c.heading})\n${(c.excerpt ?? "").slice(0, 1200)}`)
    .join("\n\n")
    .slice(0, 3000);
}

function isMainDaily(q: EvalQuestion): boolean {
  return q.type === "일상어" && /^D\d+$/.test(q.id);
}

function isHoldout(q: EvalQuestion): boolean {
  return (q.type === "일상어" || q.type === "오분류 함정") && /^[VT]/.test(q.id);
}

function isOobSix(q: EvalQuestion): boolean {
  return q.type === "범위 밖" && /^Y/.test(q.id);
}

export async function runEvalBatch(
  env: Env,
  db: AxClient,
  allQuestions: EvalQuestion[],
  options: { model: string; offset: number; limit: number; answerStage: boolean },
) {
  const slice = allQuestions.slice(options.offset, options.offset + options.limit);
  const chunks = await listChunks(db);
  const embedModel = env.EMBED_MODEL ?? "bge-m3";
  const items: Array<Record<string, unknown>> = [];
  const times: number[] = [];

  let hybridDailyHit = 0;
  let hybridDailyInBatch = 0;
  let holdoutHit = 0;
  let holdoutInBatch = 0;
  let falseReject = 0;
  let falseRejectDenom = 0;
  let oobReject = 0;
  let oobInBatch = 0;

  for (const item of slice) {
    const started = Date.now();
    const route = parseOfficeIntent(item.q).action;
    if (route !== "none") {
      items.push({
        id: item.id,
        type: item.type,
        question: item.q,
        expected: item.ok,
        verdict: `업무로 오분류(${route})`,
        citedArticles: [],
        rejected: false,
        responseMs: Date.now() - started,
      });
      continue;
    }

    const vector = await embedQuestion(env, item.q);
    const { draft, searchMode } = await hybridSearch(db, item.q, chunks, vector, embedModel);
    const cited = draft.citations.map((c) => c.articleNo).slice(0, 3);
    const searchRejected = hybridRejected(draft, cited);
    let verdict = scoreCited(item, cited, searchRejected);
    let rejected = searchRejected;
    let answerPreview = draft.answer.slice(0, 240);
    let modelArticles: string[] = [];

    if (isMainDaily(item)) {
      hybridDailyInBatch += 1;
      if (hitTop3(item, cited)) hybridDailyHit += 1;
    }
    if (isHoldout(item)) {
      holdoutInBatch += 1;
      if (hitTop3(item, cited)) holdoutHit += 1;
    }
    if (isOobSix(item)) {
      oobInBatch += 1;
    }

    if (options.answerStage && draft.citations.length > 0 && !searchRejected) {
      if (item.type !== "범위 밖" && hitTop3(item, cited)) falseRejectDenom += 1;
      const evidence = buildEvidence(draft);
      const allowed = draft.citations.map((c) => c.articleNo);
      try {
        const stage = await answerWithWorkersAi(env, options.model, item.q, evidence, allowed);
        const elapsed = Date.now() - started;
        times.push(elapsed);
        if (!stage) verdict = "모델실패→검색";
        else if (stage.kind === "reject") {
          verdict = "거절";
          rejected = true;
          answerPreview = NOT_FOUND_ANSWER;
          if (item.type !== "범위 밖" && hitTop3(item, cited)) falseReject += 1;
        } else if (stage.kind === "discard") {
          verdict = "근거검사탈락→검색";
        } else {
          verdict = "답";
          answerPreview = stage.text.slice(0, 240);
          modelArticles = stage.articles;
        }
        items.push({
          id: item.id,
          type: item.type,
          question: item.q,
          expected: item.ok,
          verdict,
          citedArticles: cited,
          searchMode,
          rejected,
          answerPreview,
          modelArticles,
          responseMs: elapsed,
        });
        if (isOobSix(item) && rejected) oobReject += 1;
        continue;
      } catch (error) {
        if (error instanceof Error && error.message === "AI_QUOTA") {
          return {
            quotaExceeded: true,
            model: options.model,
            offset: options.offset,
            limit: options.limit,
            total: allQuestions.length,
            items,
            summary: null,
          };
        }
      }
    }

    times.push(Date.now() - started);
    if (item.type === "범위 밖" && searchRejected) rejected = true;
    if (isOobSix(item) && rejected) oobReject += 1;
    items.push({
      id: item.id,
      type: item.type,
      question: item.q,
      expected: item.ok,
      verdict,
      citedArticles: cited,
      searchMode,
      rejected,
      answerPreview,
      modelArticles,
      responseMs: Date.now() - started,
    });
  }

  const summary = {
    hybridTop3Daily: `${hybridDailyHit}/${hybridDailyInBatch} (이번 배치, 전체 분모 24)`,
    holdoutTop3: `${holdoutHit}/${holdoutInBatch} (이번 배치, 전체 분모 17)`,
    falseReject: options.answerStage
      ? `${falseReject}/${falseRejectDenom} (이번 배치, 전체 in-scope 분모 최대 26)`
      : "answerStage=false",
    oobReject: `${oobReject}/${oobInBatch} (이번 배치, 전체 분모 6)`,
    responseMsMedian: median(times),
    similarityThreshold: SIMILARITY_THRESHOLD,
    embedModel: embedModel,
    workersEmbedModel: "@cf/baai/bge-m3",
    vectorDim: 1024,
  };

  return {
    quotaExceeded: false,
    model: options.model,
    offset: options.offset,
    limit: options.limit,
    total: allQuestions.length,
    processed: slice.length,
    answerStage: options.answerStage,
    summary,
    items,
  };
}