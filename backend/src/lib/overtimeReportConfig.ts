import { query } from "./db";

export const DEFAULT_OVERTIME_LABELS = {
  col_date: "Date",
  col_employee: "Employee",
  col_team: "Team",
  col_time: "Time",
  col_notes: "Notes",
} as const;

export type OvertimeReportConfigRow = {
  recipient_emails: string;
  report_title: string;
  intro_text: string;
  footer_text: string;
  col_date: string | null;
  col_employee: string | null;
  col_team: string | null;
  col_time: string | null;
  col_notes: string | null;
};

function defaults(): OvertimeReportConfigRow {
  return {
    recipient_emails: "",
    report_title: "Overtime report",
    intro_text: "",
    footer_text: "",
    col_date: null,
    col_employee: null,
    col_team: null,
    col_time: null,
    col_notes: null,
  };
}

const SIMPLE_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function parseEmailList(raw: string): string[] {
  if (!raw?.trim()) return [];
  return raw
    .split(/[,;\n]+/)
    .map((e) => e.trim())
    .filter((e) => SIMPLE_EMAIL.test(e));
}

/** Column labels: empty/null from DB = use default English label. */
export function resolveOvertimeLabels(row: OvertimeReportConfigRow) {
  return {
    col_date: (row.col_date?.trim() || DEFAULT_OVERTIME_LABELS.col_date).slice(0, 80),
    col_employee: (row.col_employee?.trim() || DEFAULT_OVERTIME_LABELS.col_employee).slice(0, 80),
    col_team: (row.col_team?.trim() || DEFAULT_OVERTIME_LABELS.col_team).slice(0, 80),
    col_time: (row.col_time?.trim() || DEFAULT_OVERTIME_LABELS.col_time).slice(0, 80),
    col_notes: (row.col_notes?.trim() || DEFAULT_OVERTIME_LABELS.col_notes).slice(0, 80),
  };
}

export async function getOvertimeReportConfigRow(): Promise<OvertimeReportConfigRow> {
  const r = await query<OvertimeReportConfigRow>(
    `SELECT recipient_emails, report_title, intro_text, footer_text,
            col_date, col_employee, col_team, col_time, col_notes
     FROM overtime_report_config
     WHERE id = 1`,
  );
  if (!r.rowCount) return defaults();
  return { ...defaults(), ...r.rows[0] };
}

function blankToNull(s: string | undefined): string | null {
  const t = s?.trim();
  return t ? t : null;
}

export async function upsertOvertimeReportConfig(p: {
  recipient_emails: string;
  report_title: string;
  intro_text: string;
  footer_text: string;
  col_date: string;
  col_employee: string;
  col_team: string;
  col_time: string;
  col_notes: string;
}): Promise<OvertimeReportConfigRow> {
  const title = p.report_title.trim() || "Overtime report";
  await query(
    `INSERT INTO overtime_report_config (
       id, recipient_emails, report_title, intro_text, footer_text,
       col_date, col_employee, col_team, col_time, col_notes, updated_at
     )
     VALUES (1, $1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())
     ON CONFLICT (id) DO UPDATE SET
       recipient_emails = EXCLUDED.recipient_emails,
       report_title = EXCLUDED.report_title,
       intro_text = EXCLUDED.intro_text,
       footer_text = EXCLUDED.footer_text,
       col_date = EXCLUDED.col_date,
       col_employee = EXCLUDED.col_employee,
       col_team = EXCLUDED.col_team,
       col_time = EXCLUDED.col_time,
       col_notes = EXCLUDED.col_notes,
       updated_at = NOW()`,
    [
      p.recipient_emails,
      title,
      p.intro_text,
      p.footer_text,
      blankToNull(p.col_date),
      blankToNull(p.col_employee),
      blankToNull(p.col_team),
      blankToNull(p.col_time),
      blankToNull(p.col_notes),
    ],
  );
  return getOvertimeReportConfigRow();
}
