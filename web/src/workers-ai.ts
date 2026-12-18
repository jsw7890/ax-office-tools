import { answerIsGrounded, articlesAllowed, containsHangulQuantity, normalizeArticleNo } from "../../shared/chat/grounding.ts";
import type { Env } from "./env.ts";

import { embedTextsWorkers, EMBED_VECTOR_DIM } from "./workers-embed.ts";

export { EMBED_MODEL_WORKERS, EMBED_VECTOR_DIM } from "./workers-embed.ts";
export const DEFAULT_ANSWER_CANDIDATES = [
  "@cf/qwen/qwen3-30b-a3b-fp8",
  "@cf/google/gemma-4-26b-a4b-it",
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
] as const;

const ANSWER_TIMEOUT_MS = 30_000;
const ANSWER_SYSTEM =
  '너는 사내 규정 안내 도우미다. 아래 근거 조문만 보고 판단한다. 반드시 키 answerable, articles, answer만 있는 JSON 한 개만 출력한다. 질문의 답이 조문에 있으면 "answerable":true 와 쉬운 한국어 2~4문장 "answer", 쓴 조문 번호만 "articles"에 넣는다. 근거 조문에 답이 없으면 "answerable":false 이고 "answer"는 "" 이다. 조문에 없는 숫자·예외·조항을 만들지 않는다. 질문이 묻는 대상(예: 비용·금액·절차·서류)이 근거 조문에 직접 나오지 않으면, 비슷한 단어가 있어도 다른 주제의 조문으로 답하지 말고 "answerable":false 로 둔다.';

export type AnswerStageResult = {
  kind: "model" | "reject" | "discard";
  text: string;
  articles: string[];
  elapsedMs: number;
};

function parseJsonAnswer(raw: string): { answerable?: boolean; articles?: string[]; answer?: string } | null {
  const trimmed = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  const body = start >= 0 ? trimmed.slice(start, end + 1) : trimmed;
  try {
    return JSON.parse(body) as { answerable?: boolean; articles?: string[]; answer?: string };
  } catch {
    return null;
  }
}

export async function embedQuestion(env: Env, text: string): Promise<number[] | null> {
  try {
    const vectors = await embedTextsWorkers(env, [text]);
    return vectors[0] ?? null;
  } catch {
    return null;
  }
}

export async function answerWithWorkersAi(
  env: Env,
  model: string,
  question: string,
  evidence: string,
  allowedArticles: string[],
): Promise<AnswerStageResult | null> {
  const started = Date.now();
  try {
    const response = await env.AI.run(model, {
      messages: [
        { role: "system", content: ANSWER_SYSTEM },
        {
          role: "user",
          content: `질문: ${question}\n\n근거 조문:\n${evidence}\n\nJSON만 출력하세요.`,
        },
      ],
      // 같은 질문에 같은 답을 내도록 무작위성을 끕니다(12-14·12-18 점검 P0: 같은 질문 답이 갈림).
      temperature: 0,
      max_tokens: 512,
    });
    const raw =
      typeof response === "string"
        ? response
        : ((response as { response?: string }).response ?? JSON.stringify(response));
    const parsed = parseJsonAnswer(raw);
    const elapsedMs = Date.now() - started;
    if (!parsed || parsed.answerable !== true) {
      return { kind: "reject", text: "", articles: [], elapsedMs };
    }
    const articles = (parsed.articles ?? []).map((a) => normalizeArticleNo(String(a))).filter(Boolean);
    const text = String(parsed.answer ?? "").trim();
    if (!text || articles.length === 0) {
      return { kind: "reject", text: "", articles: [], elapsedMs };
    }
    if (!articlesAllowed(articles, allowedArticles)) {
      return { kind: "reject", text: "", articles, elapsedMs };
    }
    if (containsHangulQuantity(text) || !answerIsGrounded(text, evidence)) {
      return { kind: "discard", text: "", articles, elapsedMs };
    }
    return { kind: "model", text, articles, elapsedMs };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (/limit|neuron|quota|rate/i.test(message)) {
      throw new Error("AI_QUOTA");
    }
    return null;
  }
}