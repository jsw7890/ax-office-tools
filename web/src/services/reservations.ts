import { AppError, mapDbError } from "../../../shared/lib/errors.ts";
import { requiredBoolean, requiredDate, requiredInstant, requiredInt, requiredText, requiredUuid } from "../../../shared/chat/validate.ts";
import { seoulParts } from "../../../shared/lib/time.ts";
import type { AxClient } from "../supabase.ts";

export type Room = { id: string; name: string; capacity: number; location: string; active: boolean };
export type Reservation = {
  id: string;
  roomId: string;
  userId: string;
  title: string;
  startAt: string;
  endAt: string;
  status: string;
  reserverName: string;
};

async function run<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    throw mapDbError(error);
  }
}

export async function listRooms(db: AxClient): Promise<Room[]> {
  const { data, error } = await db.from("rooms").select("id,name,capacity,location,active").order("name");
  if (error) throw error;
  return (data ?? []).map((row) => ({
    id: String(row.id),
    name: String(row.name),
    capacity: Number(row.capacity),
    location: String(row.location),
    active: row.active === true,
  }));
}

export async function saveRoom(
  db: AxClient,
  userId: string,
  role: string,
  input: { id?: unknown; name?: unknown; capacity?: unknown; location?: unknown; active?: unknown },
): Promise<Room> {
  if (role !== "admin") throw new AppError(403, "관리자만 회의실을 바꿀 수 있습니다.", "forbidden");
  const name = requiredText(input.name, 40, "회의실 이름");
  const location = requiredText(input.location, 40, "위치");
  const capacity = requiredInt(input.capacity, 1, 500, "수용 인원");
  const active = requiredBoolean(input.active);
  return run(async () => {
    if (input.id) {
      const id = requiredUuid(input.id, "회의실");
      const { data, error } = await db.from("rooms").update({ name, capacity, location, active }).eq("id", id).select().single();
      if (error) throw error;
      if (!data) throw new AppError(404, "회의실을 찾을 수 없습니다.", "not_found");
      return { id: String(data.id), name, capacity, location, active };
    }
    const { data, error } = await db.from("rooms").insert({ name, capacity, location, active }).select().single();
    if (error) throw error;
    return { id: String(data!.id), name, capacity, location, active };
  });
}

export async function listReservations(db: AxClient, userId: string, dateInput: unknown, mine: boolean): Promise<Reservation[]> {
  return run(async () => {
    if (mine) {
      const { data, error } = await db
        .from("reservations")
        .select("id,room_id,user_id,title,start_at,end_at,status, profiles!reservations_user_id_fkey(name)")
        .eq("user_id", userId)
        .order("start_at", { ascending: false });
      if (error) throw error;
      return mapReservations(data ?? []);
    }
    const date = requiredDate(dateInput);
    const { data, error } = await db
      .from("reservations")
      .select("id,room_id,user_id,title,start_at,end_at,status, profiles!reservations_user_id_fkey(name)")
      .eq("status", "active")
      .gte("start_at", `${date}T00:00:00+09:00`)
      .lt("start_at", `${date}T23:59:59+09:00`)
      .order("start_at");
    if (error) throw error;
    return mapReservations(data ?? []);
  });
}

function mapReservations(rows: Array<Record<string, unknown>>): Reservation[] {
  return rows.map((row) => ({
    id: String(row.id),
    roomId: String(row.room_id),
    userId: String(row.user_id),
    title: String(row.title),
    startAt: String(row.start_at),
    endAt: String(row.end_at),
    status: String(row.status),
    reserverName: String((row.profiles as { name?: string } | null)?.name ?? ""),
  }));
}

export async function createReservation(
  db: AxClient,
  userId: string,
  input: { roomId: unknown; title?: unknown; startAt: unknown; endAt: unknown },
): Promise<Reservation> {
  const roomId = requiredUuid(input.roomId, "회의실");
  const title = requiredText(input.title ?? "회의", 80, "제목");
  const startAt = requiredInstant(input.startAt);
  const endAt = requiredInstant(input.endAt);
  /* DB 규칙에 걸리기 전에 사유를 먼저 알려 준다 */
  const s = seoulParts(startAt);
  const e = seoulParts(endAt);
  if (new Date(endAt).getTime() <= new Date(startAt).getTime()) throw new AppError(400, "끝나는 시간이 시작보다 뒤여야 합니다.", "range");
  if (new Date(startAt).getTime() < Date.now()) throw new AppError(400, "지난 시간은 예약할 수 없습니다. 지금 이후 시간으로 골라 주세요.", "past");
  if (s.date !== e.date) throw new AppError(400, "예약은 같은 날 안에서만 할 수 있습니다.", "same_day");
  if (s.minutes < 9 * 60 || e.minutes > 18 * 60) throw new AppError(400, "운영 시간(09:00–18:00) 밖에는 예약할 수 없습니다.", "hours");
  if (s.minutes % 30 !== 0 || e.minutes % 30 !== 0) throw new AppError(400, "30분 단위로만 예약할 수 있습니다.", "slot");
  return run(async () => {
    const { data, error } = await db
      .from("reservations")
      .insert({ room_id: roomId, user_id: userId, title, start_at: startAt, end_at: endAt, status: "active" })
      .select()
      .single();
    if (error) throw error;
    return {
      id: String(data!.id),
      roomId,
      userId,
      title,
      startAt,
      endAt,
      status: "active",
      reserverName: "",
    };
  });
}

export async function cancelReservation(db: AxClient, userId: string, role: string, reservationId: unknown): Promise<void> {
  const id = requiredUuid(reservationId, "예약");
  return run(async () => {
    let query = db.from("reservations").update({ status: "cancelled" }).eq("id", id).eq("status", "active");
    if (role !== "admin") query = query.eq("user_id", userId);
    const { data, error } = await query.select("id");
    if (error) throw error;
    if (!data?.length) throw new AppError(403, "예약을 취소할 수 없습니다.", "forbidden");
  });
}
export async function listAllReservations(db: AxClient, role: string): Promise<Reservation[]> {
  if (role !== "admin") throw new AppError(403, "관리자만 볼 수 있습니다.", "forbidden");
  return run(async () => {
    const { data, error } = await db
      .from("reservations")
      .select("id,room_id,user_id,title,start_at,end_at,status, profiles!reservations_user_id_fkey(name)")
      .order("start_at", { ascending: false })
      .limit(200);
    if (error) throw error;
    return mapReservations(data ?? []);
  });
}
