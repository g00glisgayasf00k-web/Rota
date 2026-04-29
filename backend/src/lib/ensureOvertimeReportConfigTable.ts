import { pool } from "./db";

/** Creates overtime_report_config for DBs that were provisioned before this table was added. Idempotent. */
export async function ensureOvertimeReportConfigTable(): Promise<void> {
  if (!process.env.DATABASE_URL?.trim()) return;

  await pool.query(`
    CREATE TABLE IF NOT EXISTS overtime_report_config (
      id SMALLINT PRIMARY KEY,
      recipient_emails TEXT NOT NULL DEFAULT '',
      report_title TEXT NOT NULL DEFAULT 'Overtime report',
      intro_text TEXT NOT NULL DEFAULT '',
      footer_text TEXT NOT NULL DEFAULT '',
      col_date TEXT,
      col_employee TEXT,
      col_team TEXT,
      col_time TEXT,
      col_notes TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      CONSTRAINT overtime_report_config_singleton CHECK (id = 1)
    )`);

  await pool.query(`
    INSERT INTO overtime_report_config (id)
    SELECT 1
    WHERE NOT EXISTS (SELECT 1 FROM overtime_report_config WHERE id = 1)`);
}

/** OT rows need explicit approval before the Sunday digest includes them. */
export async function ensureShiftOvertimeApprovalColumn(): Promise<void> {
  if (!process.env.DATABASE_URL?.trim()) return;
  await pool.query(
    `ALTER TABLE shifts ADD COLUMN IF NOT EXISTS overtime_approved_for_report BOOLEAN NOT NULL DEFAULT false`,
  );
}
