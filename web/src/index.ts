import { Hono } from "hono";
import { AppError, mapDbError } from "../../shared/lib/errors.ts";
import { askQuestion } from "./chat-handler.ts";
import type { Env } from "./env.ts";
import { checkIpRate } from "./rate-limit.ts";
import {
  cancelReservation,
  createReservation,
  listReservations,
  listRooms,
  saveRoom,
} from "./services/reservations.ts";
import { addComment, createTicket, getTicket, listAllTickets, listMyTickets, updateTicketStatus } from "./services/tickets.ts";
import { getProfile, listChunks } from "./services/data.ts";
import { listNotifications } from "./services/notifications.ts";
import { createSessionTokenAsync, clearSessionCookie, readCookie, sessionCookie, verifySessionToken } from "./session.ts";
import { createAxClient } from "./supabase.ts";
import { embedQuestion, DEFAULT_ANSWER_CANDIDATES, answerWithWorkersAi } from "./workers-ai.ts";
import { hybridSearch, SIMILARITY_THRESHOLD } from "./search.ts";
import { parseOfficeIntent } from "../../shared/chat/intent.ts";
import { answerFromChunks, NOT_FOUND_ANSWER, OFF_TOPIC_ANSWER } from "../../shared/chat/answer.ts";

const STAFF_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ADMIN_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

const app = new Hono<{ Bindings: Env }>();

function json(data: unknown, status = 200, headers: HeadersInit = {}) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", ...headers } });
}

function errorResponse(error: unknown) {
  const mapped = error instanceof AppError ? error : mapDbError(error);
  return json({ error: mapped.message, code: mapped.code }, mapped.status);
}

async function requireUser(c: { req: { raw: Request }; env: Env }) {
  const secret = c.env.SESSION_SECRET;
  if (!secret || secret.length < 16) throw new AppError(503, "세션 비밀값이 설정되지 않았습니다.", "config");
  const token = readCookie(c.req.raw);
  if (!token) throw new AppError(401, "로그인이 필요합니다.", "auth");
  const userId = await verifySessionToken(token, secret);
  if (!userId) throw new AppError(401, "로그인이 필요합니다.", "auth");
  const db = createAxClient(c.env);
  const profile = await getProfile(db, userId);
  return { db, userId, profile };
}

app.post("/api/auth/login", async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { email?: string };
  const email = String(body.email ?? "").trim().toLowerCase();
  const userId = email === "admin@example.com" ? ADMIN_ID : email === "staff@example.com" ? STAFF_ID : "";
  if (!userId) return json({ error: "샘플 계정만 사용할 수 있습니다." }, 400);
  const token = await createSessionTokenAsync(userId, c.env.SESSION_SECRET);
  return json({ ok: true }, 200, { "set-cookie": sessionCookie(token) });
});

app.post("/api/auth/logout", async () => json({ ok: true }, 200, { "set-cookie": clearSessionCookie() }));

app.get("/api/auth/me", async (c) => {
  try {
    const { profile } = await requireUser(c);
    return json({ id: profile.id, name: profile.name, email: profile.email, role: profile.role });
  } catch (error) {
    return errorResponse(error);
  }
});

app.get("/api/rooms", async (c) => {
  try {
    const { db } = await requireUser(c);
    return json(await listRooms(db));
  } catch (error) {
    return errorResponse(error);
  }
});

app.post("/api/rooms", async (c) => {
  try {
    const { db, userId, profile } = await requireUser(c);
    const body = await c.req.json();
    return json(await saveRoom(db, userId, profile.role, body));
  } catch (error) {
    return errorResponse(error);
  }
});

app.patch("/api/rooms/:id", async (c) => {
  try {
    const { db, userId, profile } = await requireUser(c);
    const body = await c.req.json();
    return json(await saveRoom(db, userId, profile.role, { ...body, id: c.req.param("id") }));
  } catch (error) {
    return errorResponse(error);
  }
});

app.get("/api/reservations", async (c) => {
  try {
    const { db, userId } = await requireUser(c);
    const date = c.req.query("date");
    const mine = c.req.query("mine") === "1";
    return json(await listReservations(db, userId, date, mine));
  } catch (error) {
    return errorResponse(error);
  }
});

app.post("/api/reservations", async (c) => {
  try {
    const { db, userId } = await requireUser(c);
  const body = await c.req.json();
    return json(await createReservation(db, userId, body));
  } catch (error) {
    return errorResponse(error);
  }
});

app.delete("/api/reservations/:id", async (c) => {
  try {
    const { db, userId, profile } = await requireUser(c);
    await cancelReservation(db, userId, profile.role, c.req.param("id"));
    return json({ ok: true });
  } catch (error) {
    return errorResponse(error);
  }
});

app.get("/api/tickets", async (c) => {
  try {
    const { db, userId, profile } = await requireUser(c);
    if (profile.role === "admin") {
      return json(await listAllTickets(db, c.req.query("status") ?? undefined, c.req.query("category") ?? undefined));
    }
    return json(await listMyTickets(db, userId));
  } catch (error) {
    return errorResponse(error);
  }
});

app.post("/api/tickets", async (c) => {
  try {
    const { db, userId } = await requireUser(c);
    return json(await createTicket(db, userId, await c.req.json()));
  } catch (error) {
    return errorResponse(error);
  }
});

app.get("/api/tickets/:id", async (c) => {
  try {
    const { db, userId, profile } = await requireUser(c);
    return json(await getTicket(db, userId, profile.role, c.req.param("id")));
  } catch (error) {
    return errorResponse(error);
  }
});

app.patch("/api/tickets/:id", async (c) => {
  try {
    const { db, profile } = await requireUser(c);
    const body = await c.req.json();
    return json(await updateTicketStatus(db, profile.role, c.req.param("id"), body.status));
  } catch (error) {
    return errorResponse(error);
  }
});

app.post("/api/tickets/:id/comments", async (c) => {
  try {
    const { db, userId, profile } = await requireUser(c);
    const body = await c.req.json();
    return json(await addComment(db, userId, profile.role, c.req.param("id"), body.body));
  } catch (error) {
    return errorResponse(error);
  }
});

app.post("/api/chat", async (c) => {
  try {
    const ip = c.req.header("cf-connecting-ip") ?? c.req.header("x-forwarded-for") ?? "unknown";
    if (!checkIpRate(ip, 10, 60_000)) {
      return json({ error: "짧은 시간에 너무 많은 요청입니다. 잠시 후 다시 시도해 주세요." }, 429);
    }
    const { db, userId } = await requireUser(c);
    const body = await c.req.json();
    return json(await askQuestion(c.env, db, userId, body.question));
  } catch (error) {
    return errorResponse(error);
  }
});

app.get("/api/chat/status", async (c) => {
  return json({
    available: true,
    used: false,
    model: c.env.ANSWER_MODEL ?? "@cf/qwen/qwen3-30b-a3b-fp8",
    mode: "hybrid",
    detail: "Workers AI bge-m3 · 혼합 검색",
  });
});

app.get("/api/notifications", async (c) => {
  try {
    const { db, userId } = await requireUser(c);
    return json(await listNotifications(db, userId));
  } catch (error) {
    return errorResponse(error);
  }
});

app.post("/api/eval", async (c) => {
  const token = c.req.header("authorization")?.replace(/^Bearer\s+/i, "") ?? c.req.query("token");
  if (!c.env.EVAL_TOKEN || token !== c.env.EVAL_TOKEN) return json({ error: "forbidden" }, 403);
  const db = createAxClient(c.env);
  const body = (await c.req.json().catch(() => ({}))) as { model?: string };
  const model = body.model ?? c.env.ANSWER_MODEL ?? DEFAULT_ANSWER_CANDIDATES[0];
  const questions = await c.env.ASSETS.fetch(new URL("/eval-questions.json", c.req.url));
  const list = (await questions.json()) as Array<{ id: string; type: string; q: string; ok: string[] }>;
  const chunks = await listChunks(db);
  const rows: Array<Record<string, unknown>> = [];
  for (const item of list) {
    const started = Date.now();
    const route = parseOfficeIntent(item.q).action;
    if (route !== "none") {
      rows.push({ id: item.id, type: item.type, route, verdict: "업무 오분류", ms: Date.now() - started });
      continue;
    }
    const vector = await embedQuestion(c.env, item.q);
    const { draft, searchMode } = await hybridSearch(db, item.q, chunks, vector, c.env.EMBED_MODEL ?? "bge-m3");
    const cited = draft.citations.map((x) => x.articleNo).slice(0, 3);
    const rejected = draft.answer === NOT_FOUND_ANSWER || draft.answer === OFF_TOPIC_ANSWER;
    let verdict = "search";
    if (item.ok.length === 0) verdict = rejected ? "거절" : "미거절";
    else if (cited.some((a) => item.ok.includes(a))) verdict = "정답";
    else verdict = rejected ? "거절" : "오답";
    let answer = draft.answer;
    if (draft.citations.length > 0 && !rejected) {
      const evidence = draft.citations.map((ci) => ci.excerpt ?? "").join("\n");
      const stage = await answerWithWorkersAi(c.env, model, item.q, evidence);
      if (stage?.kind === "reject") answer = NOT_FOUND_ANSWER;
      else if (stage?.kind === "model") answer = stage.text;
    }
    rows.push({ id: item.id, type: item.type, searchMode, cited, rejected: answer === NOT_FOUND_ANSWER || answer === OFF_TOPIC_ANSWER, verdict, ms: Date.now() - started, threshold: SIMILARITY_THRESHOLD });
  }
  return json({ model, rows, note: "배포 후 동일 질문 세트 재실행용" });
});

app.all("*", async (c) => c.env.ASSETS.fetch(c.req.raw));

export default app;