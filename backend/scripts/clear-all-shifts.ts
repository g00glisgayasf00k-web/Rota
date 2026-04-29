import "../src/loadEnv";
import { pool } from "../src/lib/db";

async function main() {
  const deleted = await pool.query<{ count: string }>(
    `WITH removed AS (
       DELETE FROM shifts
       RETURNING 1
     )
     SELECT COUNT(*)::text AS count FROM removed`,
  );
  console.log(`Deleted shifts: ${deleted.rows[0]?.count ?? "0"}`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
