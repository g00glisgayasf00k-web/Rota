import { Router } from "express";
import { z } from "zod";
import { requireAuth, requireRole } from "../middleware/auth";
import { getApprovedOvertimeQueueForDisplay, OvertimeWeekGroup, runOvertimeDigest } from "../lib/overtimeDigest";
import { formatOvertimeTimeWithHours, getOvertimeReportHours } from "../lib/overtimeReportDuration";
import {
  DEFAULT_OVERTIME_LABELS,
  getOvertimeReportConfigRow,
  parseEmailList,
  upsertOvertimeReportConfig,
} from "../lib/overtimeReportConfig";

const router = Router();

router.use(requireAuth);

function mapOvertimeWeeksForJson(weeks: OvertimeWeekGroup[]) {
  return weeks.map((w) => ({
    week_from: w.week_from,
    week_to: w.week_to,
    employees: w.employees.map((e) => ({
      user_id: e.user_id,
      full_name: e.full_name,
      team_number: e.team_number,
      shifts: e.shifts.map((r) => ({
        id: r.id,
        shift_date: r.shift_date,
        notes: r.notes,
        time_with_hours: formatOvertimeTimeWithHours(r.start_time, r.end_time, r.notes),
        report_hours: getOvertimeReportHours(r.notes),
      })),
    })),
  }));
}

/** Last completed + current rota week, approved, not yet emailed (see getApprovedOvertimeQueueForDisplay). */
router.get("/queue", requireRole(["admin", "manager"]), async (_req, res) => {
  const { lastCompletedWeek, currentRotaWeek, weeks } = await getApprovedOvertimeQueueForDisplay();
  return res.json({
    week_from: lastCompletedWeek.from,
    week_to: lastCompletedWeek.to,
    last_completed_week: lastCompletedWeek,
    current_rota_week: currentRotaWeek,
    weeks: mapOvertimeWeeksForJson(weeks),
  });
});

const reportSettingsBody = z.object({
  recipient_emails: z.string().max(8000).optional().default(""),
  report_title: z.string().max(200).optional().default("Overtime report"),
  intro_text: z.string().max(4000).optional().default(""),
  footer_text: z.string().max(4000).optional().default(""),
  col_date: z.string().max(80).optional().default(""),
  col_employee: z.string().max(80).optional().default(""),
  col_team: z.string().max(80).optional().default(""),
  col_time: z.string().max(80).optional().default(""),
  col_notes: z.string().max(80).optional().default(""),
});

/** In-app design + recipients (falls back to env / DB manager emails when list empty on send). */
router.get("/settings", requireRole(["admin", "manager"]), async (_req, res) => {
  const row = await getOvertimeReportConfigRow();
  const effectiveRecipients = parseEmailList(row.recipient_emails);
  return res.json({
    ...row,
    default_column_labels: DEFAULT_OVERTIME_LABELS,
    effective_recipient_count: effectiveRecipients.length,
  });
});

router.put("/settings", requireRole(["admin", "manager"]), async (req, res) => {
  const parsed = reportSettingsBody.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ message: "Invalid settings", errors: parsed.error.flatten() });
  }
  const p = parsed.data;
  const updated = await upsertOvertimeReportConfig({
    recipient_emails: p.recipient_emails,
    report_title: p.report_title,
    intro_text: p.intro_text,
    footer_text: p.footer_text,
    col_date: p.col_date,
    col_employee: p.col_employee,
    col_team: p.col_team,
    col_time: p.col_time,
    col_notes: p.col_notes,
  });
  return res.json({
    ...updated,
    default_column_labels: DEFAULT_OVERTIME_LABELS,
    effective_recipient_count: parseEmailList(updated.recipient_emails).length,
  });
});

/** Manual run (same logic as Sunday cron). Admin or manager. */
router.post("/digest/run", requireRole(["admin", "manager"]), async (_req, res) => {
  try {
    const result = await runOvertimeDigest();
    return res.json(result);
  } catch (err) {
    console.error(err);
    const message = err instanceof Error ? err.message : "Digest failed";
    return res.status(500).json({ message });
  }
});

export default router;
