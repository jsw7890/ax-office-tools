import type { Env } from "./env.ts";

export const EMBED_MODEL_WORKERS = "@cf/baai/bge-m3";
export const DEFAULT_ANSWER_CANDIDATES = [
  "@cf/qwen/qwen3-30b-a3b-fp8",
  "@cf/google/gemma-4-26b-a4b-it",
] as const;

const ANSWER_TIMEOUT_MS = 30_000;
const ANSWER_SYSTEM =
  '너는 사내 규정 안내 도우미다. 아래 근거 조문만 보고 판단한다. 반드시 키 answerable, articles, answer만 있는 JSON 한 개만 출력한다. 질문의 답이 조문에 있으면 "answerable":true 와 쉬운 한국어 2~4문장 "answer", 쓴 조문 번호만 "articles"에 넣는다. 근거 조문에 답이 없으면 "answerable":false 이고 "answer"는 "" 이다. 조문에 없는 숫자·예외·조항을 만들지 않는다.';

export type AnswerStageResult = {
  kind: "model" | "reject" | "discard";
  text: string;
  articles: string[];
  elapsedMs: number;
};

function parseJsonAnswer(raw: string): { answerable?: boolean; articles?: string[]; answer?: string } | null {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(raw.slice(start, end + 1)) as { answerable?: boolean; articles?: string[]; answer?: string };
  } catch {
    return null;
  }
}

export async function embedQuestion(env: Env, text: string): Promise<number[] | null> {
  try {
    const result = await env.AI.run(EMBED_MODEL_WORKERS, { text: [text] });
    const data = result as { data?: number[][] };
    const vector = data.data?.[0];
    return vector && vector.length > 0 ? vector : null;
  } catch {
    return null;
  }
}

export async function answerWithWorkersAi(
  env: Env,
  model: string,
  question: string,
  evidence: string,
): Promise<AnswerStageResult | null> {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ANSWER_TIMEOUT_MS);
  try {
    const response = await env.AI.run(model, {
      messages: [
        { role: "system", content: ANSWER_SYSTEM },
        {
          role: "user",
          content: `질문: ${question}\n\n근거 조문:\n${evidence}\n\nJSON만 출력하세요.`,
        },
      ],
      temperature: 0.2,
      max_tokens: 512,
    });
    clearTimeout(timer);
    const raw =
      typeof response === "string"
        ? response
        : ((response as { response?: string }).response ?? JSON.stringify(response));
    const parsed = parseJsonAnswer(raw);
    if (!parsed || parsed.answerable !== true) {
      return { kind: "reject", text: "", articles: [], elapsedMs: Date.now() - started };
    }
    const articles = (parsed.articles ?? []).map((a) => String(a));
    const text = String(parsed.answer ?? "").trim();
    if (!text || articles.length === 0) {
      return { kind: "reject", text: "", articles: [], elapsedMs: Date.now() - started };
    }
    return { kind: "model", text, articles, elapsedMs: Date.now() - started };
  } catch (error) {
    clearTimeout(timer);
    const message = error instanceof Error ? error.message : String(error);
    if (/limit|neuron|quota|rate/i.test(message)) {
      throw new Error("AI_QUOTA");
    }
    return null;
  }
}