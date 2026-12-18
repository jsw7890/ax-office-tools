import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { colloquialGlosses, rankKeywordHits, type ProvidedChunk } from "../shared/chat/answer.ts";
import { answerIsGrounded, containsHangulQuantity, dropUnsupportedSentences } from "../shared/chat/grounding.ts";
import { askQuestion, fallbackAnswer } from "../web/src/chat-handler.ts";
import { filterMinorArticles } from "../web/src/search.ts";
import { answerWithWorkersAi } from "../web/src/workers-ai.ts";

const law = JSON.parse(readFileSync(new URL("../data/regulations/labor-standards-act.json", import.meta.url), "utf8"));
const chunks: ProvidedChunk[] = law.chunks.map((c: { articleNo: string; heading: string; content: string }, i: number) => ({
  id: String(i + 1),
  title: law.title,
  articleNo: c.articleNo,
  heading: c.heading,
  content: c.content,
  baseDate: law.baseDate,
  sourceUrl: law.sourceUrl,
}));
const byArticle = (no: string) => chunks.find((c) => c.articleNo === no)!;

describe("골든셋 R11(D09) 일상어 출산 질문", () => {
  test("'아기 낳으면' 질문은 제74조를 근거에서 빼지 않는다", () => {
    assert.equal(filterMinorArticles("아기 낳으면 얼마나 쉴 수 있어?", [byArticle("제74조")]).length, 1);
  });
  test("'아기 낳으면' 키워드 검색 1순위가 제74조다", () => {
    assert.equal(rankKeywordHits("아기 낳으면 얼마나 쉴 수 있어?", chunks)[0]?.articleNo, "제74조");
  });
  test("출산과 무관한 질문에는 여전히 제74조를 뺀다", () => {
    assert.equal(filterMinorArticles("연차유급휴가는 며칠 부여되나요?", [byArticle("제74조")]).length, 0);
    assert.equal(filterMinorArticles("돌 안 된 아기가 있는데 근무 중에 젖 먹일 시간을 받을 수 있어?", [byArticle("제74조")]).length, 0);
  });
  test("일상어 풀이는 일상어가 있을 때만 붙는다", () => {
    assert.deepEqual(colloquialGlosses("아기 낳으면 얼마나 쉴 수 있어?"), ["출산(출산전후휴가)"]);
    assert.deepEqual(colloquialGlosses("남자도 출산휴가 받을 수 있어?"), []);
    assert.deepEqual(colloquialGlosses("육아휴직은 최대 몇 년 쓸 수 있어?"), []);
  });
});

describe("골든셋 R4·R9 요약 실패 시 원문 덤프 금지", () => {
  test("조문의 '100분의 70'을 모델이 70%로 옮기면 근거로 인정한다", () => {
    const evidence = byArticle("제46조").content;
    assert.equal(answerIsGrounded("평균임금의 70% 이상을 받을 수 있습니다.", evidence), true);
    assert.equal(answerIsGrounded("평균임금의 80% 이상을 받을 수 있습니다.", evidence), false);
  });
  test("한글 수사는 단위가 붙을 때만 수량으로 본다", () => {
    assert.equal(containsHangulQuantity("명백한 사유가 있으면 추천합니다."), false);
    assert.equal(containsHangulQuantity("백분의 50을 더 받습니다."), true);
    assert.equal(containsHangulQuantity("삼십일 전에 알려야 합니다."), true);
  });
  test("요약 실패 안내는 한 줄이고 조문 원문을 담지 않는다", () => {
    const text = fallbackAnswer({ articleNo: "제46조", heading: "휴업수당" });
    assert.match(text, /제46조\(휴업수당\)/);
    assert.ok(!text.includes("\n"));
    assert.ok(!text.includes("귀책사유"));
  });
});

describe("골든셋 R7 조문에 없는 문장 금지", () => {
  const evidence = byArticle("제54조").content;
  test("조문에 없는 '포함됩니다' 문장은 뺀다", () => {
    const out = dropUnsupportedSentences(
      "근로시간이 4시간이면 30분 이상, 8시간이면 1시간 이상의 휴게시간을 근로시간 도중에 줘야 합니다. 점심시간은 이 휴게시간에 포함됩니다.",
      evidence,
    );
    assert.equal(out.dropped.length, 1);
    assert.ok(!out.text.includes("점심시간은 이 휴게시간에 포함"));
    assert.ok(out.text.includes("30분 이상"));
  });
  test("조문에 같은 말이 있으면 남긴다", () => {
    const out = dropUnsupportedSentences("평균임금의 100분의 70에 해당하는 금액이 통상임금을 넘으면 통상임금을 줄 수 있습니다.", byArticle("제46조").content);
    assert.equal(out.dropped.length, 0);
  });
});

function fakeAiEnv(answer: Record<string, unknown>) {
  const calls: Array<{ messages: Array<{ role: string; content: string }> }> = [];
  return {
    calls,
    env: { AI: { run: async (_model: string, input: never) => (calls.push(input), { response: JSON.stringify(answer) }) } } as never,
  };
}

describe("답변 모델 단계", () => {
  test("R7형 답: 해석 문장만 빼고 답한다", async () => {
    const { env } = fakeAiEnv({
      answerable: true,
      articles: ["제54조"],
      answer: "4시간 일하면 30분 이상, 8시간 일하면 1시간 이상 쉬는 시간을 줘야 해요. 점심시간은 이 휴게시간에 포함됩니다.",
    });
    const stage = await answerWithWorkersAi(env, "m", "점심시간은 몇 분 줘야 해?", byArticle("제54조").content, ["제54조"]);
    assert.equal(stage?.kind, "model");
    assert.ok(!stage!.text.includes("포함됩니다"));
  });
  test("모든 문장이 해석이면 조문 안내(discard)로 넘긴다", async () => {
    const { env } = fakeAiEnv({ answerable: true, articles: ["제54조"], answer: "점심시간은 휴게시간에 포함됩니다." });
    const stage = await answerWithWorkersAi(env, "m", "점심시간은 몇 분 줘야 해?", byArticle("제54조").content, ["제54조"]);
    assert.equal(stage?.kind, "discard");
  });
  test("일상어 질문은 조문 용어 풀이를 모델에 함께 넘기고, 규칙에 해석 금지가 있다", async () => {
    const { env, calls } = fakeAiEnv({ answerable: true, articles: ["제74조"], answer: "출산 전후로 90일의 출산전후휴가를 받을 수 있어요." });
    const stage = await answerWithWorkersAi(env, "m", "아기 낳으면 얼마나 쉴 수 있어?", byArticle("제74조").content, ["제74조"]);
    assert.equal(stage?.kind, "model");
    assert.match(calls[0].messages[1].content, /일상어 뜻: 출산/);
    assert.match(calls[0].messages[0].content, /포함된다/);
  });
});

// askQuestion 전체 경로: 모델 답이 근거 검사에서 떨어지면 원문 덤프 대신 한 줄 안내 + 대표 조문 하나
function fakeDb(saved: { answer?: string; cited?: string[] }) {
  const rows = [byArticle("제56조"), byArticle("제70조"), byArticle("제43조")];
  const chain = (result: unknown) => {
    const obj: Record<string, unknown> = {};
    for (const key of ["select", "eq", "order", "maybeSingle", "single"]) obj[key] = () => obj;
    obj.then = (resolve: (v: unknown) => void) => resolve(result);
    return obj;
  };
  return {
    from(table: string) {
      if (table === "profiles") return chain({ data: { id: "u", name: "n", email: "e", role: "staff" }, error: null });
      if (table === "regulation_chunks")
        return chain({
          data: chunks.map((c) => ({ id: c.id, article_no: c.articleNo, heading: c.heading, content: c.content, sort_order: 0, regulation_docs: { title: c.title, base_date: c.baseDate, source_url: c.sourceUrl } })),
          error: null,
        });
      if (table === "regulation_embeddings") return chain({ count: 100, error: null });
      if (table === "chat_logs")
        return {
          insert(row: { answer: string; cited_chunk_ids: string[] }) {
            saved.answer = row.answer;
            saved.cited = row.cited_chunk_ids;
            return chain({ data: { id: 1, created_at: "now" }, error: null });
          },
        };
      throw new Error(`unexpected table ${table}`);
    },
    rpc: async () => ({ data: rows.map((r) => ({ id: r.id, similarity: 0.8 })), error: null }),
  } as never;
}

describe("askQuestion 요약 실패 경로", () => {
  test("근거 검사 탈락 시 조문 원문 덤프 대신 한 줄 안내와 대표 조문 하나만 보여 준다", async () => {
    const saved: { answer?: string; cited?: string[] } = {};
    const env = {
      AI: {
        run: async (model: string) => {
          if (model.includes("bge")) return { data: [new Array(1024).fill(0.01)], shape: [1, 1024] };
          // 조문에 없는 숫자(99%)로 근거 검사 탈락을 유도합니다.
          return { response: JSON.stringify({ answerable: true, articles: ["제56조"], answer: "야간에는 99% 더 받아요." }) };
        },
      },
    } as never;
    const out = await askQuestion(env, fakeDb(saved), "u", "밤 10시 넘어서 일하면 돈을 더 받아?");
    assert.equal(out.citations.length, 1);
    assert.equal(out.citations[0].articleNo, "제56조");
    assert.match(out.answer, /^요약을 만들지 못했어요/);
    assert.ok(!out.answer.includes("통상임금의 100분의 50"));
    assert.equal(saved.answer, out.answer);
  });
});
