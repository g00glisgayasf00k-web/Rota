/**
 * One-off: remove next-day 00:00–08:00 "Nights" tails from the old two-row model,
 * and merge 20:00–23:59 first halves into single 20:00–08:00 rows.
 *
 * Run: npx tsx scripts/cleanup-legacy-night-split-rows.ts
 */
import "../src/loadEnv";
import { pool } from "../src/lib/db";

async function main() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const del = await client.query(
      `DELETE FROM shifts s
       WHERE s.start_time = '00:00'::time
         AND s.end_time = '08:00'::time
         AND s.notes ILIKE '%Nights%'
         AND EXISTS (
           SELECT 1
           FROM shifts p
           WHERE p.user_id = s.user_id
             AND p.shift_date = s.shift_date - interval '1 day'
             AND p.start_time = '20:00'::time
             AND (p.end_time = '23:59'::time OR p.end_time = '08:00'::time)
         )`,
    );

    const upd = await client.query(
      `UPDATE shifts
       SET end_time = '08:00'::time
       WHERE start_time = '20:00'::time
         AND end_time = '23:59'::time
         AND notes ILIKE '%Nights%'`,
    );

    await client.query("COMMIT");
    console.log(
      `Cleanup done: deleted ${del.rowCount ?? 0} split tail row(s), updated ${upd.rowCount ?? 0} night row(s) to 20:00–08:00.`,
    );
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
