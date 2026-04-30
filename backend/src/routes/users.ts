import { Router } from "express";
import { z } from "zod";
import bcrypt from "bcryptjs";
import type { PoolClient } from "pg";
import { pool, query } from "../lib/db";
import {
  countAllowanceDaysFromRota,
  countUnreadHolidayOutcomes,
  getUnreadHolidayOutcomes,
  isRestLikeShiftNotes,
} from "../lib/holidayOutcomes";
import { requireAuth, requireRole } from "../middleware/auth";
import {
  listRotaLineRoleGaps,
  rosterPositionLabel,
  type RostaPositionKey,
  type RosterUserRow as StaffingRosterUser,
  type ShiftRowForGap,
} from "../lib/staffingGaps";

const router = Router();

router.use(requireAuth);

const profilePatchSchema = z.object({
  fullName: z.string().trim().min(2).max(120).optional(),
  phone: z.string().trim().max(40).optional(),
  address: z.string().trim().max(500).optional(),
  town: z.string().trim().max(200).optional(),
  postcode: z.string().trim().max(20).optional(),
  /** Only admin, manager, or team supervisor may set this (see handler). */
  annualHolidayAllowance: z.number().int().min(0).max(365).optional(),
});

const emailChangeRequestSchema = z.object({
  newEmail: z.string().trim().email(),
  note: z.string().trim().max(500).optional().default(""),
});

const emailChangeStatusSchema = z.object({
  status: z.enum(["approved", "rejected"]),
});

const holidayRequestSchema = z.object({
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  reason: z.string().trim().max(300).optional().default(""),
});

const holidayStatusSchema = z.object({
  status: z.enum(["pending", "approved", "rejected"]),
});

const patternDaySchema = z.enum(["rest_day", "day", "night", "cover", "training"]);
const customPatternPopulateSchema = z.object({
  teamNumber: z.number().int().min(1).max(5),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  cycleCount: z.number().int().min(1).max(30).default(11),
  patternWeeks: z.array(z.array(patternDaySchema).length(7)).length(5),
  /** When set, only this user is populated; must belong to teamNumber. */
  userId: z.string().uuid().optional(),
});

const populateUserRotaSchema = z.object({
  userId: z.string().uuid(),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  cycleCount: z.number().int().min(1).max(30).default(11),
  teamNumber: z.number().int().min(1).max(5).optional(),
});
const deletePatternSchema = z.object({
  teamNumber: z.number().int().min(1).max(5),
  startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  cycleCount: z.number().int().min(1).max(30).default(11),
  userId: z.string().uuid().optional(),
});
const saveTeamPatternSchema = z.object({
  patternWeeks: z.array(z.array(patternDaySchema).length(7)).length(5),
});

type PatternShiftLabel = z.infer<typeof patternDaySchema>;
type PatternWeeks = PatternShiftLabel[][];

let ensuredTeamPatternTable = false;
async function ensureTeamRotaPatternsTable() {
  if (ensuredTeamPatternTable) return;
  await query(
    `CREATE TABLE IF NOT EXISTS team_rota_patterns (
       team_number SMALLINT PRIMARY KEY,
       pattern_weeks JSONB NOT NULL,
       updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
       updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       CONSTRAINT team_rota_patterns_team_range CHECK (team_number BETWEEN 1 AND 5)
     )`,
    [],
  );
  ensuredTeamPatternTable = true;
}

function toISO(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function addDaysIso(isoDate: string, days: number): string {
  const d = new Date(`${isoDate}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return toISO(d);
}

function defaultPatternWeeks(): PatternWeeks {
  return [
    ["rest_day", "rest_day", "rest_day", "night", "night", "night", "night"],
    ["rest_day", "rest_day", "rest_day", "day", "day", "day", "day"],
    ["cover", "cover", "cover", "cover", "cover", "cover", "cover"],
    ["day", "day", "day", "rest_day", "rest_day", "rest_day", "rest_day"],
    ["night", "night", "night", "rest_day", "rest_day", "rest_day", "rest_day"],
  ];
}

const PATTERN_SHIFT_NOTES_SQL = `(notes IN ('Rest Day', 'Day', 'Cover', 'Training', 'Nights') OR notes ILIKE '%Nights%')`;

async function insertPatternLabelShift(
  client: PoolClient,
  userId: string,
  shiftDate: string,
  label: PatternShiftLabel,
  createdBy: string | null,
) {
  if (label === "rest_day" || label === "day" || label === "cover" || label === "training") {
    const startTime = "08:00";
    const endTime = "20:00";
    const notes =
      label === "rest_day"
        ? "Rest Day"
        : label === "day"
          ? "Day"
          : label === "cover"
            ? "Cover"
            : "Training";
    await client.query(
      `INSERT INTO shifts (user_id, shift_date, start_time, end_time, notes, created_by)
       SELECT $1, $2, $3, $4, $5, $6
       WHERE NOT EXISTS (
         SELECT 1
         FROM shifts
         WHERE user_id = $1
           AND shift_date = $2::date
           AND start_time = $3::time
           AND end_time = $4::time
       )`,
      [userId, shiftDate, startTime, endTime, notes, createdBy],
    );
    return 1;
  }

  // Night shift is stored as two rows to satisfy DB row-level time constraint.
  const nextCalDay = addDaysIso(shiftDate, 1);
  await client.query(
    `INSERT INTO shifts (user_id, shift_date, start_time, end_time, notes, created_by)
     SELECT $1, $2, '20:00', '24:00', 'Nights', $3
     WHERE NOT EXISTS (
       SELECT 1
       FROM shifts
       WHERE user_id = $1
         AND shift_date = $2::date
         AND start_time = '20:00'::time
         AND end_time = '24:00'::time
     )`,
    [userId, shiftDate, createdBy],
  );
  await client.query(
    `INSERT INTO shifts (user_id, shift_date, start_time, end_time, notes, created_by)
     SELECT $1, $2, '00:00', '08:00', 'Nights', $3
     WHERE NOT EXISTS (
       SELECT 1
       FROM shifts
       WHERE user_id = $1
         AND shift_date = $2::date
         AND start_time = '00:00'::time
         AND end_time = '08:00'::time
         AND notes ILIKE '%Nights%'
     )`,
    [userId, nextCalDay, createdBy],
  );
  return 2;
}

const createRosterUserSchema = z.object({
  fullName: z.string().trim().min(2).max(120),
  email: z.string().trim().email(),
  password: z.string().min(8),
  phone: z.string().trim().max(40).optional().default(""),
  teamNumber: z.number().int().min(1).max(5),
  rosterRole: z.enum(["supervisor", "operator", "team_member"]),
  preferredMemberSlot: z.enum(["member_1", "member_2"]).nullable().optional(),
});

async function getHolidaySummaryForUser(userId: string) {
  const result = await query<{ annual_holiday_allowance: number; approved_days: string | null }>(
    `SELECT u.annual_holiday_allowance,
            COALESCE(SUM(CASE
              WHEN hr.status = 'approved' THEN COALESCE(hr.allowance_days_deducted, hr.requested_days)
              ELSE 0
            END), 0)::text AS approved_days
     FROM users u
     LEFT JOIN holiday_requests hr ON hr.user_id = u.id
     WHERE u.id = $1
     GROUP BY u.id`,
    [userId],
  );
  const row = result.rows[0];
  const allowance = row?.annual_holiday_allowance ?? 0;
  const taken = Number(row?.approved_days ?? "0");
  return {
    annual_holiday_allowance: allowance,
    holidays_taken: taken,
    holidays_remaining: Math.max(0, allowance - taken),
  };
}

router.get("/me/profile", async (req, res) => {
  const me = await query<{
    id: string;
    full_name: string;
    email: string;
    phone: string | null;
    address: string | null;
    town: string | null;
    postcode: string | null;
    annual_holiday_allowance: number;
  }>(
    `SELECT id, full_name, email, NULLIF(TRIM(phone), '') AS phone,
            NULLIF(TRIM(address), '') AS address, NULLIF(TRIM(town), '') AS town,
            NULLIF(TRIM(postcode), '') AS postcode, annual_holiday_allowance
     FROM users
     WHERE id = $1`,
    [req.user?.id],
  );
  if (!me.rowCount) return res.status(404).json({ message: "User not found" });
  const holiday = await getHolidaySummaryForUser(req.user!.id);
  const [unreadHolidayOutcomeCount, unreadHolidayOutcomes, reviewerTasks] = await Promise.all([
    countUnreadHolidayOutcomes(req.user!.id),
    getUnreadHolidayOutcomes(req.user!.id, 8),
    getReviewerTaskCounts(req.user!.id),
  ]);
  return res.json({
    ...me.rows[0],
    ...holiday,
    unread_holiday_outcome_count: unreadHolidayOutcomeCount,
    unread_holiday_outcomes: unreadHolidayOutcomes,
    ...reviewerTasks,
  });
});

router.patch("/me/profile", async (req, res) => {
  const parsed = profilePatchSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: "Invalid profile payload", errors: parsed.error.flatten() });
  }
  const who = await query<{ role_name: string; team_position: string | null }>(
    `SELECT r.name AS role_name, u.team_position
     FROM users u
     JOIN roles r ON r.id = u.role_id
     WHERE u.id = $1`,
    [req.user?.id],
  );
  const ed = who.rows[0];
  const canEditHolidayAllowance =
    ed?.role_name === "admin" ||
    ed?.role_name === "manager" ||
    (ed?.role_name === "employee" && ed?.team_position === "supervisor");

  if (parsed.data.annualHolidayAllowance !== undefined && !canEditHolidayAllowance) {
    return res
      .status(403)
      .json({ message: "Only a manager, admin, or team supervisor can change annual holiday allowance" });
  }

  const fullName = parsed.data.fullName;
  const phone = parsed.data.phone;
  const address = parsed.data.address;
  const town = parsed.data.town;
  const postcode = parsed.data.postcode;
  const allowance = parsed.data.annualHolidayAllowance;

  const updated = await query<{
    id: string;
    full_name: string;
    email: string;
    phone: string | null;
    address: string | null;
    town: string | null;
    postcode: string | null;
    annual_holiday_allowance: number;
  }>(
    `UPDATE users
     SET full_name = COALESCE($1, full_name),
         phone = COALESCE($2, phone),
         address = COALESCE($3, address),
         town = COALESCE($4, town),
         postcode = COALESCE($5, postcode),
         annual_holiday_allowance = COALESCE($6::int, annual_holiday_allowance)
     WHERE id = $7
     RETURNING id, full_name, email, NULLIF(TRIM(phone), '') AS phone, NULLIF(TRIM(address), '') AS address,
               NULLIF(TRIM(town), '') AS town, NULLIF(TRIM(postcode), '') AS postcode, annual_holiday_allowance`,
    [
      fullName ?? null,
      phone !== undefined ? phone : null,
      address !== undefined ? address : null,
      town !== undefined ? town : null,
      postcode !== undefined ? postcode : null,
      allowance !== undefined ? allowance : null,
      req.user?.id,
    ],
  );
  if (!updated.rowCount) return res.status(404).json({ message: "User not found" });
  const holiday = await getHolidaySummaryForUser(req.user!.id);
  const [unreadHolidayOutcomeCount, unreadHolidayOutcomes, reviewerTasks] = await Promise.all([
    countUnreadHolidayOutcomes(req.user!.id),
    getUnreadHolidayOutcomes(req.user!.id, 8),
    getReviewerTaskCounts(req.user!.id),
  ]);
  return res.json({
    ...updated.rows[0],
    ...holiday,
    unread_holiday_outcome_count: unreadHolidayOutcomeCount,
    unread_holiday_outcomes: unreadHolidayOutcomes,
    ...reviewerTasks,
  });
});

const holidayOutcomeAckSchema = z.object({
  requestIds: z.array(z.string().uuid()).optional(),
});

/** Marks approved/rejected holiday outcomes as read (dismisses login/notification banner). */
router.post("/me/holiday-outcomes/ack", async (req, res) => {
  const parsed = holidayOutcomeAckSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: "Invalid payload", errors: parsed.error.flatten() });
  }
  const userId = req.user!.id;
  const { requestIds } = parsed.data;
  if (requestIds?.length) {
    const r = await query(
      `UPDATE holiday_requests
       SET outcome_employee_read_at = NOW()
       WHERE user_id = $1 AND id = ANY($2::uuid[])`,
      [userId, requestIds],
    );
    return res.json({ message: "Acknowledged", count: r.rowCount ?? 0 });
  }
  const r = await query(
    `UPDATE holiday_requests
     SET outcome_employee_read_at = NOW()
     WHERE user_id = $1
       AND status IN ('approved', 'rejected')
       AND outcome_employee_read_at IS NULL`,
    [userId],
  );
  return res.json({ message: "Acknowledged", count: r.rowCount ?? 0 });
});

router.get("/me/email-change-request", async (req, res) => {
  const row = await query<{
    id: string;
    new_email: string;
    note: string;
    status: string;
    created_at: string;
  }>(
    `SELECT id, new_email, note, status, created_at
     FROM email_change_requests
     WHERE user_id = $1 AND status = 'pending'
     ORDER BY created_at DESC
     LIMIT 1`,
    [req.user?.id],
  );
  return res.json({ request: row.rowCount ? row.rows[0] : null });
});

router.post("/me/email-change-request", async (req, res) => {
  const parsed = emailChangeRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: "Invalid request", errors: parsed.error.flatten() });
  }
  const newEmail = parsed.data.newEmail.toLowerCase();
  const note = parsed.data.note;

  const me = await query<{ email: string }>("SELECT LOWER(email) AS email FROM users WHERE id = $1", [req.user?.id]);
  const current = me.rows[0]?.email;
  if (current && newEmail === current) {
    return res.status(400).json({ message: "That is already your email address" });
  }

  const emailTaken = await query<{ id: string }>("SELECT id FROM users WHERE LOWER(email) = $1", [newEmail]);
  if (emailTaken.rowCount) {
    return res.status(409).json({ message: "That email address is already in use" });
  }

  const otherPending = await query<{ id: string }>(
    `SELECT id FROM email_change_requests WHERE LOWER(new_email) = $1 AND status = 'pending' AND user_id != $2`,
    [newEmail, req.user?.id],
  );
  if (otherPending.rowCount) {
    return res.status(409).json({ message: "A pending change to that address is already in the system" });
  }

  try {
    await query(
      `INSERT INTO email_change_requests (user_id, new_email, note, status)
       VALUES ($1, $2, $3, 'pending')`,
      [req.user?.id, newEmail, note],
    );
  } catch (err: unknown) {
    const code = err && typeof err === "object" && "code" in err ? String((err as { code: string }).code) : "";
    if (code === "23505") {
      return res.status(409).json({ message: "You already have a pending email change request" });
    }
    throw err;
  }

  return res.status(201).json({ message: "Email change request submitted" });
});

router.get("/email-change-requests", requireRole(["admin", "manager"]), async (_req, res) => {
  const rows = await query<{
    id: string;
    user_id: string;
    full_name: string;
    current_email: string;
    new_email: string;
    note: string;
    status: string;
    created_at: string;
  }>(
    `SELECT e.id, e.user_id, u.full_name, u.email AS current_email, e.new_email, e.note, e.status, e.created_at
     FROM email_change_requests e
     JOIN users u ON u.id = e.user_id
     WHERE e.status = 'pending'
     ORDER BY e.created_at ASC`,
  );
  return res.json(rows.rows);
});

router.patch("/email-change-requests/:id", requireRole(["admin", "manager"]), async (req, res) => {
  const parsed = emailChangeStatusSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: "Invalid status", errors: parsed.error.flatten() });
  }
  const { status } = parsed.data;
  const id = req.params.id;

  if (status === "rejected") {
    const u = await query(`UPDATE email_change_requests SET status = 'rejected' WHERE id = $1 AND status = 'pending' RETURNING id`, [id]);
    if (!u.rowCount) {
      return res.status(404).json({ message: "No pending request with that id" });
    }
    return res.json({ message: "Request rejected" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const r = await client.query<{
      user_id: string;
      new_email: string;
    }>("SELECT user_id, new_email FROM email_change_requests WHERE id = $1 AND status = 'pending' FOR UPDATE", [id]);
    if (!r.rowCount) {
      await client.query("ROLLBACK");
      return res.status(404).json({ message: "No pending request with that id" });
    }
    const { user_id: userId, new_email: newEmail } = r.rows[0]!;
    const taken = await client.query("SELECT id FROM users WHERE LOWER(email) = LOWER($1) AND id != $2", [newEmail, userId]);
    if (taken.rowCount) {
      await client.query("ROLLBACK");
      return res.status(409).json({ message: "That email address is now in use; cannot approve" });
    }
    await client.query("UPDATE users SET email = $1 WHERE id = $2", [newEmail, userId]);
    await client.query("UPDATE email_change_requests SET status = 'approved' WHERE id = $1", [id]);
    await client.query("COMMIT");
    return res.json({ message: "Email updated" });
  } catch (e) {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* ignore */
    }
    throw e;
  } finally {
    client.release();
  }
});

router.get("/me/holiday-requests", async (req, res) => {
  const rows = await query<{
    id: string;
    start_date: string;
    end_date: string;
    requested_days: number;
    allowance_days_deducted: number | null;
    reason: string;
    status: string;
    created_at: string;
    approved_at: string | null;
    approved_by: string | null;
    approved_by_name: string | null;
  }>(
    `SELECT hr.id, hr.start_date::text, hr.end_date::text, hr.requested_days, hr.reason, hr.status,
            hr.allowance_days_deducted, hr.created_at, hr.approved_at, hr.approved_by,
            COALESCE(NULLIF(TRIM(ap.full_name), ''), ap.email) AS approved_by_name
     FROM holiday_requests hr
     LEFT JOIN users ap ON ap.id = hr.approved_by
     WHERE hr.user_id = $1
     ORDER BY hr.created_at DESC`,
    [req.user?.id],
  );
  return res.json(rows.rows);
});

router.post("/me/holiday-requests", async (req, res) => {
  const parsed = holidayRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: "Invalid holiday request payload", errors: parsed.error.flatten() });
  }
  const { startDate, endDate, reason } = parsed.data;
  const start = new Date(`${startDate}T00:00:00Z`);
  const end = new Date(`${endDate}T00:00:00Z`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || end < start) {
    return res.status(400).json({ message: "Invalid holiday date range" });
  }
  const requestedDays = Math.floor((end.getTime() - start.getTime()) / 86_400_000) + 1;
  await query(
    `INSERT INTO holiday_requests (user_id, start_date, end_date, requested_days, reason, status)
     VALUES ($1, $2, $3, $4, $5, 'pending')`,
    [req.user?.id, startDate, endDate, requestedDays, reason],
  );
  return res.status(201).json({ message: "Holiday request submitted" });
});

async function getHolidayEditorContext(userId: string) {
  return query<{ role_name: string; team_number: string | null; team_position: string | null }>(
    `SELECT r.name AS role_name, u.team_number, u.team_position
     FROM users u
     JOIN roles r ON r.id = u.role_id
     WHERE u.id = $1`,
    [userId],
  );
}

type RosterCoverageGapSample = {
  date: string;
  position_key: RostaPositionKey;
  position_label: string;
  kind: "vacant" | "missing_shift" | "not_on_required_shift";
  duty: "day" | "night";
};

/** Pending team holidays, unsent overtime, and incomplete rota staffing (supervisor/manager). */
async function getReviewerTaskCounts(
  userId: string,
): Promise<{
  review_pending_holiday_requests: number;
  review_unsent_overtime_shifts: number;
  review_roster_coverage_gaps: number;
  roster_coverage_gap_samples: RosterCoverageGapSample[];
}> {
  const ed = await getHolidayEditorContext(userId);
  const row = ed.rows[0];
  if (!row) {
    return {
      review_pending_holiday_requests: 0,
      review_unsent_overtime_shifts: 0,
      review_roster_coverage_gaps: 0,
      roster_coverage_gap_samples: [],
    };
  }
  const isManager = row.role_name === "admin" || row.role_name === "manager";
  const isSupervisor =
    row.role_name === "employee" && row.team_position === "supervisor" && row.team_number != null;
  if (!isManager && !isSupervisor) {
    return {
      review_pending_holiday_requests: 0,
      review_unsent_overtime_shifts: 0,
      review_roster_coverage_gaps: 0,
      roster_coverage_gap_samples: [],
    };
  }
  if (isManager) {
    const range = await query<{ d0: string; d1: string }>(
      `SELECT to_char(current_date, 'YYYY-MM-DD') AS d0, to_char(current_date + 20, 'YYYY-MM-DD') AS d1`,
      [],
    );
    const d0 = range.rows[0]!.d0;
    const d1 = range.rows[0]!.d1;
    const [h, o, rosterUsers, gapShifts] = await Promise.all([
      query<{ c: string }>(
        `SELECT COUNT(*)::text AS c FROM holiday_requests WHERE status = 'pending'`,
        [],
      ),
      query<{ c: string }>(
        `SELECT COUNT(*)::text AS c
         FROM shifts s
         WHERE s.notes ILIKE '%Overtime%'
           AND s.overtime_approved_for_report = true
           AND s.overtime_report_sent_at IS NULL`,
        [],
      ),
      query<StaffingRosterUser>(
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
         WHERE s.shift_date >= $1::date AND s.shift_date <= $2::date + interval '1 day'`,
        [d0, d1],
      ),
    ]);
    const gapRows = listRotaLineRoleGaps(rosterUsers.rows, gapShifts.rows, d0, d1);
    return {
      review_pending_holiday_requests: Number(h.rows[0]?.c ?? 0),
      review_unsent_overtime_shifts: Number(o.rows[0]?.c ?? 0),
      review_roster_coverage_gaps: gapRows.length,
      roster_coverage_gap_samples: gapRows.slice(0, 8).map((g) => ({
        date: g.date,
        position_key: g.position_key,
        position_label: rosterPositionLabel(g.position_key),
        kind: g.kind,
        duty: g.duty,
      })),
    };
  }
  const teamNum = Number(row.team_number);
  const range = await query<{ d0: string; d1: string }>(
    `SELECT to_char(current_date, 'YYYY-MM-DD') AS d0, to_char(current_date + 20, 'YYYY-MM-DD') AS d1`,
    [],
  );
  const d0 = range.rows[0]!.d0;
  const d1 = range.rows[0]!.d1;
  const [h, o, rosterUsers, gapShifts] = await Promise.all([
    query<{ c: string }>(
      `SELECT COUNT(*)::text AS c
       FROM holiday_requests hr
       JOIN users u ON u.id = hr.user_id
       WHERE u.team_number = $1::smallint AND hr.status = 'pending'`,
      [teamNum],
    ),
    query<{ c: string }>(
      `SELECT COUNT(*)::text AS c
       FROM shifts s
       JOIN users u ON u.id = s.user_id
       WHERE s.notes ILIKE '%Overtime%'
         AND s.overtime_approved_for_report = true
         AND s.overtime_report_sent_at IS NULL
         AND u.team_number = $1::smallint`,
      [teamNum],
    ),
    query<StaffingRosterUser>(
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
       WHERE s.shift_date >= $1::date AND s.shift_date <= $2::date + interval '1 day'`,
      [d0, d1],
    ),
  ]);
  const gapRows = listRotaLineRoleGaps(rosterUsers.rows, gapShifts.rows, d0, d1);
  return {
    review_pending_holiday_requests: Number(h.rows[0]?.c ?? 0),
    review_unsent_overtime_shifts: Number(o.rows[0]?.c ?? 0),
    review_roster_coverage_gaps: gapRows.length,
    roster_coverage_gap_samples: gapRows.slice(0, 8).map((g) => ({
      date: g.date,
      position_key: g.position_key,
      position_label: rosterPositionLabel(g.position_key),
      kind: g.kind,
      duty: g.duty,
    })),
  };
}

const HOLIDAY_ROTA_NOTES = "Approved holiday";

function eachUtcCalendarDayYmd(startYmd: string, endYmd: string): string[] {
  const out: string[] = [];
  const s = new Date(`${startYmd.slice(0, 10)}T12:00:00Z`);
  const e = new Date(`${endYmd.slice(0, 10)}T12:00:00Z`);
  for (let t = s.getTime(); t <= e.getTime(); t += 86_400_000) {
    out.push(new Date(t).toISOString().slice(0, 10));
  }
  return out;
}

/**
 * For each day in the holiday range: keeps rest days as-is; removes non-rest shifts (work, nights, training,
 * prior “Approved holiday” rows) and replaces them with a single 08:00–20:00 “Approved holiday” day row.
 * Days with no work shifts (empty, or only rest) are left unchanged.
 */
async function applyApprovedHolidayToRota(
  client: PoolClient,
  userId: string,
  startDate: string,
  endDate: string,
  createdBy: string,
) {
  const sd = startDate.slice(0, 10);
  const ed = endDate.slice(0, 10);
  for (const day of eachUtcCalendarDayYmd(sd, ed)) {
    const { rows } = await client.query<{ id: string; notes: string }>(
      `SELECT id, notes FROM shifts
       WHERE user_id = $1 AND shift_date = $2::date`,
      [userId, day],
    );
    if (!rows.length) continue;
    const toRemove = rows.filter((r) => !isRestLikeShiftNotes(r.notes));
    if (toRemove.length === 0) continue;
    await client.query(
      `DELETE FROM shifts WHERE id = ANY($1::uuid[])`,
      [toRemove.map((r) => r.id)],
    );
    await client.query(
      `INSERT INTO shifts (user_id, shift_date, start_time, end_time, notes, created_by)
       VALUES ($1, $2::date, '08:00', '20:00', $3, $4)`,
      [userId, day, HOLIDAY_ROTA_NOTES, createdBy],
    );
  }
}

/** Removes auto-generated holiday rows (same note) when a request is no longer approved. */
async function removeApprovedHolidayRota(
  client: PoolClient,
  userId: string,
  startDate: string,
  endDate: string,
) {
  const sd = startDate.slice(0, 10);
  const ed = endDate.slice(0, 10);
  await client.query(
    `DELETE FROM shifts
     WHERE user_id = $1
       AND shift_date >= $2::date AND shift_date <= $3::date
       AND notes = $4`,
    [userId, sd, ed, HOLIDAY_ROTA_NOTES],
  );
}

/** Managers: all holiday requests. Supervisors: requests for users on their team only. */
router.get("/holiday-requests", async (req, res) => {
  const ed = await getHolidayEditorContext(req.user!.id);
  const row = ed.rows[0];
  if (!row) return res.status(403).json({ message: "Forbidden" });

  const isManager = row.role_name === "admin" || row.role_name === "manager";
  const isSupervisor =
    row.role_name === "employee" && row.team_position === "supervisor" && row.team_number != null;
  if (!isManager && !isSupervisor) {
    return res.status(403).json({ message: "Forbidden" });
  }

  if (isManager) {
    const rows = await query<{
      id: string;
      user_id: string;
      full_name: string;
      email: string;
      start_date: string;
      end_date: string;
      requested_days: number;
      allowance_days_deducted: number | null;
      reason: string;
      status: string;
      created_at: string;
      approved_at: string | null;
      approved_by: string | null;
      approved_by_name: string | null;
    }>(
      `SELECT hr.id, hr.user_id, u.full_name, u.email, hr.start_date::text, hr.end_date::text,
              hr.requested_days, hr.allowance_days_deducted, hr.reason, hr.status, hr.created_at, hr.approved_at, hr.approved_by,
              COALESCE(NULLIF(TRIM(ap.full_name), ''), ap.email) AS approved_by_name
       FROM holiday_requests hr
       JOIN users u ON u.id = hr.user_id
       LEFT JOIN users ap ON ap.id = hr.approved_by
       ORDER BY hr.created_at DESC`,
    );
    return res.json(rows.rows);
  }

  const teamNum = Number(row.team_number);
  const rows = await query<{
    id: string;
    user_id: string;
    full_name: string;
    email: string;
    start_date: string;
    end_date: string;
    requested_days: number;
    allowance_days_deducted: number | null;
    reason: string;
    status: string;
    created_at: string;
    approved_at: string | null;
    approved_by: string | null;
    approved_by_name: string | null;
  }>(
    `SELECT hr.id, hr.user_id, u.full_name, u.email, hr.start_date::text, hr.end_date::text,
            hr.requested_days, hr.allowance_days_deducted, hr.reason, hr.status, hr.created_at, hr.approved_at, hr.approved_by,
            COALESCE(NULLIF(TRIM(ap.full_name), ''), ap.email) AS approved_by_name
     FROM holiday_requests hr
     JOIN users u ON u.id = hr.user_id
     LEFT JOIN users ap ON ap.id = hr.approved_by
     WHERE u.team_number = $1
     ORDER BY hr.created_at DESC`,
    [teamNum],
  );
  return res.json(rows.rows);
});

router.patch("/holiday-requests/:id", async (req, res) => {
  const parsed = holidayStatusSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: "Invalid holiday status payload", errors: parsed.error.flatten() });
  }

  const newStatus = parsed.data.status;
  const ed = await getHolidayEditorContext(req.user!.id);
  const editor = ed.rows[0];
  if (!editor) return res.status(403).json({ message: "Forbidden" });

  const isManager = editor.role_name === "admin" || editor.role_name === "manager";
  const isSupervisor =
    editor.role_name === "employee" && editor.team_position === "supervisor" && editor.team_number != null;

  if (!isManager && !isSupervisor) {
    return res.status(403).json({ message: "Forbidden" });
  }

  const existing = await query<{
    id: string;
    user_id: string;
    start_date: string;
    end_date: string;
    status: string;
    approved_by: string | null;
  }>(
    `SELECT id, user_id, start_date::text, end_date::text, status, approved_by
     FROM holiday_requests
     WHERE id = $1`,
    [req.params.id],
  );
  if (!existing.rowCount) {
    return res.status(404).json({ message: "Holiday request not found" });
  }
  const row = existing.rows[0]!;

  if (isSupervisor) {
    const allowed = await query<{ x: string }>(
      `SELECT 1::text AS x
       FROM holiday_requests hr
       JOIN users u ON u.id = hr.user_id
       WHERE hr.id = $1 AND u.team_number = $2`,
      [req.params.id, editor.team_number],
    );
    if (!allowed.rowCount) {
      return res.status(403).json({ message: "You can only update holiday requests for your team" });
    }
  }

  const oldStatus = row.status;
  const approverId = req.user?.id;
  if (!approverId) {
    return res.status(401).json({ message: "Unauthorized" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    if (newStatus === "approved" && oldStatus !== "approved") {
      const allowanceDays = await countAllowanceDaysFromRota(client, row.user_id, row.start_date, row.end_date);
      await applyApprovedHolidayToRota(
        client,
        row.user_id,
        row.start_date,
        row.end_date,
        approverId,
      );
      await client.query(
        `UPDATE holiday_requests
         SET status = 'approved', approved_by = $1, approved_at = NOW(),
             allowance_days_deducted = $2,
             outcome_employee_read_at = NULL, outcome_set_at = NOW()
         WHERE id = $3`,
        [approverId, allowanceDays, row.id],
      );
    } else if (oldStatus === "approved" && newStatus !== "approved") {
      await removeApprovedHolidayRota(client, row.user_id, row.start_date, row.end_date);
      await client.query(
        `UPDATE holiday_requests
         SET status = $1, approved_by = NULL, approved_at = NULL, allowance_days_deducted = NULL,
             outcome_employee_read_at = NULL, outcome_set_at = NOW()
         WHERE id = $2`,
        [newStatus, row.id],
      );
    } else if (newStatus === "approved" && oldStatus === "approved") {
      // No rota re-apply; backfill approver if missing (e.g. approved before this column existed)
      if (!row.approved_by) {
        await client.query(
          `UPDATE holiday_requests
           SET approved_by = $1, approved_at = COALESCE(approved_at, NOW())
           WHERE id = $2`,
          [approverId, row.id],
        );
      }
    } else {
      if (newStatus === "rejected") {
        await client.query(
          `UPDATE holiday_requests
           SET status = 'rejected', approved_by = NULL, approved_at = NULL, allowance_days_deducted = NULL,
               outcome_employee_read_at = NULL, outcome_set_at = NOW()
           WHERE id = $1`,
          [row.id],
        );
      } else {
        await client.query(
          `UPDATE holiday_requests
           SET status = $1, approved_by = NULL, approved_at = NULL, allowance_days_deducted = NULL, outcome_set_at = NULL
           WHERE id = $2`,
          [newStatus, row.id],
        );
      }
    }

    await client.query("COMMIT");
    return res.json({ message: "Holiday request updated" });
  } catch (e) {
    try {
      await client.query("ROLLBACK");
    } catch {
      /* ignore */
    }
    throw e;
  } finally {
    client.release();
  }
});

router.post("/roster-create", async (req, res) => {
  const parsed = createRosterUserSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: "Invalid new user payload", errors: parsed.error.flatten() });
  }
  const { fullName, email, password, phone, teamNumber, rosterRole, preferredMemberSlot } = parsed.data;

  const editor = await query<{
    role_name: string;
    team_number: string | null;
    team_position: string | null;
  }>(
    `SELECT r.name AS role_name, u.team_number, u.team_position
     FROM users u
     JOIN roles r ON r.id = u.role_id
     WHERE u.id = $1`,
    [req.user?.id],
  );
  const ed = editor.rows[0];
  if (!ed) return res.status(403).json({ message: "Forbidden" });

  const isEditorManager = ed.role_name === "admin" || ed.role_name === "manager";
  const isEditorSupervisor =
    ed.role_name === "employee" && ed.team_position === "supervisor" && ed.team_number != null;
  if (!isEditorManager && !isEditorSupervisor) {
    return res.status(403).json({ message: "Forbidden" });
  }
  if (isEditorSupervisor && Number(ed.team_number) !== teamNumber) {
    return res.status(403).json({ message: "You can only create users on your team" });
  }
  if (isEditorSupervisor && rosterRole === "supervisor") {
    return res.status(403).json({ message: "Only the manager can create supervisors" });
  }

  let teamPosition: "supervisor" | "operator" | "member_1" | "member_2";
  if (rosterRole === "supervisor" || rosterRole === "operator") {
    teamPosition = rosterRole;
  } else if (preferredMemberSlot) {
    teamPosition = preferredMemberSlot;
  } else {
    const memberSlots = await query<{ team_position: string | null }>(
      `SELECT team_position
       FROM users
       WHERE team_number = $1 AND team_position IN ('member_1', 'member_2')`,
      [teamNumber],
    );
    const occupied = new Set(memberSlots.rows.map((r) => r.team_position).filter(Boolean));
    teamPosition = occupied.has("member_1") && !occupied.has("member_2") ? "member_2" : "member_1";
  }

  const existing = await query<{ id: string }>("SELECT id FROM users WHERE email = $1", [email]);
  if (existing.rowCount) {
    return res.status(409).json({ message: "Email already in use" });
  }

  const employeeRole = await query<{ id: string }>("SELECT id FROM roles WHERE name = 'employee' LIMIT 1");
  if (!employeeRole.rowCount) {
    return res.status(500).json({ message: "Employee role missing" });
  }

  const passwordHash = await bcrypt.hash(password, 10);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `UPDATE users SET team_number = NULL, team_position = NULL
       WHERE team_number = $1 AND team_position = $2`,
      [teamNumber, teamPosition],
    );
    const created = await client.query<{
      id: string;
      full_name: string;
      email: string;
      team_number: string | null;
      team_position: string | null;
      phone: string | null;
    }>(
      `INSERT INTO users (full_name, email, password_hash, role_id, phone, team_number, team_position)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, full_name, email, team_number, team_position, NULLIF(TRIM(phone), '') AS phone`,
      [fullName, email, passwordHash, employeeRole.rows[0].id, phone, teamNumber, teamPosition],
    );
    await client.query("COMMIT");
    return res.status(201).json({
      message: "User created and assigned",
      user: {
        ...created.rows[0],
        team_number: created.rows[0].team_number != null ? Number(created.rows[0].team_number) : null,
        team_position: created.rows[0].team_position || null,
      },
    });
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
});

router.post("/rota-populate-pattern", requireRole(["admin", "manager"]), async (req, res) => {
  const parsed = customPatternPopulateSchema.safeParse(req.body);
  if (!parsed.success) {
    return res
      .status(400)
      .json({ message: "Invalid custom pattern payload", errors: parsed.error.flatten() });
  }

  const { teamNumber, startDate, cycleCount, patternWeeks, userId } = parsed.data;
  const days = cycleCount * 35;

  let targetUsers: { id: string }[];
  let singleFullName: string | null = null;

  if (userId) {
    const one = await query<{ id: string; full_name: string; team_number: string | null }>(
      `SELECT id, full_name, team_number FROM users WHERE id = $1`,
      [userId],
    );
    if (!one.rowCount) {
      return res.status(404).json({ message: "User not found" });
    }
    const row = one.rows[0];
    const tn = row.team_number != null ? Number(row.team_number) : null;
    if (tn !== teamNumber) {
      return res.status(400).json({
        message: `Selected person must be on Team ${teamNumber} (${tn == null ? "this user has no team" : `this user is on Team ${tn}`}).`,
      });
    }
    targetUsers = [{ id: row.id }];
    singleFullName = row.full_name;
  } else {
    const teamUsers = await query<{ id: string }>(
      `SELECT id
       FROM users
       WHERE team_number = $1`,
      [teamNumber],
    );
    if (!teamUsers.rowCount) {
      return res.status(400).json({ message: `No assigned users found in Team ${teamNumber}` });
    }
    targetUsers = teamUsers.rows;
  }

  const client = await pool.connect();
  let insertsAttempted = 0;
  try {
    await client.query("BEGIN");
    for (const user of targetUsers) {
      for (let dayOffset = 0; dayOffset < days; dayOffset += 1) {
        const weekIndex = Math.floor(dayOffset / 7) % 5;
        const dayInWeek = dayOffset % 7;
        const label = patternWeeks[weekIndex][dayInWeek];
        const shiftDate = addDaysIso(startDate, dayOffset);
        insertsAttempted += await insertPatternLabelShift(client, user.id, shiftDate, label, req.user?.id ?? null);
      }
    }
    await client.query("COMMIT");
    const message = userId
      ? `Applied custom 5-week pattern to ${singleFullName} (Team ${teamNumber}) from ${startDate} for ${cycleCount} cycle(s).`
      : `Applied custom 5-week pattern to Team ${teamNumber} from ${startDate} for ${cycleCount} cycle(s).`;
    return res.json({
      message,
      users: targetUsers.length,
      insertsAttempted,
    });
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
});

router.get("/rota-patterns/:teamNumber", requireRole(["admin", "manager"]), async (req, res) => {
  await ensureTeamRotaPatternsTable();
  const teamNumber = Number(req.params.teamNumber);
  if (!Number.isInteger(teamNumber) || teamNumber < 1 || teamNumber > 5) {
    return res.status(400).json({ message: "teamNumber must be 1..5" });
  }
  const row = await query<{ pattern_weeks: unknown; updated_at: string | Date; updated_by: string | null }>(
    `SELECT pattern_weeks, updated_at, updated_by
     FROM team_rota_patterns
     WHERE team_number = $1`,
    [teamNumber],
  );
  if (!row.rowCount) {
    return res.json({
      teamNumber,
      patternWeeks: defaultPatternWeeks(),
      isDefault: true,
      updated_at: null,
      updated_by: null,
    });
  }
  const parsed = saveTeamPatternSchema.safeParse({ patternWeeks: row.rows[0].pattern_weeks });
  if (!parsed.success) {
    return res.json({
      teamNumber,
      patternWeeks: defaultPatternWeeks(),
      isDefault: true,
      updated_at: null,
      updated_by: null,
    });
  }
  return res.json({
    teamNumber,
    patternWeeks: parsed.data.patternWeeks,
    isDefault: false,
    updated_at: row.rows[0].updated_at,
    updated_by: row.rows[0].updated_by,
  });
});

router.put("/rota-patterns/:teamNumber", requireRole(["admin", "manager"]), async (req, res) => {
  await ensureTeamRotaPatternsTable();
  const teamNumber = Number(req.params.teamNumber);
  if (!Number.isInteger(teamNumber) || teamNumber < 1 || teamNumber > 5) {
    return res.status(400).json({ message: "teamNumber must be 1..5" });
  }
  const parsed = saveTeamPatternSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: "Invalid team pattern payload", errors: parsed.error.flatten() });
  }
  await query(
    `INSERT INTO team_rota_patterns (team_number, pattern_weeks, updated_by, updated_at)
     VALUES ($1, $2::jsonb, $3::uuid, NOW())
     ON CONFLICT (team_number)
     DO UPDATE SET pattern_weeks = EXCLUDED.pattern_weeks,
                   updated_by = EXCLUDED.updated_by,
                   updated_at = NOW()`,
    [teamNumber, JSON.stringify(parsed.data.patternWeeks), req.user?.id ?? null],
  );
  return res.json({ message: `Saved rota pattern for Team ${teamNumber}.` });
});

router.post("/rota-delete-pattern", requireRole(["admin", "manager"]), async (req, res) => {
  const parsed = deletePatternSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: "Invalid delete pattern payload", errors: parsed.error.flatten() });
  }
  const { teamNumber, startDate, cycleCount, userId } = parsed.data;
  const endDate = addDaysIso(startDate, cycleCount * 35 - 1);
  if (userId) {
    const targetUser = await query<{ id: string; full_name: string; team_number: string | null }>(
      `SELECT id, full_name, team_number
       FROM users
       WHERE id = $1`,
      [userId],
    );
    if (!targetUser.rowCount) {
      return res.status(404).json({ message: "User not found" });
    }
    const tn = targetUser.rows[0].team_number != null ? Number(targetUser.rows[0].team_number) : null;
    if (tn !== teamNumber) {
      return res.status(400).json({
        message: `Selected person must be on Team ${teamNumber} (${tn == null ? "this user has no team" : `this user is on Team ${tn}`}).`,
      });
    }
    const removed = await query<{ id: string }>(
      `DELETE FROM shifts
       WHERE user_id = $1
         AND shift_date >= $2::date
         AND shift_date <= $3::date
         AND (
           notes IN ('Rest Day', 'Day', 'Cover', 'Training', 'Nights')
           OR notes ILIKE '%Nights%'
         )
       RETURNING id`,
      [userId, startDate, endDate],
    );
    return res.json({
      message: `Deleted ${removed.rowCount ?? 0} pattern shift(s) for ${targetUser.rows[0].full_name} (${startDate} to ${endDate}).`,
      deleted: removed.rowCount ?? 0,
      userId,
      startDate,
      endDate,
    });
  }
  const targetUsers = await query<{ id: string }>(
    `SELECT id
     FROM users
     WHERE team_number = $1`,
    [teamNumber],
  );
  if (!targetUsers.rowCount) {
    return res.status(400).json({ message: `No assigned users found in Team ${teamNumber}` });
  }
  const removed = await query<{ id: string }>(
    `DELETE FROM shifts
     WHERE user_id = ANY($1::uuid[])
       AND shift_date >= $2::date
       AND shift_date <= $3::date
       AND (
         notes IN ('Rest Day', 'Day', 'Cover', 'Training', 'Nights')
         OR notes ILIKE '%Nights%'
       )
     RETURNING id`,
    [targetUsers.rows.map((r) => r.id), startDate, endDate],
  );
  return res.json({
    message: `Deleted ${removed.rowCount ?? 0} pattern shift(s) for Team ${teamNumber} (${startDate} to ${endDate}).`,
    deleted: removed.rowCount ?? 0,
    teamNumber,
    startDate,
    endDate,
  });
});

router.post("/rota-delete-user-pattern", requireRole(["admin", "manager"]), async (req, res) => {
  const parsed = populateUserRotaSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: "Invalid delete user pattern payload", errors: parsed.error.flatten() });
  }
  const { userId, startDate, cycleCount } = parsed.data;
  const endDate = addDaysIso(startDate, cycleCount * 35 - 1);

  const targetUser = await query<{ id: string; full_name: string }>(
    `SELECT id, full_name
     FROM users
     WHERE id = $1`,
    [userId],
  );
  if (!targetUser.rowCount) {
    return res.status(404).json({ message: "User not found" });
  }

  const removed = await query<{ id: string }>(
    `DELETE FROM shifts
     WHERE user_id = $1
       AND shift_date >= $2::date
       AND shift_date <= $3::date
       AND (
         notes IN ('Rest Day', 'Day', 'Cover', 'Training', 'Nights')
         OR notes ILIKE '%Nights%'
       )
     RETURNING id`,
    [userId, startDate, endDate],
  );

  return res.json({
    message: `Deleted ${removed.rowCount ?? 0} pattern shift(s) for ${targetUser.rows[0].full_name} (${startDate} to ${endDate}).`,
    deleted: removed.rowCount ?? 0,
    userId,
    startDate,
    endDate,
  });
});

async function fetchAllRosterUsers() {
  const users = await query<{
    id: string;
    full_name: string;
    email: string;
    role_name: string;
    team_number: string | null;
    team_position: string | null;
    phone: string;
  }>(
    `SELECT u.id, u.full_name, u.email, r.name AS role_name,
            u.team_number, u.team_position, u.phone
     FROM users u
     JOIN roles r ON r.id = u.role_id
     ORDER BY u.team_number NULLS LAST, u.team_position NULLS LAST, u.full_name`,
  );
  return users.rows.map((row) => ({
    ...row,
    team_number: row.team_number != null ? Number(row.team_number) : null,
    team_position: row.team_position || null,
    phone: row.phone?.trim() || null,
  }));
}

/** Same-team roster for any logged-in user (for the noticeboard grid). */
router.get("/my-team", async (req, res) => {
  const mine = await query<{ team_number: string | null }>(
    "SELECT team_number FROM users WHERE id = $1",
    [req.user?.id],
  );
  const tn = mine.rows[0]?.team_number;
  if (tn == null) {
    return res.json([]);
  }

  const mates = await query<{
    id: string;
    full_name: string;
    email: string;
    role_name: string;
    team_number: string | null;
    team_position: string | null;
    phone: string;
  }>(
    `SELECT u.id, u.full_name, u.email, r.name AS role_name,
            u.team_number, u.team_position, u.phone
     FROM users u
     JOIN roles r ON r.id = u.role_id
     WHERE u.team_number = $1
     ORDER BY u.team_position NULLS LAST, u.full_name`,
    [tn],
  );

  return res.json(
    mates.rows.map((row) => ({
      ...row,
      team_number: row.team_number != null ? Number(row.team_number) : null,
      team_position: row.team_position || null,
      phone: row.phone?.trim() || null,
    })),
  );
});

type RosterUserRow = {
  id: string;
  full_name: string;
  email: string;
  role_name: string;
  team_number: number | null;
  team_position: string | null;
  phone: string | null;
};

/** Pool by roster seat type: only users already tagged for this seat type are candidates. */
function matchesRosterPositionSlot(
  slot: "supervisor" | "operator" | "member_1" | "member_2",
  userRosterPosition: string | null,
): boolean {
  if (slot === "supervisor") return userRosterPosition === "supervisor";
  if (slot === "operator") return userRosterPosition === "operator";
  return userRosterPosition === "member_1" || userRosterPosition === "member_2";
}

function buildRosterOptions(
  users: RosterUserRow[],
  teamNumber: number,
  position: "supervisor" | "operator" | "member_1" | "member_2",
  managerScope: boolean,
): RosterUserRow[] {
  return users.filter((u) => {
    if (!matchesRosterPositionSlot(position, u.team_position)) return false;

    const sameTeam = u.team_number === teamNumber;
    const occupiesOtherSlotHere =
      sameTeam && u.team_position != null && u.team_position !== position;

    if (occupiesOtherSlotHere) return false;
    if (sameTeam && u.team_position === position) return true;

    if (managerScope) {
      return true;
    }

    return u.team_number == null || u.team_number === teamNumber;
  });
}

/** Candidates for a roster slot (filtered by roster seat type + team rules). Path avoids Express 5 / hyphen edge cases. */
router.get("/candidates", async (req, res) => {
  const teamParsed = z.coerce.number().int().min(1).max(5).safeParse(req.query.teamNumber);
  const positionParsed = z.enum(["supervisor", "operator", "member_1", "member_2"]).safeParse(req.query.position);
  if (!teamParsed.success || !positionParsed.success) {
    return res.status(400).json({ message: "Invalid teamNumber or position" });
  }
  const teamNumber = teamParsed.data;
  const position = positionParsed.data;

  const editor = await query<{
    role_name: string;
    team_number: string | null;
    team_position: string | null;
  }>(
    `SELECT r.name AS role_name, u.team_number, u.team_position
     FROM users u
     JOIN roles r ON r.id = u.role_id
     WHERE u.id = $1`,
    [req.user?.id],
  );
  const ed = editor.rows[0];
  if (!ed) return res.status(403).json({ message: "Forbidden" });

  const isEditorManager = ed.role_name === "admin" || ed.role_name === "manager";
  const isEditorSupervisor =
    ed.role_name === "employee" && ed.team_position === "supervisor" && ed.team_number != null;

  if (!isEditorManager && !isEditorSupervisor) {
    return res.status(403).json({ message: "Forbidden" });
  }
  if (isEditorSupervisor && Number(ed.team_number) !== teamNumber) {
    return res.status(403).json({ message: "You can only edit your team" });
  }

  const allUsers = await query<{
    id: string;
    full_name: string;
    email: string;
    role_name: string;
    team_number: string | null;
    team_position: string | null;
    phone: string;
  }>(
    `SELECT u.id, u.full_name, u.email, r.name AS role_name,
            u.team_number, u.team_position, u.phone
     FROM users u
     JOIN roles r ON r.id = u.role_id`,
  );

  const rows: RosterUserRow[] = allUsers.rows.map((row) => ({
    id: row.id,
    full_name: row.full_name,
    email: row.email,
    role_name: row.role_name,
    team_number: row.team_number != null ? Number(row.team_number) : null,
    team_position: row.team_position || null,
    phone: row.phone?.trim() || null,
  }));

  const options = buildRosterOptions(rows, teamNumber, position, isEditorManager);
  return res.json(options);
});

/** Full roster visibility for all authenticated users. */
router.get("/rota-view", async (_req, res) => {
  return res.json(await fetchAllRosterUsers());
});

router.get("/", requireRole(["admin", "manager"]), async (_req, res) => {
  return res.json(await fetchAllRosterUsers());
});

const roleSchema = z.object({
  role: z.enum(["admin", "manager", "employee"]),
});

const userEditSchema = z.object({
  fullName: z.string().trim().min(2).max(120).optional(),
  email: z.string().trim().email().optional(),
  phone: z.string().trim().max(40).optional(),
});

const rosterSchema = z
  .object({
    teamNumber: z.union([z.number().int().min(1).max(5), z.null()]),
    teamPosition: z.enum(["supervisor", "operator", "member_1", "member_2"]).nullable(),
    phone: z.string().max(40).optional(),
  })
  .refine(
    (data) =>
      (data.teamNumber === null && data.teamPosition === null) ||
      (data.teamNumber !== null && data.teamPosition !== null),
    { message: "teamNumber and teamPosition must both be set or both cleared" },
  );

router.patch("/:id/roster", async (req, res) => {
  const parsed = rosterSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: "Invalid roster payload", errors: parsed.error.flatten() });
  }

  const userId = req.params.id;
  const { teamNumber, teamPosition, phone } = parsed.data;

  const editor = await query<{
    role_name: string;
    team_number: string | null;
    team_position: string | null;
  }>(
    `SELECT r.name AS role_name, u.team_number, u.team_position
     FROM users u
     JOIN roles r ON r.id = u.role_id
     WHERE u.id = $1`,
    [req.user?.id],
  );
  const ed = editor.rows[0];
  if (!ed) return res.status(403).json({ message: "Forbidden" });

  const isEditorManager = ed.role_name === "admin" || ed.role_name === "manager";
  const isEditorSupervisor =
    ed.role_name === "employee" && ed.team_position === "supervisor" && ed.team_number != null;

  if (!isEditorManager && !isEditorSupervisor) {
    return res.status(403).json({ message: "Forbidden" });
  }

  const editorTeam = ed.team_number != null ? Number(ed.team_number) : null;

  if (isEditorSupervisor) {
    if (teamNumber !== null && teamNumber !== editorTeam) {
      return res.status(403).json({ message: "You can only assign slots on your team" });
    }
    const targetTeam = await query<{ team_number: string | null }>(
      "SELECT team_number FROM users WHERE id = $1",
      [userId],
    );
    const tn = targetTeam.rows[0]?.team_number != null ? Number(targetTeam.rows[0].team_number) : null;
    if (teamNumber === null || teamPosition === null) {
      if (tn !== editorTeam) {
        return res.status(403).json({ message: "Forbidden" });
      }
    } else {
      const allRows = await query<{
        id: string;
        role_name: string;
        team_number: string | null;
        team_position: string | null;
      }>(
        `SELECT u.id, r.name AS role_name, u.team_number, u.team_position
         FROM users u
         JOIN roles r ON r.id = u.role_id`,
      );
      const mapped: RosterUserRow[] = allRows.rows.map((row) => ({
        id: row.id,
        full_name: "",
        email: "",
        role_name: row.role_name,
        team_number: row.team_number != null ? Number(row.team_number) : null,
        team_position: row.team_position || null,
        phone: null,
      }));
      const allowed = buildRosterOptions(mapped, teamNumber, teamPosition, false);
      if (!allowed.some((u) => u.id === userId)) {
        return res.status(403).json({ message: "That person cannot fill this slot under your permissions" });
      }
    }
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    if (teamNumber === null || teamPosition === null) {
      await client.query(
        `UPDATE users
         SET team_number = NULL, team_position = NULL,
             phone = CASE WHEN $1::boolean THEN $2 ELSE phone END
         WHERE id = $3`,
        [phone !== undefined, phone ?? "", userId],
      );
    } else {
      await client.query(
        `UPDATE users SET team_number = NULL, team_position = NULL
         WHERE team_number = $1 AND team_position = $2 AND id != $3`,
        [teamNumber, teamPosition, userId],
      );
      await client.query(
        `UPDATE users
         SET team_number = $1, team_position = $2,
             phone = CASE WHEN $3::boolean THEN $4 ELSE phone END
         WHERE id = $5`,
        [teamNumber, teamPosition, phone !== undefined, phone ?? "", userId],
      );
    }
    await client.query("COMMIT");
    return res.json({ message: "Roster updated" });
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
});

router.patch("/:id/role", requireRole(["admin"]), async (req, res) => {
  const parsed = roleSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: "Invalid role" });
  }

  const roleResult = await query<{ id: string }>("SELECT id FROM roles WHERE name = $1", [parsed.data.role]);
  if (!roleResult.rowCount) {
    return res.status(400).json({ message: "Role not found" });
  }

  await query("UPDATE users SET role_id = $1 WHERE id = $2", [roleResult.rows[0].id, req.params.id]);
  return res.json({ message: "Role updated" });
});

router.patch("/:id", async (req, res) => {
  const actorId = req.user?.id;
  if (!actorId) return res.status(401).json({ message: "Unauthorized" });

  const parsed = userEditSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: "Invalid payload", errors: parsed.error.flatten() });
  }
  if (
    parsed.data.fullName === undefined &&
    parsed.data.email === undefined &&
    parsed.data.phone === undefined
  ) {
    return res.status(400).json({ message: "Nothing to update" });
  }

  const actorResult = await query<{
    role_name: string;
    team_number: string | null;
    team_position: string | null;
  }>(
    `SELECT r.name AS role_name, u.team_number, u.team_position
     FROM users u
     JOIN roles r ON r.id = u.role_id
     WHERE u.id = $1`,
    [actorId],
  );
  const targetResult = await query<{
    role_name: string;
    team_number: string | null;
    team_position: string | null;
  }>(
    `SELECT r.name AS role_name, u.team_number, u.team_position
     FROM users u
     JOIN roles r ON r.id = u.role_id
     WHERE u.id = $1`,
    [req.params.id],
  );
  if (!targetResult.rowCount) return res.status(404).json({ message: "User not found" });
  const actor = actorResult.rows[0];
  const target = targetResult.rows[0];
  if (!actor || !target) return res.status(403).json({ message: "Forbidden" });

  const isManager = actor.role_name === "admin" || actor.role_name === "manager";
  const isSupervisor =
    actor.role_name === "employee" && actor.team_position === "supervisor" && actor.team_number != null;

  if (isManager) {
    if (target.role_name === "admin" || target.role_name === "manager") {
      return res.status(403).json({ message: "Managers cannot edit other managers" });
    }
  } else if (isSupervisor) {
    const actorTeam = Number(actor.team_number);
    const targetTeam = target.team_number != null ? Number(target.team_number) : null;
    const editableTeamRole =
      target.role_name === "employee" &&
      (target.team_position === "operator" ||
        target.team_position === "member_1" ||
        target.team_position === "member_2");
    if (!editableTeamRole || targetTeam !== actorTeam) {
      return res.status(403).json({
        message: "Supervisors can only edit operators or team members on their own team",
      });
    }
  } else {
    return res.status(403).json({ message: "Forbidden" });
  }

  const email = parsed.data.email?.toLowerCase();
  if (email) {
    const duplicate = await query<{ id: string }>(
      "SELECT id FROM users WHERE LOWER(email) = LOWER($1) AND id != $2",
      [email, req.params.id],
    );
    if (duplicate.rowCount) {
      return res.status(409).json({ message: "Email already in use" });
    }
  }

  await query(
    `UPDATE users
     SET full_name = COALESCE($1, full_name),
         email = COALESCE($2, email),
         phone = COALESCE($3, phone)
     WHERE id = $4`,
    [parsed.data.fullName ?? null, email ?? null, parsed.data.phone ?? null, req.params.id],
  );
  return res.json({ message: "User updated" });
});

router.delete("/:id", async (req, res) => {
  const actorId = req.user?.id;
  if (!actorId) return res.status(401).json({ message: "Unauthorized" });
  if (actorId === req.params.id) {
    return res.status(400).json({ message: "You cannot delete your own account" });
  }

  const actorResult = await query<{
    role_name: string;
    team_number: string | null;
    team_position: string | null;
  }>(
    `SELECT r.name AS role_name, u.team_number, u.team_position
     FROM users u
     JOIN roles r ON r.id = u.role_id
     WHERE u.id = $1`,
    [actorId],
  );
  const targetResult = await query<{
    role_name: string;
    team_number: string | null;
    team_position: string | null;
  }>(
    `SELECT r.name AS role_name, u.team_number, u.team_position
     FROM users u
     JOIN roles r ON r.id = u.role_id
     WHERE u.id = $1`,
    [req.params.id],
  );
  if (!targetResult.rowCount) {
    return res.status(404).json({ message: "User not found" });
  }
  const actor = actorResult.rows[0];
  const target = targetResult.rows[0];
  if (!actor || !target) {
    return res.status(403).json({ message: "Forbidden" });
  }

  const isManager = actor.role_name === "admin" || actor.role_name === "manager";
  const isSupervisor =
    actor.role_name === "employee" && actor.team_position === "supervisor" && actor.team_number != null;

  if (isManager) {
    // Manager is the highest level and controls supervisor accounts.
    if (target.role_name === "admin" || target.role_name === "manager") {
      return res.status(403).json({ message: "Managers cannot delete other managers" });
    }
  } else if (isSupervisor) {
    const actorTeam = Number(actor.team_number);
    const targetTeam = target.team_number != null ? Number(target.team_number) : null;
    const deletableTeamRole =
      target.role_name === "employee" &&
      (target.team_position === "operator" ||
        target.team_position === "member_1" ||
        target.team_position === "member_2");
    if (!deletableTeamRole || targetTeam !== actorTeam) {
      return res.status(403).json({
        message: "Supervisors can only delete operators or team members on their own team",
      });
    }
  } else {
    return res.status(403).json({ message: "Forbidden" });
  }

  await query("DELETE FROM users WHERE id = $1", [req.params.id]);
  return res.json({ message: "User removed" });
});

export default router;
