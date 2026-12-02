import { AppError, mapDbError } from "../../../shared/lib/errors.ts";
import { oneOf, requiredText, requiredUuid } from "../../../shared/chat/validate.ts";
import type { AxClient } from "../supabase.ts";

const CATEGORIES = ["pc", "account", "printer_network", "etc"] as const;
const URGENCIES = ["normal", "urgent"] as const;
const STATUSES = ["received", "in_progress", "done"] as const;

export type Ticket = {
  id: string;
  requesterId: string;
  requesterName: string;
  category: string;
  title: string;
  description: string;
  urgency: string;
  status: string;
  createdAt: string;
  updatedAt: string;
  doneAt: string | null;
};

async function run<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    throw mapDbError(error);
  }
}

export async function createTicket(
  db: AxClient,
  userId: string,
  input: { category?: unknown; title?: unknown; description?: unknown; urgency?: unknown },
): Promise<Ticket> {
  const category = oneOf(input.category, CATEGORIES, "분류");
  const title = requiredText(input.title, 80, "제목");
  const description = requiredText(input.description, 4000, "내용");
  const urgency = oneOf(input.urgency, URGENCIES, "긴급도");
  return run(async () => {
    const { data, error } = await db
      .from("tickets")
      .insert({ requester_id: userId, category, title, description, urgency, status: "received" })
      .select("id,requester_id,category,title,description,urgency,status,created_at,updated_at,done_at")
      .single();
    if (error) throw error;
    return mapTicket(data!, "");
  });
}

function mapTicket(row: Record<string, unknown>, requesterName: string): Ticket {
  return {
    id: String(row.id),
    requesterId: String(row.requester_id),
    requesterName,
    category: String(row.category),
    title: String(row.title),
    description: String(row.description),
    urgency: String(row.urgency),
    status: String(row.status),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    doneAt: row.done_at == null ? null : String(row.done_at),
  };
}

export async function listMyTickets(db: AxClient, userId: string): Promise<Ticket[]> {
  const { data, error } = await db.from("tickets").select("*").eq("requester_id", userId).order("created_at", { ascending: false });
  if (error) throw error;
  return (data ?? []).map((row) => mapTicket(row, ""));
}

export async function listAllTickets(db: AxClient, status?: string, category?: string): Promise<Ticket[]> {
  let query = db.from("tickets").select("*, profiles!tickets_requester_id_fkey(name)");
  if (status) query = query.eq("status", status);
  if (category) query = query.eq("category", category);
  const { data, error } = await query.order("created_at", { ascending: false });
  if (error) throw error;
  return (data ?? []).map((row) => mapTicket(row, String((row.profiles as { name?: string } | null)?.name ?? "")));
}

export async function getTicket(db: AxClient, userId: string, role: string, ticketId: unknown): Promise<{ ticket: Ticket; comments: unknown[] }> {
  const id = requiredUuid(ticketId, "문의");
  const { data: ticket, error } = await db.from("tickets").select("*, profiles!tickets_requester_id_fkey(name)").eq("id", id).maybeSingle();
  if (error || !ticket) throw error ?? new AppError(404, "문의를 찾을 수 없습니다.", "not_found");
  if (role !== "admin" && String(ticket.requester_id) !== userId) throw new AppError(403, "권한이 없습니다.", "forbidden");
  const { data: comments } = await db
    .from("ticket_comments")
    .select("*, profiles!ticket_comments_author_id_fkey(name)")
    .eq("ticket_id", id)
    .order("created_at");
  return {
    ticket: mapTicket(ticket, String((ticket.profiles as { name?: string } | null)?.name ?? "")),
    comments: (comments ?? []).map((row) => ({
      authorName: String((row.profiles as { name?: string } | null)?.name ?? ""),
      body: String(row.body),
    })),
  };
}

export async function updateTicketStatus(db: AxClient, role: string, ticketId: unknown, status: unknown): Promise<Ticket> {
  if (role !== "admin") throw new AppError(403, "관리자만 상태를 바꿀 수 있습니다.", "forbidden");
  const id = requiredUuid(ticketId, "문의");
  const next = oneOf(status, STATUSES, "상태");
  return run(async () => {
    const { data, error } = await db.from("tickets").update({ status: next }).eq("id", id).select().single();
    if (error) throw error;
    return mapTicket(data!, "");
  });
}

export async function addComment(db: AxClient, userId: string, role: string, ticketId: unknown, bodyInput: unknown) {
  const id = requiredUuid(ticketId, "문의");
  const body = requiredText(bodyInput, 1000, "댓글");
  const ticket = await getTicket(db, userId, role, id);
  const { error } = await db.from("ticket_comments").insert({ ticket_id: id, author_id: userId, body });
  if (error) throw error;
  return ticket;
}