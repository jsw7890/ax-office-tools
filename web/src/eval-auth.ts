import type { Context } from "hono";
import type { Env } from "./env.ts";

export function readEvalToken(c: Context<{ Bindings: Env }>): string | null {
  return c.req.header("authorization")?.replace(/^Bearer\s+/i, "") ?? c.req.query("token") ?? null;
}

export function requireEvalToken(c: Context<{ Bindings: Env }>): boolean {
  const token = readEvalToken(c);
  return Boolean(c.env.EVAL_TOKEN && token === c.env.EVAL_TOKEN);
}