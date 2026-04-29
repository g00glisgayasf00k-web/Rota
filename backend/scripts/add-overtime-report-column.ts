/**
 * Adds shifts.overtime_report_sent_at if missing (fixes GET /shifts after deploy).
 * Run: npx tsx scripts/add-overtime-report-column.ts
 */
import "../src/loadEnv";
import { pool } from "../src/lib/db";

async function main() {
  await pool.query(
    `ALTER TABLE shifts ADD COLUMN IF NOT EXISTS overtime_report_sent_at TIMESTAMPTZ`,
  );
  console.log("Column overtime_report_sent_at is present on shifts.");
  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
