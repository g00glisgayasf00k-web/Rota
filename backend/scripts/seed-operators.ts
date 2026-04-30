import "../src/loadEnv";
import bcrypt from "bcryptjs";
import { pool } from "../src/lib/db";

type OperatorSeed = {
  fullName: string;
  email: string;
  teamNumber: number;
};

const operators: OperatorSeed[] = [
  { fullName: "Jack Robinson", email: "jack.robinson@deutschebahn.com", teamNumber: 1 },
  { fullName: "Nikka Baker", email: "nikka.baker@deutschebahn.com", teamNumber: 2 },
  { fullName: "Sam Lang", email: "sam.lang@deutschebahn.com", teamNumber: 3 },
  { fullName: "Keiran Coulby", email: "keiran.coulby@deutschebahn.com", teamNumber: 4 },
  { fullName: "Chris Walker", email: "chris.walker@deutschebahn.com", teamNumber: 5 },
];

async function main() {
  const password = process.argv[2];
  if (!password || password.length < 8) {
    console.error("Usage: npx tsx scripts/seed-operators.ts <password(min 8 chars)>");
    process.exit(1);
  }

  const employeeRole = await pool.query<{ id: string }>(
    "SELECT id FROM roles WHERE name = 'employee' LIMIT 1",
  );
  if (!employeeRole.rowCount) {
    throw new Error("Missing employee role");
  }
  const employeeRoleId = employeeRole.rows[0].id;
  const hash = await bcrypt.hash(password, 10);

  const seeded: Array<{
    full_name: string;
    email: string;
    role_name: string;
    team_number: number | null;
    team_position: string | null;
  }> = [];

  for (const op of operators) {
    await pool.query(
      `UPDATE users
       SET team_number = NULL, team_position = NULL
       WHERE team_number = $1 AND team_position = 'operator' AND LOWER(email) <> LOWER($2)`,
      [op.teamNumber, op.email],
    );
    const result = await pool.query<{
      full_name: string;
      email: string;
      role_name: string;
      team_number: number | null;
      team_position: string | null;
    }>(
      `INSERT INTO users (full_name, email, password_hash, role_id, team_number, team_position)
       VALUES ($1, $2, $3, $4, $5, 'operator')
       ON CONFLICT (email) DO UPDATE
         SET full_name = EXCLUDED.full_name,
             password_hash = EXCLUDED.password_hash,
             role_id = EXCLUDED.role_id,
             team_number = EXCLUDED.team_number,
             team_position = EXCLUDED.team_position
       RETURNING full_name, email,
         (SELECT name FROM roles WHERE id = users.role_id) AS role_name,
         team_number, team_position`,
      [op.fullName, op.email.toLowerCase(), hash, employeeRoleId, op.teamNumber],
    );
    seeded.push(result.rows[0]);
  }

  console.log("Seeded/updated operators:");
  console.table(seeded);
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
