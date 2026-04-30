CREATE EXTENSION IF NOT EXISTS "pgcrypto";

CREATE TABLE IF NOT EXISTS roles (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(30) UNIQUE NOT NULL
);

INSERT INTO roles (name)
VALUES ('admin'), ('manager'), ('employee')
ON CONFLICT (name) DO NOTHING;

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  full_name VARCHAR(120) NOT NULL,
  email VARCHAR(255) UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  role_id UUID NOT NULL REFERENCES roles(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS shifts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  shift_date DATE NOT NULL,
  start_time TIME NOT NULL,
  end_time TIME NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  created_by UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT valid_shift_time CHECK (end_time > start_time)
);

CREATE INDEX IF NOT EXISTS idx_shifts_user_date ON shifts (user_id, shift_date);

ALTER TABLE shifts ADD COLUMN IF NOT EXISTS overtime_report_sent_at TIMESTAMPTZ;

-- Manager/supervisor must approve OT before it is included in the Sunday weekly email
ALTER TABLE shifts ADD COLUMN IF NOT EXISTS overtime_approved_for_report BOOLEAN NOT NULL DEFAULT false;

-- Team roster (5 teams × supervisor, operator, 2 members) for noticeboard-style rota
ALTER TABLE users ADD COLUMN IF NOT EXISTS team_number SMALLINT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS team_position VARCHAR(20);
ALTER TABLE users ADD COLUMN IF NOT EXISTS phone VARCHAR(40) NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS address TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS town TEXT NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS postcode VARCHAR(20) NOT NULL DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS annual_holiday_allowance INTEGER NOT NULL DEFAULT 28;

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_team_number_range;
ALTER TABLE users ADD CONSTRAINT users_team_number_range
  CHECK (team_number IS NULL OR (team_number >= 1 AND team_number <= 5));

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_team_slot
  ON users (team_number, team_position)
  WHERE team_number IS NOT NULL AND team_position IS NOT NULL;

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_holiday_allowance_nonnegative;
ALTER TABLE users ADD CONSTRAINT users_holiday_allowance_nonnegative
  CHECK (annual_holiday_allowance >= 0);

CREATE TABLE IF NOT EXISTS holiday_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  requested_days INTEGER NOT NULL,
  reason VARCHAR(300) NOT NULL DEFAULT '',
  status VARCHAR(20) NOT NULL DEFAULT 'pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT valid_holiday_range CHECK (end_date >= start_date),
  CONSTRAINT valid_holiday_status CHECK (status IN ('pending', 'approved', 'rejected'))
);

CREATE INDEX IF NOT EXISTS idx_holiday_requests_user_created
  ON holiday_requests (user_id, created_at DESC);

ALTER TABLE holiday_requests ADD COLUMN IF NOT EXISTS approved_by UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE holiday_requests ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ;
ALTER TABLE holiday_requests ADD COLUMN IF NOT EXISTS allowance_days_deducted INTEGER;
ALTER TABLE holiday_requests ADD COLUMN IF NOT EXISTS outcome_employee_read_at TIMESTAMPTZ;
ALTER TABLE holiday_requests ADD COLUMN IF NOT EXISTS outcome_set_at TIMESTAMPTZ;

-- One-time backfill: past approved/rejected requests (no outcome_set_at) count as already read
UPDATE holiday_requests
SET outcome_employee_read_at = COALESCE(outcome_employee_read_at, NOW())
WHERE status IN ('approved', 'rejected') AND outcome_set_at IS NULL;

CREATE TABLE IF NOT EXISTS email_change_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  new_email VARCHAR(255) NOT NULL,
  note VARCHAR(500) NOT NULL DEFAULT '',
  status VARCHAR(20) NOT NULL DEFAULT 'pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT valid_email_change_status CHECK (status IN ('pending', 'approved', 'rejected'))
);

CREATE INDEX IF NOT EXISTS idx_email_change_requests_pending
  ON email_change_requests (status, created_at);

CREATE UNIQUE INDEX IF NOT EXISTS idx_email_change_one_pending_per_user
  ON email_change_requests (user_id)
  WHERE (status = 'pending');

-- Overtime weekly report: one row (id=1) for recipients and sheet text/column headers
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

-- Saved 5-week rota pattern per team (used by Admin pattern builder)
CREATE TABLE IF NOT EXISTS team_rota_patterns (
  team_number SMALLINT PRIMARY KEY,
  pattern_weeks JSONB NOT NULL,
  updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT team_rota_patterns_team_range CHECK (team_number BETWEEN 1 AND 5)
);
