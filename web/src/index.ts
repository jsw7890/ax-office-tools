import { Hono } from "hono";
import { AppError, mapDbError } from "../../shared/lib/errors.ts";
import { askQuestion } from "./chat-handler.ts";
import type { Env } from "./env.ts";
import { checkIpRate } from "./rate-limit.ts";
import {
  cancelReservation,
  createReservation,
  listAllReservations,
  listReservations,
  listRooms,
  saveRoom,
} from "./services/reservations.ts";
import { addComment, createTicket, getTicket, listAllTickets, listMyTickets, updateTicketStatus } from "./services/tickets.ts";
import { getProfile, listChunks } from "./services/data.ts";
import { listNotifications } from "./services/notifications.ts";
import { createSessionTokenAsync, clearSessionCookie, readCookie, sessionCookie, verifySessionToken } from "./session.ts";
import { createAxClient } from "./supabase.ts";
import { DEFAULT_ANSWER_CANDIDATES } from "./workers-ai.ts";
import { requireEvalToken } from "./eval-auth.ts";
import { embedRegulationsBatch } from "./embed-admin.ts";
import { EmbedBatchError } from "./workers-embed.ts";
import { runEvalBatch, type EvalQuestion } from "./eval-run.ts";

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

app.get("/api/admin/reservations", async (c) => {
  try {
    const { db, profile } = await requireUser(c);
    return json(await listAllReservations(db, profile.role));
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

async function loadEvalQuestions(c: { env: Env; req: { url: string } }): Promise<EvalQuestion[]> {
  const base = new URL(c.req.url);
  const main = (await (await c.env.ASSETS.fetch(new URL("/eval-questions.json", base))).json()) as EvalQuestion[];
  const hold = (await (await c.env.ASSETS.fetch(new URL("/eval-holdout.json", base))).json()) as EvalQuestion[];
  const oob = (await (await c.env.ASSETS.fetch(new URL("/eval-oob-six.json", base))).json()) as EvalQuestion[];
  const merged = [...main, ...hold, ...oob];
  const seen = new Set<string>();
  return merged.filter((q) => {
    if (seen.has(q.id)) return false;
    seen.add(q.id);
    return true;
  });
}

app.get("/api/eval", async (c) => {
  if (!requireEvalToken(c)) return json({ error: "forbidden" }, 403);
  const db = createAxClient(c.env);
  const model = c.req.query("model") ?? c.env.ANSWER_MODEL ?? DEFAULT_ANSWER_CANDIDATES[0];
  const offset = Math.max(0, Number(c.req.query("offset") ?? 0));
  const limit = Math.min(50, Math.max(1, Number(c.req.query("limit") ?? 10)));
  const answerStage = (c.req.query("answerStage") ?? "1") !== "0";
  const all = await loadEvalQuestions(c);
  const result = await runEvalBatch(c.env, db, all, { model, offset, limit, answerStage });
  return json(result);
});

app.post("/api/eval", async (c) => {
  if (!requireEvalToken(c)) return json({ error: "forbidden" }, 403);
  const db = createAxClient(c.env);
  const body = (await c.req.json().catch(() => ({}))) as { model?: string; offset?: number; limit?: number; answerStage?: boolean };
  const model = c.req.query("model") ?? body.model ?? c.env.ANSWER_MODEL ?? DEFAULT_ANSWER_CANDIDATES[0];
  const offset = Math.max(0, Number(c.req.query("offset") ?? body.offset ?? 0));
  const limit = Math.min(50, Math.max(1, Number(c.req.query("limit") ?? body.limit ?? 10)));
  const answerStage = (c.req.query("answerStage") ?? String(body.answerStage ?? "1")) !== "0";
  const all = await loadEvalQuestions(c);
  const result = await runEvalBatch(c.env, db, all, { model, offset, limit, answerStage });
  return json(result);
});

app.post("/api/admin/embed-regulations", async (c) => {
  if (!requireEvalToken(c)) return json({ error: "forbidden" }, 403);
  const db = createAxClient(c.env);
  try {
    const result = await embedRegulationsBatch(c.env, db);
    return json(result);
  } catch (error) {
    if (error instanceof EmbedBatchError) {
      return json(
        {
          error: "embed failed",
          stage: error.stage,
          message: error.message,
          detail: error.detail,
        },
        500,
      );
    }
  const message = error instanceof Error ? error.message.slice(0, 300) : "embed failed";
  return json({ error: "embed failed", stage: "unknown", message, detail: {} }, 500);
  }
});

// IT 문의 상세: /helpdesk/:id 는 정적 ticket.html 을 돌려주고, 화면이 주소의 id로 /api/tickets/:id 를 읽습니다.
app.get("/helpdesk/:id", async (c) => {
  const page = await c.env.ASSETS.fetch(new Request(new URL("/ticket", c.req.url)));
  return new Response(page.body, { status: page.status, headers: page.headers });
});

app.all("*", async (c) => c.env.ASSETS.fetch(c.req.raw));

export default app;
