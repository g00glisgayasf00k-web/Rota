import "../src/loadEnv";
import { pool } from "../src/lib/db";

async function main() {
  const email = process.argv[2]?.trim();
  if (!email) {
    console.error("Usage: npx tsx scripts/delete-user-by-email.ts <email>");
    process.exit(1);
  }

  const client = await pool.connect();
  let result: { rowCount: number | null; rows: { id: string; email: string; full_name: string }[] };
  try {
    await client.query("BEGIN");
    const target = await client.query<{ id: string }>(
      "SELECT id FROM users WHERE LOWER(email) = LOWER($1) LIMIT 1",
      [email],
    );
    if (!target.rowCount) {
      result = { rowCount: 0, rows: [] };
    } else {
      const userId = target.rows[0].id;
      await client.query("UPDATE shifts SET created_by = NULL WHERE created_by = $1", [userId]);
      result = await client.query<{ id: string; email: string; full_name: string }>(
        "DELETE FROM users WHERE id = $1 RETURNING id, email, full_name",
        [userId],
      );
    }
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }

  console.log(
    JSON.stringify(
      { deleted: result.rowCount ?? 0, rows: result.rows },
      null,
      2,
    ),
  );
  await pool.end();
}

main().catch(async (err) => {
  console.error(err);
  try {
    await pool.end();
  } catch {
    // ignore
  }
  process.exit(1);
});
