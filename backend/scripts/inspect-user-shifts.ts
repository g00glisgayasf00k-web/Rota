import "../src/loadEnv";
import { pool } from "../src/lib/db";

async function main() {
  const nameArg = process.argv.slice(2).join(" ").trim().toLowerCase();
  if (!nameArg) {
    throw new Error("Usage: npm exec tsx scripts/inspect-user-shifts.ts \"Full Name\"");
  }

  const users = await pool.query<{
    id: string;
    full_name: string;
    team_number: string | null;
    team_position: string | null;
  }>(
    `SELECT id, full_name, team_number, team_position
     FROM users
     WHERE lower(full_name) LIKE $1
     ORDER BY full_name`,
    [`%${nameArg}%`],
  );

  if (!users.rowCount) {
    console.log("No users found.");
    return;
  }

  for (const user of users.rows) {
    console.log("\nUser:", user.full_name, "|", user.id, "| team", user.team_number, "|", user.team_position);
    const shifts = await pool.query<{
      shift_date: string;
      start_time: string;
      end_time: string;
      notes: string;
    }>(
      `SELECT shift_date, start_time, end_time, notes
       FROM shifts
       WHERE user_id = $1
       ORDER BY shift_date DESC, start_time DESC
       LIMIT 20`,
      [user.id],
    );
    console.log("Recent shifts:", shifts.rows);
  }
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
