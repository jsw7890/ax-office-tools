import assert from "node:assert/strict";
import { test } from "node:test";
import { createSessionTokenAsync, verifySessionToken } from "../web/src/session.ts";
import { checkIpRate } from "../web/src/rate-limit.ts";
import { answerFromChunks, NOT_FOUND_ANSWER } from "../shared/chat/answer.ts";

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