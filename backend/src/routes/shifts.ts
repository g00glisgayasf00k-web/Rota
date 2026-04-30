import { Router } from "express";
import { z } from "zod";
import type { PoolClient } from "pg";
import { pool, query } from "../lib/db";
import {
  listRotaLineRoleGaps,
  listRotaLineRoleOverstaff,
  rosterPositionLabel,
  shouldWarnRotaOverstaff,
  type RosterUserRow,
  type ShiftRowForGap,
} from "../lib/staffingGaps";
import { requireAuth } from "../middleware/auth";

const router = Router();

/** Admins/managers: any user. Employees: only roster supervisors may edit, and only for people on their team. */
async function canEditShiftForTargetUser(editorId: string | undefined, targetUserId: string): Promise<boolean> {
  if (!editorId) return false;
  const editor = await query<{ role_name: string; team_position: string | null }>(
    `SELECT r.name AS role_name, u.team_position
     FROM users u
     JOIN roles r ON r.id = u.role_id
     WHERE u.id = $1`,
    [editorId],
  );
  const row = editor.rows[0];
  if (!row) return false;
  if (row.role_name === "admin" || row.role_name === "manager") return true;
  if (row.role_name !== "employee" || row.team_position !== "supervisor") return false;
  const ok = await query<{ x: string }>(
    `SELECT 1 AS x
     FROM users u_target
     JOIN users u_editor ON u_editor.id = $1
       AND u_editor.team_number IS NOT NULL
       AND u_target.team_number = u_editor.team_number
     WHERE u_target.id = $2`,
    [editorId, targetUserId],
  );
  return !!ok.rowCount;
}

const shiftWriteSchema = z.object({
  userId: z.string().uuid(),
  shiftDate: z.string(),
  startTime: z.string(),
  endTime: z.string(),
  notes: z.string().max(500).optional().default(""),
  /** When true, skip the 409 ROTA_OVERSTAFF check (user has confirmed in the UI). */
  confirmOverStaff: z.boolean().optional(),
});

const ROTA_OVERSTAFF_MSG =
  "There are already two people in team-member seats (Member 1 or Member 2) on this day or night, across all teams. Add this shift anyway?";

async function loadRosterContextForGaps(shiftDateYmd: string): Promise<{
  rosterUsers: RosterUserRow[];
  gapShifts: ShiftRowForGap[];
}> {
  /**
   * All users with a roster *seat* (any team). Do **not** require team_number 1–5: otherwise over-staff
   * checks and team-member headcounts see an empty list and the assignee is never found (`shouldWarn` always false).
   */
  const [rosterUsers, gapShifts] = await Promise.all([
    query<RosterUserRow>(
      `SELECT u.id::text AS id, u.team_number::int AS team_number, u.team_position
       FROM users u
       WHERE u.team_position IN ('supervisor', 'operator', 'member_1', 'member_2')`,
      [],
    ),
    query<ShiftRowForGap>(
      `SELECT s.user_id::text AS user_id, to_char(s.shift_date, 'YYYY-MM-DD') AS shift_date,
              to_char(s.start_time, 'HH24:MI') AS start_time, to_char(s.end_time, 'HH24:MI') AS end_time, s.notes
       FROM shifts s
       WHERE s.shift_date >= $1::date
         AND s.shift_date <= $2::date + interval '1 day'`,
      [shiftDateYmd, shiftDateYmd],
    ),
  ]);
  return { rosterUsers: rosterUsers.rows, gapShifts: gapShifts.rows };
}

async function rotaOverstaffResponseIfNeeded(
  userId: string,
  shiftDate: string,
  startTime: string,
  endTime: string,
  notes: string,
  confirmOverStaff: boolean | undefined,
  stripPairs: { userId: string; dateYmd: string }[],
): Promise<{ code: "ROTA_OVERSTAFF"; message: string } | null> {
  if (confirmOverStaff) return null;
  if (isOvernightShift(startTime, endTime)) return null;
  const ymd = normalizeDateInput(shiftDate);
  let { rosterUsers, gapShifts } = await loadRosterContextForGaps(ymd);
  if (!rosterUsers.some((u) => u.id === userId)) {
    const one = await query<RosterUserRow>(
      `SELECT u.id::text AS id, u.team_number::int AS team_number, u.team_position
       FROM users u WHERE u.id = $1::uuid`,
      [userId],
    );
    if (one.rows[0]) rosterUsers = [...rosterUsers, one.rows[0]];
  }
  const shiftParticipantIds = [...new Set([userId, ...gapShifts.map((s) => s.user_id)])];
  const posRows = await query<{ id: string; team_position: string | null }>(
    `SELECT u.id::text AS id, u.team_position
     FROM users u
     WHERE u.id = ANY($1::uuid[])`,
    [shiftParticipantIds],
  );
  const positionByUserId = new Map<string, string | null>(
    posRows.rows.map((r) => [r.id, r.team_position ?? null]),
  );
  const n = resolvedShiftNotes(notes, startTime, endTime);
  const st = String(startTime).trim().slice(0, 5);
  const et = String(endTime).trim().slice(0, 5);
  if (
    !shouldWarnRotaOverstaff(
      rosterUsers,
      gapShifts,
      userId,
      ymd,
      { start_time: st, end_time: et, notes: n },
      stripPairs,
      positionByUserId,
    )
  ) {
    return null;
  }
  return { code: "ROTA_OVERSTAFF", message: ROTA_OVERSTAFF_MSG };
}

function addOneDay(isoDate: string): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/** Minutes since midnight — avoids string compare bugs (e.g. "08:00" < "20:00"). */
function timeToMinutes(t: string): number {
  const s = String(t).trim().slice(0, 5);
  const [h, m] = s.split(":").map((x) => Number(x));
  if (Number.isNaN(h) || Number.isNaN(m)) return 0;
  return h * 60 + m;
}

/**
 * True when the work continues past midnight: end clock time is strictly before the start
 * (e.g. 20:00–08:00). Equal times and same-day ranges are not overnight.
 */
function isOvernightShift(startTime: string, endTime: string): boolean {
  return timeToMinutes(endTime) < timeToMinutes(startTime);
}

/** “Ends at midnight” on the end date (22:00–00:00) — one row [start, 24:00), no next-day tail. */
function endsAtMidnight(startTime: string, endTime: string): boolean {
  return isOvernightShift(startTime, endTime) && timeToMinutes(endTime) === 0;
}

function resolvedShiftNotes(notes: string, startTime: string, endTime: string): string {
  const t = (notes || "").trim();
  return t || `${String(startTime).trim().slice(0, 5)} – ${String(endTime).trim().slice(0, 5)}`;
}

/**
 * Full replace of a calendar day with a same-day (non-overnight) block — e.g. day shift or rest.
 * Removes a split-night “tail” on the next day and the “head” on the previous day when the morning
 * 00:00–08:00 on this day belongs to last night.
 */
async function clearNuclearDayReplace(client: PoolClient, userId: string, shiftDate: string) {
  const nextCalDay = addOneDay(shiftDate);
  await client.query(
    `DELETE FROM shifts s
     WHERE s.user_id = $1
       AND s.shift_date = $2::date - interval '1 day'
       AND s.start_time = '20:00'::time
       AND s.end_time = '24:00'::time
       AND EXISTS (
         SELECT 1
         FROM shifts t
         WHERE t.user_id = s.user_id
           AND t.shift_date = $2::date
           AND t.start_time = '00:00'::time
           AND t.end_time = '08:00'::time
       )`,
    [userId, shiftDate],
  );
  await client.query(`DELETE FROM shifts WHERE user_id = $1 AND shift_date = $2::date`, [userId, shiftDate]);
  await client.query(
    `DELETE FROM shifts
     WHERE user_id = $1
       AND shift_date = $2::date
       AND start_time = '00:00'::time
       AND end_time = '08:00'::time`,
    [userId, nextCalDay],
  );
}

/**
 * Placing a night that **starts** on `shiftDate` (20:00–… → next calendar morning). Kept separate from
 * `clearNuclearDayReplace` so an adjacent day’s 00:00–08:00 (tail of the *previous* night) is not wiped.
 * Clears: old “head” on this day (e.g. day shift), old tail of any prior night that started on this day.
 * Does not touch the previous calendar day’s 20:00–24:00.
 */
async function clearForOvernightOnStartDay(client: PoolClient, userId: string, shiftDate: string) {
  const nextCalDay = addOneDay(shiftDate);
  await client.query(
    `DELETE FROM shifts
     WHERE user_id = $1
       AND shift_date = $2::date
       AND start_time = '00:00'::time
       AND end_time = '08:00'::time`,
    [userId, nextCalDay],
  );
  await client.query(
    `DELETE FROM shifts
     WHERE user_id = $1
       AND shift_date = $2::date
       AND (start_time != '00:00'::time OR end_time != '08:00'::time)`,
    [userId, shiftDate],
  );
}

/** DB requires end_time > start_time per row; multi-row split for overnight. */
async function insertOvernightShiftRows(
  client: PoolClient,
  userId: string,
  shiftDate: string,
  startTime: string,
  endTime: string,
  notes: string,
  createdBy: string | undefined,
): Promise<string> {
  const n = resolvedShiftNotes(notes, startTime, endTime);
  const nextDate = addOneDay(shiftDate);

  if (endsAtMidnight(startTime, endTime)) {
    const created = await client.query<{ id: string }>(
      `INSERT INTO shifts (user_id, shift_date, start_time, end_time, notes, created_by)
       VALUES ($1, $2, $3, '24:00', $4, $5)
       RETURNING id`,
      [userId, shiftDate, startTime, n, createdBy],
    );
    return created.rows[0].id;
  }

  const first = await client.query<{ id: string }>(
    `INSERT INTO shifts (user_id, shift_date, start_time, end_time, notes, created_by)
     VALUES ($1, $2, $3, '24:00', $4, $5)
     RETURNING id`,
    [userId, shiftDate, startTime, n, createdBy],
  );
  await client.query(
    `INSERT INTO shifts (user_id, shift_date, start_time, end_time, notes, created_by)
     VALUES ($1, $2, '00:00', $3, $4, $5)`,
    [userId, nextDate, endTime, n, createdBy],
  );
  return first.rows[0].id;
}

function formatDateOnly(value: Date | string): string {
  if (value instanceof Date) {
    // Use UTC components so date-only values never shift by timezone.
    const y = value.getUTCFullYear();
    const m = String(value.getUTCMonth() + 1).padStart(2, "0");
    const d = String(value.getUTCDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  return String(value).slice(0, 10);
}

function normalizeDateInput(value: string): string {
  return String(value).slice(0, 10);
}

router.use(requireAuth);

/**
 * Roster staffing gaps: managers and team supervisors. Uses full Teams 1–5 roster (all named seats) so
 * on‑duty day/night line checks resolve the right people, not just the caller’s team.
 */
router.get("/coverage-gaps", async (req, res) => {
  const from = String(req.query.from ?? "").slice(0, 10);
  const to = String(req.query.to ?? "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) {
    return res
      .status(400)
      .json({ message: "Query parameters from and to (YYYY-MM-DD) are required, and from must be on or before to." });
  }
  const who = await query<{ role_name: string; team_number: string | null; team_position: string | null }>(
    `SELECT r.name AS role_name, u.team_number, u.team_position
     FROM users u
     JOIN roles r ON r.id = u.role_id
     WHERE u.id = $1`,
    [req.user?.id],
  );
  const wr = who.rows[0];
  if (!wr) return res.status(403).json({ message: "Forbidden" });
  const isManager = wr.role_name === "admin" || wr.role_name === "manager";
  const isSupervisor =
    wr.role_name === "employee" && wr.team_position === "supervisor" && wr.team_number != null;
  if (!isManager && !isSupervisor) {
    return res.status(403).json({ message: "Only managers and team supervisors can view staffing coverage." });
  }
  const [rosterUsers, gapShifts] = await Promise.all([
    query<RosterUserRow>(
      `SELECT u.id::text AS id, u.team_number::int AS team_number, u.team_position
       FROM users u
       WHERE u.team_number IS NOT NULL AND u.team_number BETWEEN 1 AND 5
         AND u.team_position IN ('supervisor', 'operator', 'member_1', 'member_2')`,
      [],
    ),
    query<ShiftRowForGap>(
      `SELECT s.user_id::text AS user_id, to_char(s.shift_date, 'YYYY-MM-DD') AS shift_date,
              to_char(s.start_time, 'HH24:MI') AS start_time, to_char(s.end_time, 'HH24:MI') AS end_time, s.notes
       FROM shifts s
       WHERE s.shift_date >= $1::date
         AND s.shift_date <= $2::date + interval '1 day'`,
      [from, to],
    ),
  ]);
  const gaps = listRotaLineRoleGaps(rosterUsers.rows, gapShifts.rows, from, to);
  const overstaff = listRotaLineRoleOverstaff(rosterUsers.rows, gapShifts.rows, from, to);
  return res.json({
    from,
    to,
    gap_count: gaps.length,
    overstaff_count: overstaff.length,
    gaps: gaps.map((g) => ({
      date: g.date,
      position_key: g.position_key,
      position_label: rosterPositionLabel(g.position_key),
      kind: g.kind,
      duty: g.duty,
    })),
    overstaff: overstaff.map((o) => ({
      date: o.date,
      position_key: o.position_key,
      position_label: rosterPositionLabel(o.position_key),
      duty: o.duty,
      assigned_count: o.assigned_count,
      excess_count: o.excess_count,
    })),
  });
});

router.get("/", async (req, res) => {
  const { from, to } = req.query;
  const shifts = await query<{
    id: string;
    user_id: string;
    full_name: string;
    shift_date: string;
    start_time: string;
    end_time: string;
    notes: string;
    overtime_report_sent_at: Date | null;
    overtime_approved_for_report: boolean;
    created_at: Date;
    approver_name: string | null;
  }>(
    `SELECT s.id, s.user_id, u.full_name,
            to_char(s.shift_date, 'YYYY-MM-DD') AS shift_date,
            to_char(s.start_time, 'HH24:MI') AS start_time,
            to_char(s.end_time, 'HH24:MI') AS end_time,
            s.notes,
            s.overtime_report_sent_at,
            COALESCE(s.overtime_approved_for_report, false) AS overtime_approved_for_report,
            s.created_at,
            COALESCE(NULLIF(TRIM(ap.full_name), ''), ap.email) AS approver_name
     FROM shifts s
     JOIN users u ON u.id = s.user_id
     LEFT JOIN users ap ON ap.id = s.created_by
     WHERE ($1::date IS NULL OR s.shift_date >= $1::date)
       AND ($2::date IS NULL OR s.shift_date <= $2::date)
     ORDER BY s.shift_date, s.start_time`,
    [from || null, to || null],
  );

  return res.json(
    shifts.rows.map((row) => ({
      ...row,
      shift_date: formatDateOnly(row.shift_date),
      start_time: String(row.start_time).slice(0, 5),
      end_time: String(row.end_time).slice(0, 5),
      overtime_report_sent_at: row.overtime_report_sent_at
        ? new Date(row.overtime_report_sent_at).toISOString()
        : null,
      overtime_approved_for_report: Boolean(row.overtime_approved_for_report),
      created_at: new Date(row.created_at).toISOString(),
    })),
  );
});

/** Mark an overtime-tagged shift as approved for payment and queue it for the weekly report email (manager or team supervisor). */
router.post("/:id/approve-overtime", async (req, res) => {
  const id = String(req.params.id);
  const row = await query<{
    user_id: string;
    notes: string;
    overtime_report_sent_at: Date | null;
    overtime_approved_for_report: boolean;
  }>(
    `SELECT user_id, notes, overtime_report_sent_at,
            COALESCE(overtime_approved_for_report, false) AS overtime_approved_for_report
     FROM shifts WHERE id = $1::uuid`,
    [id],
  );
  if (!row.rowCount) {
    return res.status(404).json({ message: "Shift not found" });
  }
  const r = row.rows[0];
  if (!r.notes || !/Overtime/i.test(r.notes)) {
    return res
      .status(400)
      .json({ message: "This shift is not an overtime row (add “Overtime” in the note when creating or editing it)." });
  }
  if (r.overtime_report_sent_at) {
    return res.status(400).json({ message: "This shift was already included in a report email" });
  }
  if (r.overtime_approved_for_report) {
    return res.json({ message: "Already approved for payment", overtime_approved_for_report: true });
  }
  if (!(await canEditShiftForTargetUser(req.user?.id, r.user_id))) {
    return res.status(403).json({ message: "Forbidden" });
  }
  await query(`UPDATE shifts SET overtime_approved_for_report = true WHERE id = $1::uuid`, [id]);
  return res.json({ message: "Overtime approved for payment", overtime_approved_for_report: true });
});

router.post("/", async (req, res) => {
  const parsed = shiftWriteSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: "Invalid payload", errors: parsed.error.flatten() });
  }

  const { userId, startTime, endTime, notes, confirmOverStaff } = parsed.data;
  const shiftDate = normalizeDateInput(parsed.data.shiftDate);

  if (timeToMinutes(startTime) === timeToMinutes(endTime)) {
    return res.status(400).json({ message: "Start and end time cannot be the same." });
  }

  if (!(await canEditShiftForTargetUser(req.user?.id, userId))) {
    return res.status(403).json({ message: "Forbidden" });
  }

  const overstaff = await rotaOverstaffResponseIfNeeded(
    userId,
    shiftDate,
    startTime,
    endTime,
    notes,
    confirmOverStaff,
    [{ userId, dateYmd: shiftDate }],
  );
  if (overstaff) {
    return res.status(409).json(overstaff);
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (isOvernightShift(startTime, endTime)) {
      await clearForOvernightOnStartDay(client, userId, shiftDate);
      const id = await insertOvernightShiftRows(client, userId, shiftDate, startTime, endTime, notes, req.user?.id);
      await client.query("COMMIT");
      return res.status(201).json({ id });
    }
    // Same-day shift: replace the whole calendar day (e.g. Rest Day → Day) and clear split-night tail on the next day.
    await clearNuclearDayReplace(client, userId, shiftDate);
    const created = await client.query<{ id: string }>(
      `INSERT INTO shifts (user_id, shift_date, start_time, end_time, notes, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id`,
      [userId, shiftDate, startTime, endTime, notes, req.user?.id],
    );
    await client.query("COMMIT");
    return res.status(201).json({ id: created.rows[0].id });
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
});

router.put("/:id", async (req, res) => {
  const parsed = shiftWriteSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: "Invalid payload", errors: parsed.error.flatten() });
  }

  const { userId, startTime, endTime, notes, confirmOverStaff } = parsed.data;
  const shiftDate = normalizeDateInput(parsed.data.shiftDate);

  if (timeToMinutes(startTime) === timeToMinutes(endTime)) {
    return res.status(400).json({ message: "Start and end time cannot be the same." });
  }

  const shiftId = String(req.params.id);
  const existing = await query<{ user_id: string; shift_date: string | Date }>(
    "SELECT user_id, shift_date FROM shifts WHERE id = $1::uuid",
    [shiftId],
  );
  if (!existing.rowCount) {
    return res.status(404).json({ message: "Shift not found" });
  }
  const oldUserId = existing.rows[0].user_id;
  const oldDate = formatDateOnly(existing.rows[0].shift_date);

  if (!(await canEditShiftForTargetUser(req.user?.id, userId))) {
    return res.status(403).json({ message: "Forbidden" });
  }
  if (!(await canEditShiftForTargetUser(req.user?.id, oldUserId))) {
    return res.status(403).json({ message: "Forbidden" });
  }

  const stripPairs: { userId: string; dateYmd: string }[] = [{ userId, dateYmd: shiftDate }];
  if (oldUserId !== userId || oldDate !== shiftDate) {
    stripPairs.push({ userId: oldUserId, dateYmd: oldDate });
  }
  const overstaff = await rotaOverstaffResponseIfNeeded(
    userId,
    shiftDate,
    startTime,
    endTime,
    notes,
    confirmOverStaff,
    stripPairs,
  );
  if (overstaff) {
    return res.status(409).json(overstaff);
  }

  const client = await pool.connect();
  const sameSlot = oldUserId === userId && oldDate === shiftDate;
  const newOvernight = isOvernightShift(startTime, endTime);
  try {
    await client.query("BEGIN");
    if (sameSlot) {
      if (newOvernight) {
        await clearForOvernightOnStartDay(client, userId, shiftDate);
      } else {
        await clearNuclearDayReplace(client, userId, shiftDate);
      }
    } else {
      await clearNuclearDayReplace(client, oldUserId, oldDate);
      if (newOvernight) {
        await clearForOvernightOnStartDay(client, userId, shiftDate);
      } else {
        await clearNuclearDayReplace(client, userId, shiftDate);
      }
    }
    if (newOvernight) {
      await insertOvernightShiftRows(client, userId, shiftDate, startTime, endTime, notes, req.user?.id);
    } else {
      await client.query(
        `INSERT INTO shifts (user_id, shift_date, start_time, end_time, notes, created_by)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [userId, shiftDate, startTime, endTime, notes, req.user?.id],
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }

  return res.json({ message: "Shift updated" });
});

router.delete("/:id", async (req, res) => {
  const existing = await query<{ user_id: string }>("SELECT user_id FROM shifts WHERE id = $1", [req.params.id]);
  if (!existing.rowCount) {
    return res.status(404).json({ message: "Shift not found" });
  }
  if (!(await canEditShiftForTargetUser(req.user?.id, existing.rows[0].user_id))) {
    return res.status(403).json({ message: "Forbidden" });
  }
  await query("DELETE FROM shifts WHERE id = $1", [req.params.id]);
  return res.json({ message: "Shift deleted" });
});

export default router;
