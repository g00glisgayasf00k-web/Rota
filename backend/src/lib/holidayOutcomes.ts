import type { PoolClient } from "pg";
import { query } from "./db";

const APPROVED_HOLIDAY_NOTES = "Approved holiday";

function eachCalendarDayYmd(startYmd: string, endYmd: string): string[] {
  const out: string[] = [];
  const s = new Date(`${startYmd.slice(0, 10)}T12:00:00Z`);
  const e = new Date(`${endYmd.slice(0, 10)}T12:00:00Z`);
  for (let t = s.getTime(); t <= e.getTime(); t += 86_400_000) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

/** Heuristic: rota "rest" day (no allowance charge). */
export function isRestLikeShiftNotes(notes: string): boolean {
  const t = (notes || "").trim().toLowerCase();
  if (t === "rd" || t === "rest day" || t.includes("rest day")) return true;
  return false;
}

export function isApprovedHolidayRotaRow(notes: string): boolean {
  return (notes || "").trim() === APPROVED_HOLIDAY_NOTES;
}

/**
 * For each calendar day in [startYmd, endYmd], count 1 if the person had at least one
 * "working" rota row (day/night/training/anything) that is not a rest day and not an
 * old approved-holiday row. No shift or only rest = 0 for that day.
 * Used when approving a holiday: deduct that many days from annual allowance.
 */
export async function countAllowanceDaysFromRota(
  client: Pick<PoolClient, "query">,
  userId: string,
  startYmd: string,
  endYmd: string,
): Promise<number> {
  const sd = startYmd.slice(0, 10);
  const ed = endYmd.slice(0, 10);
  let n = 0;
  for (const d of eachCalendarDayYmd(sd, ed)) {
    const { rows: shifts } = await client.query<{ notes: string }>(
      `SELECT notes FROM shifts
       WHERE user_id = $1 AND shift_date = $2::date
       ORDER BY start_time`,
      [userId, d],
    );
    if (!shifts.length) continue;
    const relevant = shifts.filter((s) => !isApprovedHolidayRotaRow(s.notes));
    if (relevant.length === 0) continue;
    if (relevant.every((s) => isRestLikeShiftNotes(s.notes))) continue;
    n += 1;
  }
  return n;
}

export type UnreadHolidayOutcome = {
  id: string;
  status: "approved" | "rejected";
  start_date: string;
  end_date: string;
  requested_days: number;
  allowance_days_deducted: number | null;
};

export async function getUnreadHolidayOutcomes(
  userId: string,
  limit: number = 8,
): Promise<UnreadHolidayOutcome[]> {
  const rows = await query<UnreadHolidayOutcome & { st: string }>(
    `SELECT id,
            status::text AS st,
            start_date::text, end_date::text, requested_days, allowance_days_deducted
     FROM holiday_requests
     WHERE user_id = $1
       AND status IN ('approved', 'rejected')
       AND outcome_employee_read_at IS NULL
     ORDER BY COALESCE(outcome_set_at, approved_at, created_at) DESC NULLS LAST
     LIMIT $2`,
    [userId, limit],
  );
  return rows.rows
    .filter((r) => r.st === "approved" || r.st === "rejected")
    .map((r) => ({
      id: r.id,
      status: r.st as "approved" | "rejected",
      start_date: r.start_date,
      end_date: r.end_date,
      requested_days: r.requested_days,
      allowance_days_deducted: r.allowance_days_deducted,
    }));
}

export async function countUnreadHolidayOutcomes(userId: string): Promise<number> {
  const r = await query<{ c: string }>(
    `SELECT COUNT(*)::text AS c
     FROM holiday_requests
     WHERE user_id = $1
       AND status IN ('approved', 'rejected')
       AND outcome_employee_read_at IS NULL`,
    [userId],
  );
  return Number(r.rows[0]?.c ?? "0");
}
