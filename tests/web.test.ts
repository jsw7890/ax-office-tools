import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { createSessionTokenAsync, verifySessionToken } from "../web/src/session.ts";
import { checkIpRate } from "../web/src/rate-limit.ts";
import { answerFromChunks, NOT_FOUND_ANSWER } from "../shared/chat/answer.ts";
import { EMBED_VECTOR_DIM } from "../web/src/workers-ai.ts";
import { BATCH_CHUNKS } from "../web/src/embed-admin.ts";
import { EmbedBatchError, formatPgVector, parseWorkersEmbedResponse } from "../web/src/workers-embed.ts";
import { splitParts } from "../web/src/embed-admin.ts";

test("session roundtrip", async () => {
  const token = await createSessionTokenAsync("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", "test-secret-at-least-16");
  const user = await verifySessionToken(token, "test-secret-at-least-16");
  assert.equal(user, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
});

test("ip rate limit", () => {
  const ip = "203.0.113.5";
  for (let i = 0; i < 10; i += 1) assert.equal(checkIpRate(ip, 10, 60_000), true);
  assert.equal(checkIpRate(ip, 10, 60_000), false);
});

test("keyword search still works from shared lib", () => {
  const chunks = [
    {
      id: "1",
      title: "근로기준법",
      articleNo: "제60조",
      heading: "연차 유급휴가",
      content: "연차 유급휴가는 1년간 80퍼센트 이상 출근한 근로자에게 15일을 준다.",
      baseDate: "2024-01-01",
      sourceUrl: "https://example.com",
    },
  ];
  const draft = answerFromChunks("연차휴가 며칠?", chunks);
  assert.ok(draft.citations.length > 0);
  assert.notEqual(draft.answer, NOT_FOUND_ANSWER);
});

test("supabase client sets ax profile headers", () => {
  const src = readFileSync("web/src/supabase.ts", "utf8");
  assert.match(src, /Accept-Profile.*ax/);
  assert.match(src, /Content-Profile.*ax/);
  assert.match(src, /schema:\s*"ax"/);
});

test("bge-m3 storage uses 1024 dimensions", () => {
  assert.equal(EMBED_VECTOR_DIM, 1024);
});

test("parseWorkersEmbedResponse handles data+shape and result wrapper", () => {
  const vec = Array.from({ length: 1024 }, () => 0.1);
  const direct = parseWorkersEmbedResponse({ data: [vec], shape: [1, 1024] }, 1);
  assert.equal(direct.vectors[0].length, 1024);
  const wrapped = parseWorkersEmbedResponse({ result: { data: [vec], shape: [1, 1024] } }, 1);
  assert.equal(wrapped.payloadKeys.includes("data"), true);
});

test("parseWorkersEmbedResponse throws embed batch error on mismatch", () => {
  assert.throws(
    () => parseWorkersEmbedResponse({ data: [[0.1]] }, 1),
    (error: unknown) => error instanceof EmbedBatchError && error.stage === "workers_ai",
  );
});

test("batch chunk limit stays within worker subrequest budget", () => {
  assert.ok(BATCH_CHUNKS <= 16);
});

test("formatPgVector and splitParts", () => {
  const v = formatPgVector([0.1, 0.2]);
  assert.match(v, /^\[0\.1,0\.2\]$/);
  assert.equal(splitParts("short").length, 1);
  assert.ok(splitParts("a".repeat(800)).length >= 1);
});
test("P0-3: out-of-scope expense topic is rejected when evidence lacks the term", async () => {
  const { uncoveredTopicTerm } = await import("../web/src/search.ts");
  const art58 = { heading: "근로시간 계산의 특례", content: "근로자가 출장이나 그 밖의 사유로 근로시간의 전부 또는 일부를 사업장 밖에서 근로하여" };
  assert.equal(uncoveredTopicTerm("출장비 정산은 어떻게 하나요?", [art58]), "출장비");
  assert.equal(uncoveredTopicTerm("출장 중 근로시간은 어떻게 계산하나요?", [art58]), null);
  assert.equal(uncoveredTopicTerm("연차유급휴가는 며칠 부여되나요?", [{ heading: "연차 유급휴가", content: "15일의 유급휴가를 주어야 한다." }]), null);
});

test("P0-3: pregnancy-only articles are dropped unless the question asks about pregnancy", async () => {
  const { filterMinorArticles } = await import("../web/src/search.ts");
  const base = { title: "근로기준법", baseDate: "2026-10-08", sourceUrl: "" };
  const chunks = [
    { ...base, id: "60", articleNo: "제60조", heading: "연차 유급휴가", content: "15일의 유급휴가" },
    { ...base, id: "74", articleNo: "제74조", heading: "임산부의 보호", content: "임신 중의 여성에게 출산 전과 출산 후를 통하여 90일의 출산전후휴가" },
  ];
  assert.deepEqual(filterMinorArticles("연차유급휴가는 며칠 부여되나요?", chunks).map((c) => c.id), ["60"]);
  assert.deepEqual(filterMinorArticles("출산휴가는 며칠인가요?", chunks).map((c) => c.id), ["60", "74"]);
});

test("P0-3: answer model runs with temperature 0", () => {
  const src = readFileSync("web/src/workers-ai.ts", "utf8");
  assert.match(src, /temperature:\s*0,/);
});

test("P0-1: helpdesk list links to /helpdesk/:id and the worker serves it", () => {
  const list = readFileSync("web/public/helpdesk.html", "utf8");
  assert.doesNotMatch(list, /ticket\.html/);
  assert.match(list, /href="\/helpdesk\/\$\{/);
  assert.match(readFileSync("web/src/index.ts", "utf8"), /app\.get\("\/helpdesk\/:id"/);
  assert.match(readFileSync("web/public/ticket.html", "utf8"), /\/api\/tickets\//);
});

test("P0-2: admin status buttons respect received → in_progress → done and show server errors", async () => {
  const src = readFileSync("web/public/app.js", "utf8");
  const sandbox: Record<string, unknown> = { document: { addEventListener() {} }, fetch() {} };
  sandbox.window = sandbox;
  new Function("window", "document", "fetch", src)(sandbox, sandbox.document, sandbox.fetch);
  const ax = (sandbox as { ax: { transitionBlockReason(a: string, b: string): string } }).ax;
  assert.notEqual(ax.transitionBlockReason("received", "done"), "");
  assert.equal(ax.transitionBlockReason("received", "in_progress"), "");
  assert.equal(ax.transitionBlockReason("in_progress", "done"), "");
  assert.notEqual(ax.transitionBlockReason("done", "in_progress"), "");
  const admin = readFileSync("web/public/admin-tickets.html", "utf8");
  assert.match(admin, /catch\(e\)/);
  assert.match(admin, /disabled title=/);
});
