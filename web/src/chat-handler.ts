import { NOT_FOUND_ANSWER } from "../../shared/chat/answer.ts";
import { normalizeArticleNo } from "../../shared/chat/grounding.ts";
import { requiredText } from "../../shared/chat/validate.ts";
import { mapDbError } from "../../shared/lib/errors.ts";
import { handleOfficeQuestion } from "./office.ts";
import { hybridSearch, uncoveredTopicTerm } from "./search.ts";
import { listChunks, getProfile } from "./services/data.ts";
import type { AxClient } from "./supabase.ts";
import { answerWithWorkersAi, embedQuestion } from "./workers-ai.ts";
import type { Env } from "./env.ts";

function buildEvidence(citations: Array<{ articleNo: string; heading: string; content: string; title: string }>): string {
  return citations
    .map((c) => `${c.title} ${c.articleNo}(${c.heading})\n${c.content.slice(0, 1200)}`)
    .join("\n\n")
    .slice(0, 3000);
}

// 모델 요약이 없을 때(근거 검사 탈락·모델 오류·한도) 조문 원문을 통째로 보여 주지 않고 한 줄 안내와 대표 조문 하나만 남깁니다
// (12-18 회귀 R4·R9: 요약 대신 조문 발췌 덤프 + 무관 인용이 노출됨).
export function fallbackAnswer(citation: { articleNo: string; heading: string }): string {
  return `요약을 만들지 못했어요. 관련 조문: ${citation.articleNo}(${citation.heading}). 아래 근거에서 원문을 확인해 주세요.`;
}

function orderCitations<T extends { articleNo: string }>(citations: T[], articles: string[]): T[] {
  const wanted = articles.map(normalizeArticleNo);
  const ordered = wanted
    .map((article) => citations.find((c) => normalizeArticleNo(c.articleNo) === article))
    .filter((c): c is T => Boolean(c));
  const rest = citations.filter((c) => !wanted.includes(normalizeArticleNo(c.articleNo)));
  return [...ordered, ...rest];
}

export async function askQuestion(env: Env, db: AxClient, userId: string, questionInput: unknown) {
  const question = requiredText(questionInput, 500, "질문");
  const model = env.EMBED_MODEL ?? "bge-m3";
  const answerModel = env.ANSWER_MODEL ?? "@cf/qwen/qwen3-30b-a3b-fp8";
  try {
    const profile = await getProfile(db, userId);
    const office = await handleOfficeQuestion(db, userId, question, profile.role);
    if (office) {
      const { data: saved, error } = await db
        .from("chat_logs")
        .insert({ user_id: userId, question, answer: office.answer, cited_chunk_ids: [] })
        .select("id,created_at")
        .single();
      if (error) throw error;
      return {
        id: String(saved!.id),
        question,
        answer: office.answer,
        citations: office.citations,
        suggestHelpdesk: office.suggestHelpdesk,
        pendingActions: office.pendingActions,
        llm: {
          available: true,
          used: false,
          model: answerModel,
          mode: "article_search",
          detail: "회의실·IT 업무는 규칙으로 처리합니다. 규정 질문은 Workers AI·혼합 검색으로 답합니다.",
        },
      };
    }

    const chunks = await listChunks(db);
    const questionVector = await embedQuestion(env, question);
    const { draft, searchMode } = await hybridSearch(db, question, chunks, questionVector, model);
    const searchLabel = searchMode === "hybrid" ? "혼합 검색" : "키워드 검색";
    let answer = draft.answer;
    let citations = draft.citations;
    let suggestHelpdesk = draft.suggestHelpdesk;
    let detail = `${searchLabel}으로 답했습니다.`;
    let outOfScope = draft.citations.length === 0;
    let modelAnswered = false;

    const missingTerm = draft.citations.length > 0 ? uncoveredTopicTerm(question, draft.citations) : null;
    if (missingTerm) {
      // 규정에 없는 주제(예: 출장비)는 모델에 넘기지 않고 같은 거절 답을 냅니다 → 같은 질문 같은 결과.
      answer = NOT_FOUND_ANSWER;
      citations = [];
      suggestHelpdesk = true;
      outOfScope = true;
      detail = `규정에 없는 주제(${missingTerm})라 답하지 않았습니다 · ${searchLabel}`;
    } else if (draft.citations.length > 0) {
      try {
        const evidence = buildEvidence(
          draft.citations.map((c) => ({
            articleNo: c.articleNo,
            heading: c.heading,
            content: c.excerpt ?? "",
            title: c.docTitle,
          })),
        );
        const allowed = draft.citations.map((c) => c.articleNo);
        const stage = await answerWithWorkersAi(env, answerModel, question, evidence, allowed);
        if (stage?.kind === "reject") {
          answer = NOT_FOUND_ANSWER;
          citations = [];
          suggestHelpdesk = true;
          outOfScope = true;
          detail = `답변 모델 ${answerModel} · ${searchLabel}`;
        } else if (stage?.kind === "discard") {
          detail = "모델 답이 조문과 맞지 않아 조문만 보여 줍니다";
          // 요약 실패 안내에 남길 조문은 모델이 고른 조문을 앞세웁니다(검색 1순위가 틀린 경우 대비).
          citations = orderCitations(draft.citations, stage.articles);
        } else if (stage?.kind === "model") {
          answer = stage.text;
          modelAnswered = true;
          // 모델이 실제로 쓴 조문만 근거로 보여 줍니다(무관 조문 노이즈 제거).
          const used = new Set(stage.articles.map(normalizeArticleNo));
          const ordered = orderCitations(draft.citations, stage.articles);
          const usedOnly = ordered.filter((c) => used.has(normalizeArticleNo(c.articleNo)));
          citations = usedOnly.length > 0 ? usedOnly : ordered;
          detail = `답변 모델 ${answerModel} · ${searchLabel}`;
        }
      } catch (error) {
        if (error instanceof Error && error.message === "AI_QUOTA") {
          detail = "Workers AI 무료 한도에 가까워요. 잠시 후 다시 시도하거나 조문 검색 결과만 참고해 주세요.";
        }
      }
    }

    if (!outOfScope && !modelAnswered && citations.length > 0) {
      citations = citations.slice(0, 1);
      answer = fallbackAnswer(citations[0]);
    }

    const citedIds = citations.map((c) => c.chunkId);
    const { data: saved, error } = await db
      .from("chat_logs")
      .insert({ user_id: userId, question, answer, cited_chunk_ids: citedIds })
      .select("id,created_at")
      .single();
    if (error) throw error;

    return {
      id: String(saved!.id),
      question,
      answer,
      citations,
      suggestHelpdesk,
      outOfScope,
      pendingActions: [],
      llm: {
        available: true,
        used: detail.includes("답변 모델"),
        model: answerModel,
        mode: searchMode === "hybrid" ? "hybrid" : "article_search",
        searchMode,
        detail: `Workers AI bge-m3 · ${detail}`,
      },
    };
  } catch (error) {
    throw mapDbError(error);
  }
}