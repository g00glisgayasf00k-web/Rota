import { query } from "./db";
import { sendMail, isSmtpConfigured } from "./mail";
import {
  getOvertimeReportConfigRow,
  parseEmailList,
  resolveOvertimeLabels,
} from "./overtimeReportConfig";
import { formatOvertimeTimeWithHours } from "./overtimeReportDuration";

function localYMD(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** Most recent Saturday (end of rota week Sun–Sat), relative to local `refIn`. */
function getLastSaturday(refIn: Date): Date {
  const x = new Date(refIn);
  x.setHours(12, 0, 0, 0);
  const dow = x.getDay();
  const back = (dow + 1) % 7;
  x.setDate(x.getDate() - back);
  return x;
}

/** Rota week Sun–Sat: returns Sunday–Saturday dates for the week ending on the last Saturday before/at ref. */
export function getPreviousRotaWeekRange(refIn: Date = new Date()): { from: string; to: string } {
  const saturday = getLastSaturday(refIn);
  const weekStart = new Date(saturday);
  weekStart.setDate(saturday.getDate() - 6);
  return { from: localYMD(weekStart), to: localYMD(saturday) };
}

/** The Sun–Sat rota week that contains `ref` (e.g. “this” week on the rota you are still working in). */
export function getRotaWeekContaining(refIn: Date = new Date()): { from: string; to: string } {
  const x = new Date(refIn);
  x.setHours(12, 0, 0, 0);
  const dow = x.getDay();
  const sun = new Date(x);
  sun.setDate(x.getDate() - dow);
  const sat = new Date(sun);
  sat.setDate(sun.getDate() + 6);
  return { from: localYMD(sun), to: localYMD(sat) };
}

/** Priority: in-app list → MANAGER_EMAIL_OVERRIDE → manager/admin user emails. */
export async function getOvertimeDigestRecipients(): Promise<string[]> {
  const row = await getOvertimeReportConfigRow();
  const fromConfig = parseEmailList(row.recipient_emails);
  if (fromConfig.length) return fromConfig;
  const override = process.env.MANAGER_EMAIL_OVERRIDE?.trim();
  if (override) {
    return override.split(/[,;]/).map((e) => e.trim()).filter(Boolean);
  }
  const mgr = await query<{ email: string }>(
    `SELECT DISTINCT u.email
     FROM users u
     JOIN roles r ON r.id = u.role_id
     WHERE r.name IN ('manager', 'admin')`,
  );
  return mgr.rows.map((r) => r.email).filter(Boolean);
}

export type OvertimeDigestResult = {
  weekFrom: string;
  weekTo: string;
  shiftCount: number;
  emailed: boolean;
  message: string;
};

export type OvertimeQueueRow = {
  id: string;
  user_id: string;
  shift_date: string;
  start_time: string;
  end_time: string;
  notes: string;
  full_name: string;
  team_number: string | null;
};

export type OvertimeEmployeeGroup = {
  user_id: string;
  full_name: string;
  team_number: string | null;
  shifts: OvertimeQueueRow[];
};

export type OvertimeWeekGroup = {
  week_from: string;
  week_to: string;
  employees: OvertimeEmployeeGroup[];
};

/** Rota week (Sun–Sat) for a YYYY-MM-DD shift date. */
export function rotaWeekForYmd(ymd: string): { from: string; to: string } {
  const s = (ymd || "").trim().slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    return getRotaWeekContaining(new Date());
  }
  return getRotaWeekContaining(new Date(`${s}T12:00:00`));
}

function compareOvertimeRowChronological(a: OvertimeQueueRow, b: OvertimeQueueRow): number {
  const d = a.shift_date.localeCompare(b.shift_date);
  if (d !== 0) return d;
  const st = a.start_time.localeCompare(b.start_time);
  if (st !== 0) return st;
  return a.end_time.localeCompare(b.end_time);
}

/**
 * One section per rota week; within each week, one group per employee with shifts
 * ordered by date then start time.
 */
export function buildOvertimeWeeksFromRows(rows: OvertimeQueueRow[]): OvertimeWeekGroup[] {
  const byWeekFrom = new Map<string, OvertimeQueueRow[]>();
  for (const r of rows) {
    const { from } = rotaWeekForYmd(r.shift_date);
    if (!byWeekFrom.has(from)) byWeekFrom.set(from, []);
    byWeekFrom.get(from)!.push(r);
  }
  const weeks: OvertimeWeekGroup[] = [];
  for (const [, weekRows] of byWeekFrom) {
    const wk = rotaWeekForYmd(weekRows[0]!.shift_date);
    const byUser = new Map<string, OvertimeQueueRow[]>();
    for (const r of weekRows) {
      if (!byUser.has(r.user_id)) byUser.set(r.user_id, []);
      byUser.get(r.user_id)!.push(r);
    }
    const employees: OvertimeEmployeeGroup[] = [];
    for (const list of byUser.values()) {
      list.sort(compareOvertimeRowChronological);
      const first = list[0]!;
      employees.push({
        user_id: first.user_id,
        full_name: first.full_name,
        team_number: first.team_number,
        shifts: list,
      });
    }
    employees.sort((a, b) => a.full_name.localeCompare(b.full_name));
    weeks.push({ week_from: wk.from, week_to: wk.to, employees });
  }
  weeks.sort((a, b) => a.week_from.localeCompare(b.week_from));
  return weeks;
}

/** Same set the Sunday (or manual) email would send: last completed rota week, approved + not yet emailed. */
export async function getApprovedOvertimeQueueForLastCompletedWeek(
  refDate?: Date,
): Promise<{ weekFrom: string; weekTo: string; rows: OvertimeQueueRow[] }> {
  const { from: weekFrom, to: weekTo } = getPreviousRotaWeekRange(refDate ?? new Date());
  const pending = await query<OvertimeQueueRow>(
    `SELECT s.id,
            s.user_id::text AS user_id,
            to_char(s.shift_date, 'YYYY-MM-DD') AS shift_date,
            to_char(s.start_time, 'HH24:MI') AS start_time,
            to_char(s.end_time, 'HH24:MI') AS end_time,
            s.notes,
            u.full_name,
            u.team_number::text AS team_number
     FROM shifts s
     JOIN users u ON u.id = s.user_id
     WHERE s.notes ILIKE '%Overtime%'
       AND s.overtime_approved_for_report = true
       AND s.overtime_report_sent_at IS NULL
       AND s.shift_date >= $1::date
       AND s.shift_date <= $2::date
     ORDER BY s.shift_date, s.start_time, u.full_name`,
    [weekFrom, weekTo],
  );
  return { weekFrom, weekTo, rows: pending.rows };
}

/**
 * Admin list: all approved overtime rows not yet included in a report (any week).
 * The weekly email and manual send only process {@link getApprovedOvertimeQueueForLastCompletedWeek}.
 */
export async function getApprovedOvertimeQueueForDisplay(
  refDate?: Date,
): Promise<{
  lastCompletedWeek: { from: string; to: string };
  currentRotaWeek: { from: string; to: string };
  rows: OvertimeQueueRow[];
  weeks: OvertimeWeekGroup[];
}> {
  const ref = refDate ?? new Date();
  const lastCompletedWeek = getPreviousRotaWeekRange(ref);
  const currentRotaWeek = getRotaWeekContaining(ref);
  const pending = await query<OvertimeQueueRow>(
    `SELECT s.id,
            s.user_id::text AS user_id,
            to_char(s.shift_date, 'YYYY-MM-DD') AS shift_date,
            to_char(s.start_time, 'HH24:MI') AS start_time,
            to_char(s.end_time, 'HH24:MI') AS end_time,
            s.notes,
            u.full_name,
            u.team_number::text AS team_number
     FROM shifts s
     JOIN users u ON u.id = s.user_id
     WHERE s.notes ILIKE '%Overtime%'
       AND s.overtime_approved_for_report = true
       AND s.overtime_report_sent_at IS NULL
     ORDER BY s.shift_date, s.start_time, u.full_name`,
  );
  const rows = pending.rows;
  return {
    lastCompletedWeek,
    currentRotaWeek,
    rows,
    weeks: buildOvertimeWeeksFromRows(rows),
  };
}

export async function runOvertimeDigest(refDate?: Date): Promise<OvertimeDigestResult> {
  const { weekFrom, weekTo, rows } = await getApprovedOvertimeQueueForLastCompletedWeek(refDate ?? new Date());
  if (rows.length === 0) {
    return {
      weekFrom,
      weekTo,
      shiftCount: 0,
      emailed: false,
      message:
        "No approved, unsent overtime shifts in that week. Approve overtime on the rota (per shift) to queue them for the next email.",
    };
  }

  if (!isSmtpConfigured()) {
    return {
      weekFrom,
      weekTo,
      shiftCount: rows.length,
      emailed: false,
      message:
        "SMTP is not configured (set SMTP_HOST etc. in backend/.env). Overtime rows were not marked as sent.",
    };
  }

  const to = await getOvertimeDigestRecipients();
  if (to.length === 0) {
    return {
      weekFrom,
      weekTo,
      shiftCount: rows.length,
      emailed: false,
      message:
        "No report recipients. Add one or more email addresses in Admin → Overtime, or set MANAGER_EMAIL_OVERRIDE, or add manager users.",
    };
  }

  const cfg = await getOvertimeReportConfigRow();
  const L = resolveOvertimeLabels(cfg);
  const titleBase = (cfg.report_title || "Overtime report").trim() || "Overtime report";
  const introPlain = (cfg.intro_text || "").trim();
  const footerPlain = (cfg.footer_text || "").trim();
  const periodLine = `Period: ${weekFrom} to ${weekTo} (rota week Sun–Sat ending Saturday).`;

  const weekGroups = buildOvertimeWeeksFromRows(rows);
  const byEmployee = weekGroups
    .flatMap((w) => w.employees)
    .sort((a, b) => a.full_name.localeCompare(b.full_name, undefined, { sensitivity: "base" }));
  const dataLines = byEmployee.map((emp) => {
    const timeCell = emp.shifts
      .map(
        (s) =>
          `${s.shift_date} ${formatOvertimeTimeWithHours(s.start_time, s.end_time, s.notes)}`.trim(),
      )
      .join("; ");
    const notesCell = emp.shifts
      .map((s) => s.notes.replace(/\s+/g, " ").trim())
      .filter(Boolean)
      .join("; ");
    return `${emp.full_name}\t${emp.team_number ?? "—"}\t${timeCell}\t${notesCell}`;
  });
  const headerTsv = [L.col_employee, L.col_team, L.col_time, L.col_notes].join("\t");
  const textParts: string[] = [titleBase, periodLine];
  if (introPlain) {
    textParts.push("", introPlain);
  }
  textParts.push("", headerTsv, ...dataLines, "");
  if (footerPlain) {
    textParts.push(footerPlain);
  }
  const text = textParts.join("\n");

  const tableRows = byEmployee
    .map((emp) => {
      const timeHtml = emp.shifts
        .map(
          (s) =>
            escapeHtml(
              `${s.shift_date} ${formatOvertimeTimeWithHours(s.start_time, s.end_time, s.notes)}`.trim(),
            ),
        )
        .join("<br/>");
      const notesHtml = emp.shifts
        .map((s) => escapeHtml(s.notes))
        .filter((s) => s.length > 0)
        .join("<br/>");
      return `<tr><td>${escapeHtml(emp.full_name)}</td><td>${escapeHtml(
        emp.team_number ?? "—",
      )}</td><td>${timeHtml}</td><td>${notesHtml}</td></tr>`;
    })
    .join("");

  const introHtml = introPlain
    ? `<p style="font-family:sans-serif;font-size:14px">${escapeHtml(introPlain).replace(/\n/g, "<br/>")}</p>`
    : "";
  const footerHtml = footerPlain
    ? `<p style="font-family:sans-serif;font-size:14px;margin-top:16px;color:#333">${escapeHtml(footerPlain).replace(/\n/g, "<br/>")}</p>`
    : "";

  const html = `<!DOCTYPE html><html><body style="font-family:sans-serif;">
<h2 style="font-size:18px;margin-bottom:8px;">${escapeHtml(titleBase)}</h2>
<p style="font-size:14px;margin:0 0 12px 0"><strong>Period</strong> ${escapeHtml(weekFrom)} to ${escapeHtml(weekTo)} (Sun–Sat week ending Saturday).</p>
${introHtml}
<table border="1" cellpadding="6" cellspacing="0" style="border-collapse:collapse;font-family:sans-serif;font-size:14px;max-width:100%">
<thead><tr><th>${escapeHtml(L.col_employee)}</th><th>${escapeHtml(
    L.col_team,
  )}</th><th>${escapeHtml(L.col_time)} <span style="font-weight:400">(chronological)</span></th><th>${escapeHtml(
    L.col_notes,
  )}</th></tr></thead>
<tbody>${tableRows}</tbody>
</table>
${footerHtml}
</body></html>`;

  await sendMail({
    to,
    subject: `${titleBase}: ${weekFrom} – ${weekTo}`,
    text,
    html,
  });

  const ids = rows.map((r) => r.id);
  await query(
    `UPDATE shifts SET overtime_report_sent_at = NOW() WHERE id = ANY($1::uuid[])`,
    [ids],
  );

  return {
    weekFrom,
    weekTo,
    shiftCount: rows.length,
    emailed: true,
    message: `Emailed ${to.length} recipient(s) and marked ${rows.length} shift(s) as reported.`,
  };
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}
