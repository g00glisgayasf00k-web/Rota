/**
 * Rota line: each **calendar day** needs a **day** and a **night** block. Each block needs exactly one
 * of each rota role: Supervisor, Operator, and two team-member seats (member_1, member_2). Roles are
 * **not** tied to a team number: if **any** person in the org with that roster role has the right
 * shift (day or night) on that day, the role is covered for that block.
 */

export const ROSTA_POSITION_KEYS = ["supervisor", "operator", "member_1", "member_2"] as const;
export type RostaPositionKey = (typeof ROSTA_POSITION_KEYS)[number];

export type StaffingGapKind = "vacant" | "missing_shift" | "not_on_required_shift";

export type StaffingGap = {
  date: string;
  position_key: RostaPositionKey;
  kind: StaffingGapKind;
  duty: "day" | "night";
};

export type StaffingOverstaff = {
  date: string;
  position_key: RostaPositionKey;
  duty: "day" | "night";
  /** How many people in this roster role are on the same duty block. */
  assigned_count: number;
  /** How many are above required line capacity (always >= 1). */
  excess_count: number;
};

export type RosterUserRow = {
  id: string;
  team_number: number | null;
  team_position: string | null;
};

export type ShiftRowForGap = {
  user_id: string;
  shift_date: string;
  start_time: string;
  end_time: string;
  notes: string;
};

function normalizeYmd(shiftDate: string | Date): string {
  if (typeof shiftDate === "string") return shiftDate.slice(0, 10);
  const y = shiftDate.getUTCFullYear();
  const m = String(shiftDate.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shiftDate.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function timeSlice(t: string): string {
  return String(t).trim().slice(0, 5);
}

/**
 * Postgres / drivers sometimes return `00:00` for `time` 24:00:00. For a night *head* row (start 20:00),
 * treat that as 24:00 so split-night detection matches the DB.
 */
function normalizeEndTimeForGapLogic(start: string, end: string): string {
  const st = timeSlice(start);
  const et = timeSlice(end);
  if (st === "20:00" && et === "00:00") return "24:00";
  return et;
}

/**
 * 00:00–08:00 on date D: hide from the “next morning” cell when it’s the back half of a split night
 * (Nights in notes, or 20:00–24:00/23:59 on the previous calendar day for the same person).
 */
export function isSplitNightMorningTail(
  shift: ShiftRowForGap,
  allShifts: ShiftRowForGap[],
  date: string,
): boolean {
  if (timeSlice(shift.start_time) !== "00:00" || timeSlice(shift.end_time) !== "08:00") return false;
  if (/\bNights\b/i.test(shift.notes)) return true;
  const ymd = date.slice(0, 10);
  const prev = subtractOneCalendarDayYmd(ymd);
  return allShifts.some(
    (s) =>
      s.user_id === shift.user_id &&
      normalizeYmd(s.shift_date) === prev &&
      isDbNightSplitHead(s),
  );
}

export function shiftsOnDay(shifts: ShiftRowForGap[], userId: string, date: string): ShiftRowForGap[] {
  const ymd = date.slice(0, 10);
  const dayShifts = shifts
    .filter((s) => s.user_id === userId && normalizeYmd(s.shift_date) === ymd)
    .filter((s) => !isSplitNightMorningTail(s, shifts, ymd));
  const hasNightStart = dayShifts.some((s) => isDbNightSplitHead(s));
  const hasNightEnd = dayShifts.some(
    (s) => timeSlice(s.start_time) === "00:00" && timeSlice(s.end_time) === "08:00",
  );
  if (hasNightStart && hasNightEnd) {
    const seenMergedNight = { value: false };
    return dayShifts.filter((s) => {
      const isSplitNightPart =
        isDbNightSplitHead(s) || (timeSlice(s.start_time) === "00:00" && timeSlice(s.end_time) === "08:00");
      if (!isSplitNightPart) return true;
      if (seenMergedNight.value) return false;
      seenMergedNight.value = true;
      return true;
    });
  }
  return dayShifts;
}

function addOneCalendarDayYmd(ymd: string): string {
  const [y, m, d] = ymd.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  dt.setDate(dt.getDate() + 1);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
}

function subtractOneCalendarDayYmd(ymd: string): string {
  const [y, m, d] = ymd.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  dt.setDate(dt.getDate() - 1);
  return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")}`;
}

function isDbNightSplitHead(shift: ShiftRowForGap): boolean {
  const st = timeSlice(shift.start_time);
  const et = normalizeEndTimeForGapLogic(shift.start_time, shift.end_time);
  return st === "20:00" && (et === "23:59" || et === "24:00");
}

export function eachYmdInRangeInclusive(from: string, to: string): string[] {
  const out: string[] = [];
  let d = from.slice(0, 10);
  const end = to.slice(0, 10);
  for (let guard = 0; guard < 400 && d <= end; guard++) {
    out.push(d);
    if (d === end) break;
    d = addOneCalendarDayYmd(d);
  }
  return out;
}

type CellKind = "vacant" | "rd" | "training" | "leave" | "cover" | "day" | "night" | "other";

/**
 * For a new / edited row, whether it would count against the org-wide **day** or **night** rota line
 * (or neither — rest day, leave, etc.).
 */
export function proposedRotaLineDutyImpact(shift: ShiftRowForGap): "day" | "night" | "none" {
  const k = classifyShift(shift);
  if (k === "night") return "night";
  /**
   * "Cover" placeholders must not satisfy rota-line staffing.
   * They represent an unfilled spot pending assignment.
   */
  if (k === "day" || k === "training" || k === "other") return "day";
  return "none";
}

function classifyShift(shift: ShiftRowForGap | undefined): CellKind {
  if (!shift) return "vacant";
  const n = shift.notes.toUpperCase();
  if (/(\bRD\b|REST\s*DAY)/i.test(shift.notes)) return "rd";
  if (n.includes("TRAIN")) return "training";
  if (n.includes("LEAVE")) return "leave";
  if (n.includes("COVER")) return "cover";
  if (n.includes("HOLIDAY") && n.includes("APPROVED")) return "leave";
  const st = shift.start_time.slice(0, 5);
  const et = normalizeEndTimeForGapLogic(shift.start_time, shift.end_time);
  /** Aligned with TeamRotaGrid + typical 08:00–20:00 “Day” block. */
  if (st >= "08:00" && st <= "10:00" && et >= "19:00") return "day";
  if (st >= "08:00" && st < "20:00" && et > st && !n.includes("NIGHT") && n.includes("DAY")) {
    return "day";
  }
  if (st >= "19:00" || st >= "20:00") return "night";
  if (n.includes("NIGHT") || (n.includes("20:00") && n.includes("08:00"))) return "night";
  return "other";
}

function hasDayDutyCoverage(shifts: ShiftRowForGap[], userId: string, date: string): boolean {
  for (const s of shiftsOnDay(shifts, userId, date)) {
    const k = classifyShift(s);
    if (k === "day" || k === "training" || k === "other") return true;
  }
  return false;
}

function hasNightDutyCoverage(shifts: ShiftRowForGap[], userId: string, date: string): boolean {
  for (const s of shiftsOnDay(shifts, userId, date)) {
    if (classifyShift(s) === "night") return true;
  }
  return false;
}

function usersWithRostaPosition(users: RosterUserRow[], key: RostaPositionKey): RosterUserRow[] {
  const w = key.toLowerCase();
  return users.filter((u) => (u.team_position ?? "").toString().trim().toLowerCase() === w);
}

/**
 * @returns a gap to record, or `null` when at least one person in that org-wide role has the right duty.
 */
function roleLineGapToEmit(
  people: RosterUserRow[],
  duty: "day" | "night",
  shifts: ShiftRowForGap[],
  date: string,
): StaffingGapKind | null {
  if (people.length === 0) return "vacant";
  const covered = people.some((u) =>
    duty === "day" ? hasDayDutyCoverage(shifts, u.id, date) : hasNightDutyCoverage(shifts, u.id, date),
  );
  if (covered) return null;
  const anyShift = people.some((u) => shiftsOnDay(shifts, u.id, date).length > 0);
  if (!anyShift) return "missing_shift";
  return "not_on_required_shift";
}

export function rosterPositionLabel(positionKey: RostaPositionKey | string): string {
  switch (positionKey) {
    case "supervisor":
      return "Supervisor";
    case "operator":
      return "Operator";
    case "member_1":
      return "Team member 1";
    case "member_2":
      return "Team member 2";
    default:
      return String(positionKey);
  }
}

/**
 * Gaps for the **whole** rota line (no per-team on-duty). Day and night each need one of each
 * supervisor, operator, member_1, member_2 in the org with the matching shift.
 */
export function listRotaLineRoleGaps(
  users: RosterUserRow[],
  shifts: ShiftRowForGap[],
  fromYmd: string,
  toYmd: string,
): StaffingGap[] {
  const days = eachYmdInRangeInclusive(fromYmd, toYmd);
  const out: StaffingGap[] = [];
  for (const date of days) {
    for (const key of ROSTA_POSITION_KEYS) {
      const people = usersWithRostaPosition(users, key);
      for (const duty of (["day", "night"] as const)) {
        const kind = roleLineGapToEmit(people, duty, shifts, date);
        if (kind) out.push({ date, position_key: key, kind, duty });
      }
    }
  }
  const posIdx = (k: RostaPositionKey) => ROSTA_POSITION_KEYS.indexOf(k);
  out.sort(
    (a, b) =>
      a.date.localeCompare(b.date) ||
      (a.duty === b.duty ? 0 : a.duty === "day" ? -1 : 1) ||
      posIdx(a.position_key) - posIdx(b.position_key),
  );
  return out;
}

/**
 * Overstaff for the same org-wide rota line: each duty block needs exactly one person for each role.
 * Emit an item when more than one person in the same role is on the same day/night block.
 */
export function listRotaLineRoleOverstaff(
  users: RosterUserRow[],
  shifts: ShiftRowForGap[],
  fromYmd: string,
  toYmd: string,
): StaffingOverstaff[] {
  const days = eachYmdInRangeInclusive(fromYmd, toYmd);
  const out: StaffingOverstaff[] = [];
  for (const date of days) {
    for (const key of ROSTA_POSITION_KEYS) {
      const people = usersWithRostaPosition(users, key);
      for (const duty of (["day", "night"] as const)) {
        const assignedCount = people.filter((u) =>
          duty === "day" ? hasDayDutyCoverage(shifts, u.id, date) : hasNightDutyCoverage(shifts, u.id, date),
        ).length;
        if (assignedCount > 1) {
          out.push({
            date,
            position_key: key,
            duty,
            assigned_count: assignedCount,
            excess_count: assignedCount - 1,
          });
        }
      }
    }
  }
  const posIdx = (k: RostaPositionKey) => ROSTA_POSITION_KEYS.indexOf(k);
  out.sort(
    (a, b) =>
      a.date.localeCompare(b.date) ||
      (a.duty === b.duty ? 0 : a.duty === "day" ? -1 : 1) ||
      posIdx(a.position_key) - posIdx(b.position_key),
  );
  return out;
}

const ROSTA_KEY_SET = new Set<string>(ROSTA_POSITION_KEYS);

/**
 * Strips the same shift rows a same-day `clearNuclearDayReplace` would delete, so a “proposed” row can be
 * evaluated against the calendar day the user is about to get.
 */
export function filterOutNuclearClearedShifts(
  all: ShiftRowForGap[],
  userId: string,
  shiftDateYmd: string,
): ShiftRowForGap[] {
  const ymd = shiftDateYmd.slice(0, 10);
  const next = addOneCalendarDayYmd(ymd);
  const prev = subtractOneCalendarDayYmd(ymd);
  const toRemove = new Set<ShiftRowForGap>();
  for (const s of all) {
    if (s.user_id !== userId) continue;
    const d = normalizeYmd(s.shift_date);
    if (d === ymd) toRemove.add(s);
  }
  for (const s of all) {
    if (s.user_id !== userId) continue;
    const d = normalizeYmd(s.shift_date);
    if (d === next && timeSlice(s.start_time) === "00:00" && timeSlice(s.end_time) === "08:00") toRemove.add(s);
  }
  const has00To08OnYmd = all.some(
    (s) =>
      s.user_id === userId &&
      normalizeYmd(s.shift_date) === ymd &&
      timeSlice(s.start_time) === "00:00" &&
      timeSlice(s.end_time) === "08:00",
  );
  if (has00To08OnYmd) {
    for (const s of all) {
      if (s.user_id !== userId) continue;
      if (normalizeYmd(s.shift_date) === prev && isDbNightSplitHead(s)) toRemove.add(s);
    }
  }
  return all.filter((s) => !toRemove.has(s));
}

/**
 * `true` when the proposed same-day work shift would add cover that the rota line already has for this
 * person’s roster role (and `confirm` should be requested). Skipped by the route when the shift is overnight.
 */
/**
 * @param positionByUserId — from DB for every `user_id` in `allShifts` plus the assignee. Used so team-member
 *   headcount does not miss people who are absent from a filtered roster list.
 */
export function shouldWarnRotaOverstaff(
  users: RosterUserRow[],
  allShifts: ShiftRowForGap[],
  userId: string,
  targetDateYmd: string,
  proposed: Pick<ShiftRowForGap, "start_time" | "end_time" | "notes">,
  stripUserDatePairs: { userId: string; dateYmd: string }[],
  positionByUserId: ReadonlyMap<string, string | null | undefined>,
): boolean {
  const ymd = targetDateYmd.slice(0, 10);
  const synthetic: ShiftRowForGap = {
    user_id: userId,
    shift_date: ymd,
    start_time: proposed.start_time,
    end_time: proposed.end_time,
    notes: proposed.notes ?? "",
  };
  const impact = proposedRotaLineDutyImpact(synthetic);
  if (impact === "none") return false;

  const pos = (positionByUserId.get(userId) ?? users.find((x) => x.id === userId)?.team_position ?? "")
    .toString()
    .trim()
    .toLowerCase();
  if (!pos || !ROSTA_KEY_SET.has(pos)) return false;
  const key = pos as RostaPositionKey;
  const people = usersWithRostaPosition(users, key);

  let baseline = allShifts;
  const seen = new Set<string>();
  for (const p of stripUserDatePairs) {
    const uu = p.userId;
    const dd = p.dateYmd.slice(0, 10);
    const sig = `${uu}|${dd}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    baseline = filterOutNuclearClearedShifts(baseline, uu, dd);
  }

  /**
   * At most two **people** in `member_1` / `member_2` seats (any team) on the same day or night block. Count
   * comes from who actually has shifts in `baseline` + their DB `team_position`, not from a roster list.
   */
  if (key === "member_1" || key === "member_2") {
    const teamBodies = countRotaTeamMemberBodiesOnBlock(baseline, ymd, impact, positionByUserId);
    if (teamBodies >= 2) {
      return true;
    }
  }

  const kind = roleLineGapToEmit(people, impact, baseline, ymd);
  return kind === null;
}

/** Count distinct users in `baseline` with member_1 / member_2 in DB and on the given day/night block. */
function countRotaTeamMemberBodiesOnBlock(
  shifts: ShiftRowForGap[],
  date: string,
  duty: "day" | "night",
  positionByUserId: ReadonlyMap<string, string | null | undefined>,
): number {
  let c = 0;
  for (const uid of new Set(shifts.map((s) => s.user_id))) {
    const p = (positionByUserId.get(uid) ?? "").toString().trim().toLowerCase();
    if (p !== "member_1" && p !== "member_2") continue;
    const on =
      duty === "day" ? hasDayDutyCoverage(shifts, uid, date) : hasNightDutyCoverage(shifts, uid, date);
    if (on) c += 1;
  }
  return c;
}
