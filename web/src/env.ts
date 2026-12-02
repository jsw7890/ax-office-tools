export type Env = {
  SUPABASE_URL: string;
  SUPABASE_SERVICE_ROLE_KEY: string;
  SESSION_SECRET: string;
  EVAL_TOKEN?: string;
  EMBED_MODEL?: string;
  ANSWER_MODEL?: string;
  AI: Ai;
  ASSETS: Fetcher;
};