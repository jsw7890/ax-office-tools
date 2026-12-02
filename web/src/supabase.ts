import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { Env } from "./env.ts";

export type AxClient = SupabaseClient<any, "ax", any>;

/** PostgREST `ax` 스키마: db.schema + Accept-Profile / Content-Profile */
export function createAxClient(env: Env): AxClient {
  return createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    db: { schema: "ax" },
    global: {
      headers: {
        Accept: "application/json",
        "Accept-Profile": "ax",
        "Content-Profile": "ax",
      },
    },
  });
}