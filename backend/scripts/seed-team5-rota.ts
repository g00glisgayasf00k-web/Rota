import "../src/loadEnv";
import { pool } from "../src/lib/db";

type ShiftLabel = "rest_day" | "day" | "night" | "cover";

const START_DATE = "2026-04-12";
const DAYS_TO_GENERATE = 365;

// Sunday -> Saturday for each rota week
const FIVE_WEEK_PATTERN: ShiftLabel[][] = [
  ["rest_day", "rest_day", "rest_day", "night", "night", "night", "night"],
  ["rest_day", "rest_day", "rest_day", "day", "day", "day", "day"],
  ["cover", "cover", "cover", "cover", "cover", "cover", "cover"],
  ["day", "day", "day", "rest_day", "rest_day", "rest_day", "rest_day"],
  ["night", "night", "night", "rest_day", "rest_day", "rest_day", "rest_day"],
];

function toISO(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function addDays(date: Date, days: number): Date {
  const next = new Date(date);
  next.setUTCDate(next.getUTCDate() + days);
  return next;
}

async function insertShiftIfMissing(
  userId: string,
  shiftDate: string,
  startTime: string,
  endTime: string,
  notes: string,
) {
  await pool.query(
    `INSERT INTO shifts (user_id, shift_date, start_time, end_time, notes, created_by)
     SELECT $1, $2, $3, $4, $5, NULL
     WHERE NOT EXISTS (
       SELECT 1
       FROM shifts
       WHERE user_id = $1
         AND shift_date = $2::date
         AND start_time = $3::time
         AND end_time = $4::time
     )`,
    [userId, shiftDate, startTime, endTime, notes],
  );
}

async function main() {
  const teamUsers = await pool.query<{ id: string; full_name: string; team_position: string | null }>(
    `SELECT id, full_name, team_position
     FROM users
     WHERE team_number = 5
       AND team_position IS NOT NULL
     ORDER BY team_position, full_name`,
  );

  if (!teamUsers.rowCount) {
    console.log("No assigned Team 5 users found. Nothing to seed.");
    return;
  }

  const start = new Date(`${START_DATE}T00:00:00Z`);
  let insertsAttempted = 0;

  for (const user of teamUsers.rows) {
    for (let dayOffset = 0; dayOffset < DAYS_TO_GENERATE; dayOffset += 1) {
      const current = addDays(start, dayOffset);
      const weekIndex = Math.floor(dayOffset / 7) % FIVE_WEEK_PATTERN.length;
      const dayInWeek = dayOffset % 7;
      const label = FIVE_WEEK_PATTERN[weekIndex][dayInWeek];
      const shiftDate = toISO(current);

      if (label === "rest_day") {
        await insertShiftIfMissing(user.id, shiftDate, "08:00", "20:00", "Rest Day");
        insertsAttempted += 1;
        continue;
      }

      if (label === "day") {
        await insertShiftIfMissing(user.id, shiftDate, "08:00", "20:00", "Day");
        insertsAttempted += 1;
        continue;
      }

      if (label === "cover") {
        await insertShiftIfMissing(user.id, shiftDate, "08:00", "20:00", "Cover");
        insertsAttempted += 1;
        continue;
      }

      // One row per night: 20:00–08:00 on the shift start date.
      await insertShiftIfMissing(user.id, shiftDate, "20:00", "08:00", "Nights");
      insertsAttempted += 1;
    }
  }

  console.log(
    `Seed complete for Team 5. Users: ${teamUsers.rowCount}, attempted inserts: ${insertsAttempted}, start: ${START_DATE}, days: ${DAYS_TO_GENERATE}.`,
  );
}

main()
  .catch((err) => {
    console.error(err);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
