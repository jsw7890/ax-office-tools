const buckets = new Map<string, { count: number; resetAt: number }>();

export function checkIpRate(ip: string, limit = 10, windowMs = 60_000): boolean {
  const now = Date.now();
  const row = buckets.get(ip);
  if (!row || row.resetAt < now) {
    buckets.set(ip, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (row.count >= limit) return false;
  row.count += 1;
  return true;
}