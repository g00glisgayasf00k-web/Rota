-- Overtime rows must be approved on the rota before the Sunday 08:00 digest email includes them.
ALTER TABLE shifts ADD COLUMN IF NOT EXISTS overtime_approved_for_report BOOLEAN NOT NULL DEFAULT false;
