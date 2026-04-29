/**
 * Reset a user's password (bcrypt, same as /auth/login).
 *
 * Usage (from backend folder):
 *   npx tsx scripts/set-user-password.ts <email> <newPassword>
 *
 * Optional: only update if the user is a team supervisor
 *   npx tsx scripts/set-user-password.ts <email> <newPassword> --supervisor-only
 */
import "../src/loadEnv";
import bcrypt from "bcryptjs";
import { pool } from "../src/lib/db";

async function main() {
  const args = process.argv.slice(2).filter((a) => a !== "--supervisor-only");
  const supervisorOnly = process.argv.includes("--supervisor-only");
  const email = args[0];
  const password = args[1];

  if (!email || !password) {
    console.error("Usage: npx tsx scripts/set-user-password.ts <email> <newPassword> [--supervisor-only]");
    process.exit(1);
  }
  if (password.length < 8) {
    console.error("Password must be at least 8 characters (same rule as registration).");
    process.exit(1);
  }

  const hash = await bcrypt.hash(password, 10);
  const sql = supervisorOnly
    ? `UPDATE users
       SET password_hash = $1
       WHERE LOWER(email) = LOWER($2) AND team_position = 'supervisor'
       RETURNING id, full_name, email, team_position`
    : `UPDATE users
       SET password_hash = $1
       WHERE LOWER(email) = LOWER($2)
       RETURNING id, full_name, email, team_position`;

  const r = await pool.query<{ id: string; full_name: string; email: string; team_position: string | null }>(sql, [
    hash,
    email,
  ]);

  if (r.rowCount === 0) {
    console.error(
      supervisorOnly
        ? "No supervisor found with that email (check team_position = 'supervisor')."
        : "No user found with that email.",
    );
    process.exit(1);
  }

  console.log("Password updated for:", r.rows[0]);
  await pool.end();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
