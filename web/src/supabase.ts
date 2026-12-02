import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { Env } from "./env.ts";

export type AxClient = SupabaseClient<any, "ax", any>;

export function createAxClient(env: Env): AxClient {
  return createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
    db: { schema: "ax" },
  });
}