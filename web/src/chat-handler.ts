import { NOT_FOUND_ANSWER } from "../../shared/chat/answer.ts";
import { answerIsGrounded, articlesAllowed, normalizeArticleNo } from "../../shared/chat/grounding.ts";
import { requiredText } from "../../shared/chat/validate.ts";
import { mapDbError } from "../../shared/lib/errors.ts";
import { handleOfficeQuestion } from "./office.ts";
import { hybridSearch } from "./search.ts";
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

    if (draft.citations.length > 0) {
      try {
        const evidence = buildEvidence(
          draft.citations.map((c) => ({
            articleNo: c.articleNo,
            heading: c.heading,
            content: c.excerpt ?? "",
            title: c.docTitle,
          })),
        );
        const stage = await answerWithWorkersAi(env, answerModel, question, evidence);
        if (stage?.kind === "reject") {
          answer = NOT_FOUND_ANSWER;
          suggestHelpdesk = true;
          detail = `답변 모델 ${answerModel} · ${searchLabel}`;
        } else if (stage?.kind === "model") {
          const allowed = draft.citations.map((c) => c.articleNo);
          if (!articlesAllowed(stage.articles, allowed) || !answerIsGrounded(stage.text, evidence)) {
            detail = "모델 답이 조문과 맞지 않아 조문만 보여 줍니다";
          } else {
            answer = stage.text;
            citations = orderCitations(draft.citations, stage.articles);
            detail = `답변 모델 ${answerModel} · ${searchLabel}`;
          }
        }
      } catch (error) {
        if (error instanceof Error && error.message === "AI_QUOTA") {
          detail = "Workers AI 무료 한도에 가까워요. 잠시 후 다시 시도하거나 조문 검색 결과만 참고해 주세요.";
        }
      }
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