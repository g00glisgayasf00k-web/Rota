import "../src/loadEnv";
import { pool } from "../src/lib/db";

async function main() {
  const result = await pool.query<{ count: string }>("SELECT COUNT(*)::text AS count FROM shifts");
  console.log(`Current shifts: ${result.rows[0]?.count ?? "0"}`);
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
