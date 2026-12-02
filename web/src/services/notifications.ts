import type { AxClient } from "../supabase.ts";

export async function setRoomReminder(db: AxClient, userId: string, enabled: boolean): Promise<void> {
  const { error } = await db
    .from("user_prefs")
    .upsert({ user_id: userId, room_reminder_10m: enabled, updated_at: new Date().toISOString() });
  if (error) throw error;
}

export async function listNotifications(db: AxClient, userId: string) {
  const { data, error } = await db.from("notifications").select("*").eq("user_id", userId).order("created_at", { ascending: false });
  if (error) throw error;
  return data ?? [];
}