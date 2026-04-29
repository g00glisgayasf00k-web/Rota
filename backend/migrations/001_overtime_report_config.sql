-- Run once if your database predates the overtime report settings (Admin → Overtime).
-- The API also runs this on startup; use this in Supabase SQL Editor if you need to fix the DB manually.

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
);

INSERT INTO overtime_report_config (id)
  SELECT 1
  WHERE NOT EXISTS (SELECT 1 FROM overtime_report_config WHERE id = 1);
