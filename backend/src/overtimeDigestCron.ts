import cron from "node-cron";
import { runOvertimeDigest } from "./lib/overtimeDigest";

/** Sunday mornings 08:00 (local tz) after the rota week that ends on Saturday. */
export function startOvertimeDigestScheduler(): void {
  if (process.env.OVERTIME_DIGEST_ENABLED === "false") {
    console.log("[overtime-digest] Scheduler disabled (OVERTIME_DIGEST_ENABLED=false)");
    return;
  }
  const tz = process.env.OVERTIME_DIGEST_TZ || "Europe/London";
  const expr = process.env.OVERTIME_DIGEST_CRON || "0 8 * * 0";
  cron.schedule(
    expr,
    () => {
      void runOvertimeDigest().catch((err) => console.error("[overtime-digest]", err));
    },
    { timezone: tz },
  );
  console.log(`[overtime-digest] Scheduled: "${expr}" (${tz})`);
}
