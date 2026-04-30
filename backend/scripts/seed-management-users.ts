import "../src/loadEnv";
import bcrypt from "bcryptjs";
import { pool } from "../src/lib/db";

type SeedUser = {
  fullName: string;
  email: string;
  roleName: "manager" | "employee";
  teamNumber: number | null;
  teamPosition: "supervisor" | null;
};

const manager: SeedUser = {
  fullName: "Malcolm Metcalf",
  email: "malcolm.metcalf@deutschebahn.com",
  roleName: "manager",
  teamNumber: null,
  teamPosition: null,
};

const supervisors: SeedUser[] = [
  { fullName: "Rory Roberts", email: "rory.roberts@deutschebahn.com", roleName: "employee", teamNumber: 1, teamPosition: "supervisor" },
  { fullName: "Jamie Edwards", email: "jamie.edwards@deutschebahn.com", roleName: "employee", teamNumber: 2, teamPosition: "supervisor" },
  { fullName: "Jo Javkson", email: "jo.javkson@deutschebahn.com", roleName: "employee", teamNumber: 3, teamPosition: "supervisor" },
  { fullName: "Tom Merrin", email: "tom.merrin@deutschebahn.com", roleName: "employee", teamNumber: 4, teamPosition: "supervisor" },
  { fullName: "Matt Perrins", email: "matt.perrins@deutschebahn.com", roleName: "employee", teamNumber: 5, teamPosition: "supervisor" },
];

async function roleIdByName(name: "manager" | "employee") {
  const r = await pool.query<{ id: string }>("SELECT id FROM roles WHERE name = $1 LIMIT 1", [name]);
  if (!r.rowCount) {
    throw new Error(`Missing role '${name}' in roles table`);
  }
  return r.rows[0].id;
}

async function upsertUser(user: SeedUser, passwordHash: string) {
  const roleId = await roleIdByName(user.roleName);
  if (user.teamNumber != null && user.teamPosition != null) {
    await pool.query(
      `UPDATE users
       SET team_number = NULL, team_position = NULL
       WHERE team_number = $1 AND team_position = $2 AND LOWER(email) <> LOWER($3)`,
      [user.teamNumber, user.teamPosition, user.email],
    );
  }
  const result = await pool.query<{
    id: string;
    full_name: string;
    email: string;
    role_name: string;
    team_number: number | null;
    team_position: string | null;
  }>(
    `INSERT INTO users (full_name, email, password_hash, role_id, team_number, team_position)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (email) DO UPDATE
       SET full_name = EXCLUDED.full_name,
           password_hash = EXCLUDED.password_hash,
           role_id = EXCLUDED.role_id,
           team_number = EXCLUDED.team_number,
           team_position = EXCLUDED.team_position
     RETURNING id, full_name, email,
       (SELECT name FROM roles WHERE id = users.role_id) AS role_name,
       team_number, team_position`,
    [user.fullName, user.email.toLowerCase(), passwordHash, roleId, user.teamNumber, user.teamPosition],
  );
  return result.rows[0];
}

async function main() {
  const password = process.argv[2];
  if (!password || password.length < 8) {
    console.error("Usage: npx tsx scripts/seed-management-users.ts <password(min 8 chars)>");
    process.exit(1);
  }

  const hash = await bcrypt.hash(password, 10);
  const seeded = [];
  seeded.push(await upsertUser(manager, hash));
  for (const supervisor of supervisors) {
    seeded.push(await upsertUser(supervisor, hash));
  }

  console.log("Seeded/updated hierarchy users:");
  console.table(
    seeded.map((u) => ({
      full_name: u.full_name,
      email: u.email,
      role_name: u.role_name,
      team_number: u.team_number ?? "",
      team_position: u.team_position ?? "",
    })),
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
