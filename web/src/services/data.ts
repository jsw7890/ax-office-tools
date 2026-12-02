import type { AxClient } from "../supabase.ts";

export async function getProfile(db: AxClient, userId: string) {
  const { data, error } = await db.from("profiles").select("id,name,email,role").eq("id", userId).maybeSingle();
  if (error || !data) throw error ?? new Error("profile missing");
  return data as { id: string; name: string; email: string; role: "staff" | "admin" };
}

export async function listChunks(db: AxClient) {
  const { data, error } = await db
    .from("regulation_chunks")
    .select("id, article_no, heading, content, sort_order, regulation_docs(title, base_date, source_url)")
    .order("sort_order");
  if (error) throw error;
  return (data ?? []).map((row) => {
    const doc = row.regulation_docs as { title: string; base_date: string; source_url: string };
    return {
      id: String(row.id),
      title: doc.title,
      articleNo: String(row.article_no),
      heading: String(row.heading),
      content: String(row.content),
      baseDate: String(doc.base_date).slice(0, 10),
      sourceUrl: String(doc.source_url),
    };
  });
}