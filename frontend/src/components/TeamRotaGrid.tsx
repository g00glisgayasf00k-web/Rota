"use client";

import { WEEKDAY_LABELS, addCalendarDaysYmd, addDays, isoDateOnlyString, toLocalISODate } from "@/lib/rotaDates";

export type RosterUser = {
  id: string;
  full_name: string;
  team_number: number | null;
  team_position: "supervisor" | "operator" | "member_1" | "member_2" | null;
  phone: string | null;
};

export type ShiftRow = {
  id: string;
  user_id: string;
  full_name: string;
  shift_date: string;
  start_time: string;
  end_time: string;
  notes: string;
  /** Set after weekly overtime email to managers has included this shift. */
  overtime_report_sent_at?: string | null;
  /** Set when a manager/supervisor approves this shift for the Sunday report. */
  overtime_approved_for_report?: boolean;
  /** When the row was created (e.g. approved holiday: align with approver). */
  created_at?: string;
  /** Person who created the row (for approved holiday: the approver’s display name or email). */
  approver_name?: string | null;
};

const POSITION_ROWS: { key: NonNullable<RosterUser["team_position"]>; label: string }[] = [
  { key: "supervisor", label: "Supervisor" },
  { key: "operator", label: "Operator" },
  { key: "member_1", label: "Team member" },
  { key: "member_2", label: "Team member" },
];

type CellKind = "vacant" | "rd" | "training" | "leave" | "cover" | "day" | "night" | "other";

function classifyShift(shift: ShiftRow | undefined): CellKind {
  if (!shift) return "vacant";
  const n = shift.notes.toUpperCase();
  if (/(\bRD\b|REST\s*DAY)/i.test(shift.notes)) return "rd";
  if (n.includes("TRAIN")) return "training";
  if (n.includes("LEAVE")) return "leave";
  if (n.includes("COVER")) return "cover";
  /** Backend stores approved time off as 08:00–20:00; treat as time off, not a working "Day" cell. */
  if (n.includes("HOLIDAY") && n.includes("APPROVED")) return "leave";

  const st = shift.start_time.slice(0, 5);
  const et = shift.end_time.slice(0, 5);
  if (st >= "08:00" && st <= "10:00" && et >= "19:00") return "day";
  if (st >= "19:00" || st >= "20:00") return "night";
  if (n.includes("NIGHT") || (n.includes("20:00") && n.includes("08:00"))) return "night";
  return "other";
}

function cellClass(kind: CellKind): string {
  switch (kind) {
    case "vacant":
      return "bg-white text-gray-500";
    case "rd":
      return "bg-slate-200 text-gray-900";
    case "training":
      return "bg-red-200 text-gray-900";
    case "leave":
      return "bg-amber-100 text-gray-900 border border-dashed border-amber-600";
    case "cover":
      return "bg-cyan-100 text-gray-900";
    case "day":
      return "bg-yellow-200 text-gray-900";
    case "night":
      return "bg-sky-200 text-gray-900";
    default:
      return "bg-lime-50 text-gray-900";
  }
}

/** e.g. "Approved by Matt Perrins on 24/04/2026, 20:21" for system-approved holiday rows. */
function formatApprovedHolidayAttribution(shift: ShiftRow): string | null {
  if (!/approved\s*holiday/i.test(shift.notes)) return null;
  const name = (shift.approver_name || "").trim();
  if (!name && !shift.created_at) return null;
  if (!shift.created_at) {
    return name ? `Approved by ${name}` : null;
  }
  const d = new Date(shift.created_at);
  if (Number.isNaN(d.getTime())) {
    return name ? `Approved by ${name}` : null;
  }
  const dateStr = d.toLocaleDateString("en-GB", { day: "2-digit", month: "2-digit", year: "numeric" });
  const timeStr = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false });
  if (!name) {
    return `Approved on ${dateStr}, ${timeStr}`;
  }
  return `Approved by ${name} on ${dateStr}, ${timeStr}`;
}

function formatShiftText(shift: ShiftRow | undefined): string {
  if (!shift) return "—";
  if (/approved\s*holiday/i.test(shift.notes)) return "Holiday";
  const kind = classifyShift(shift);
  if (kind === "rd") return "Rest Day";
  if (kind === "day") return "Day";
  if (kind === "night") return "Nights";
  if (kind === "cover") return "Cover";
  const note = shift.notes.trim();
  if (note) return note;
  return formatShiftTimeRange(shift);
}

const CANONICAL_NIGHT_RANGE = "20:00 – 08:00";

function formatShiftTimeRange(shift: ShiftRow): string {
  return `${shift.start_time.slice(0, 5)} – ${shift.end_time.slice(0, 5)}`;
}

/** Nights are always 8pm–8am in the UI (single row 20:00–08:00, or legacy split rows). */
export function formatShiftTimeRangeForDisplay(shift: ShiftRow): string {
  if (classifyShift(shift) === "night") return CANONICAL_NIGHT_RANGE;
  return formatShiftTimeRange(shift);
}

function timeParts(shift: ShiftRow): [string, string] {
  return [shift.start_time.slice(0, 5), shift.end_time.slice(0, 5)];
}

function isStandardDayWindow(shift: ShiftRow): boolean {
  const [st, et] = timeParts(shift);
  return st === "08:00" && et === "20:00";
}

/** Whole night or split overnight rows used for 20:00→08:00. */
function isStandardOvernightSegment(shift: ShiftRow): boolean {
  const [st, et] = timeParts(shift);
  return (
    (st === "20:00" && (et === "23:59" || et === "24:00")) ||
    (st === "00:00" && et === "08:00") ||
    (st === "20:00" && et === "08:00")
  );
}

function isNightSplitHeadRow(shift: ShiftRow): boolean {
  const [st, et] = timeParts(shift);
  const end = st === "20:00" && et === "00:00" ? "24:00" : et;
  return st === "20:00" && (end === "23:59" || end === "24:00");
}

function isRestDayNotes(shift: ShiftRow): boolean {
  return /(\bRD\b|REST\s*DAY)/i.test(shift.notes);
}

/** Labels saved from quick-add (e.g. "Day · Overtime · On-call"). */
function isOvertimeInNotes(notes: string | undefined): boolean {
  if (!notes) return false;
  return /overtime/i.test(notes);
}

function overtimeOnCallBadges(shift: ShiftRow): string {
  const parts: string[] = [];
  if (isOvertimeInNotes(shift.notes)) parts.push("Overtime");
  if (/\bOn-call\b/i.test(shift.notes)) parts.push("On-call");
  return parts.join(" · ");
}

/**
 * Rest-day placeholders hide subtitle times. Cover is label-only (no times under the title).
 * Overtime/on-call shifts still show times under the badges.
 */
function shouldHideSubtitleTimes(shift: ShiftRow): boolean {
  if (classifyShift(shift) === "cover") return true;
  if (isRestDayNotes(shift) && isStandardDayWindow(shift)) return true;
  if (classifyShift(shift) === "leave" && isStandardDayWindow(shift) && /approved\s*holiday/i.test(shift.notes))
    return true;
  return false;
}

/** Avoid a second line when the title is already only the time range, or when times are intentionally hidden. */
function showTimesUnderTitle(shift: ShiftRow): boolean {
  if (formatShiftText(shift) === formatShiftTimeRange(shift)) return false;
  if (shouldHideSubtitleTimes(shift)) return false;
  return true;
}

function formatDateMonthLabel(date: Date): string {
  const day = date.getDate().toString().padStart(2, "0");
  const month = date.toLocaleString("en-GB", { month: "long" });
  return `${day} - ${month}`;
}

type TeamRotaGridProps = {
  weekStart: Date;
  users: RosterUser[];
  shifts: ShiftRow[];
  /** If set, only this team block is shown (employee view). */
  teamFilter: number | null;
  readOnlyDrag: boolean;
  draggingShift: ShiftRow | null;
  onDragStart: (shift: ShiftRow) => void;
  onDragEnd: () => void;
  onDropOnCell: (date: string, rowUserId: string | null) => void;
  /** Manager or roster supervisor: click empty area of a cell to add a shift. */
  canQuickAdd: boolean;
  onCellAddClick: (userId: string, fullName: string, date: string) => void;
  onShiftClick: (shift: ShiftRow) => void;
  /** Click name cell to open roster picker (manager / team supervisor). */
  canAssignRosterNames: boolean;
  /** Managers: "all". Supervisors: team id(s) they may edit (from DB-synced roster). */
  rosterEditableTeams: "all" | number[];
  onRosterNameClick: (
    teamNumber: number,
    position: NonNullable<RosterUser["team_position"]>,
    roleLabel: string,
  ) => void;
  /** Approve an overtime-tagged shift for the weekly email (manager or team supervisor). */
  canApproveOvertime?: boolean;
  onApproveOvertime?: (shift: ShiftRow) => void;
  /** Supervisors/managers: one compact row of org-wide day/night line gaps (columns align with teams below). */
  showRotaLineGapsRow?: boolean;
  rotaLineGapsForWeek?: RotaLineGap[];
  rotaLineOverstaffForWeek?: RotaLineOverstaff[];
};

export type RotaLineGap = {
  date: string;
  position_key: string;
  position_label: string;
  kind: "vacant" | "missing_shift" | "not_on_required_shift";
  duty: "day" | "night";
};

export type RotaLineOverstaff = {
  date: string;
  position_key: string;
  position_label: string;
  duty: "day" | "night";
  assigned_count: number;
  excess_count: number;
};

function rotaLineGapTitle(g: RotaLineGap): string {
  const block = g.duty === "day" ? "Day" : "Night";
  const reason =
    g.kind === "vacant"
      ? "No one in this roster role"
      : g.kind === "missing_shift"
        ? "No shift on this day"
        : "Not on a day or night block shift for this day";
  return `${block} — ${g.position_label}: ${reason}`;
}

function rotaLineGapText(g: RotaLineGap): string {
  const shift = g.duty === "night" ? "Night" : "Day";
  return `${shift} — ${g.position_label}`;
}

function rotaLineOverstaffTitle(o: RotaLineOverstaff): string {
  const block = o.duty === "day" ? "Day" : "Night";
  return `${block} — ${o.position_label}: ${o.assigned_count} assigned (${o.excess_count} extra)`;
}

function rotaLineOverstaffText(o: RotaLineOverstaff): string {
  const shift = o.duty === "night" ? "Night" : "Day";
  return `${shift} — ${o.position_label} (+${o.excess_count})`;
}

function userForSlot(users: RosterUser[], team: number, position: RosterUser["team_position"]): RosterUser | null {
  const wantedPosition = (position ?? "").toString().trim().toLowerCase();
  return (
    users.find((u) => {
      const teamNum = u.team_number == null ? null : Number(u.team_number);
      const slot = (u.team_position ?? "").toString().trim().toLowerCase();
      return teamNum === team && slot === wantedPosition;
    }) ?? null
  );
}

/**
 * Split night: DB rows 20:00→24:00 (or 23:59) + next calendar day 00:00→08:00.
 * Show one “Nights” cell on the **start** date only — hide the morning tail (Nights in notes, or paired with a 20:00 head on the previous day).
 */
export function isSplitNightMorningTail(shift: ShiftRow, allShifts: ShiftRow[], cellDateYmd: string): boolean {
  const st = shift.start_time.slice(0, 5);
  const et = shift.end_time.slice(0, 5);
  if (st !== "00:00" || et !== "08:00") return false;
  if (/\bNights\b/i.test(shift.notes)) return true;
  const y = isoDateOnlyString(cellDateYmd);
  const prev = addCalendarDaysYmd(y, -1);
  return allShifts.some(
    (s) =>
      s.user_id === shift.user_id &&
      isoDateOnlyString(s.shift_date) === prev &&
      isNightSplitHeadRow(s),
  );
}

function shiftsOnDay(shifts: ShiftRow[], userId: string, date: string): ShiftRow[] {
  const ymd = isoDateOnlyString(date);
  const dayShifts = shifts
    .filter((s) => s.user_id === userId && isoDateOnlyString(s.shift_date) === ymd)
    .filter((s) => !isSplitNightMorningTail(s, shifts, ymd));
  const hasNightStart = dayShifts.some((s) => isNightSplitHeadRow(s));
  const hasNightEnd = dayShifts.some((s) => s.start_time.slice(0, 5) === "00:00" && s.end_time.slice(0, 5) === "08:00");
  if (hasNightStart && hasNightEnd) {
    const seenMergedNight = { value: false };
    return dayShifts.filter((s) => {
      const isSplitNightPart =
        isNightSplitHeadRow(s) || (s.start_time.slice(0, 5) === "00:00" && s.end_time.slice(0, 5) === "08:00");
      if (!isSplitNightPart) return true;
      if (seenMergedNight.value) return false;
      seenMergedNight.value = true;
      return true;
    });
  }
  return dayShifts;
}

export function TeamRotaGrid({
  weekStart,
  users,
  shifts,
  teamFilter,
  readOnlyDrag,
  draggingShift,
  onDragStart,
  onDragEnd,
  onDropOnCell,
  canQuickAdd,
  onCellAddClick,
  onShiftClick,
  canAssignRosterNames,
  rosterEditableTeams,
  onRosterNameClick,
  canApproveOvertime = false,
  onApproveOvertime,
  showRotaLineGapsRow = false,
  rotaLineGapsForWeek = [],
  rotaLineOverstaffForWeek = [],
}: TeamRotaGridProps) {
  const days = Array.from({ length: 7 }, (_, i) => addDays(weekStart, i));
  const teams = teamFilter != null ? [teamFilter] : [1, 2, 3, 4, 5];

  return (
    <div className="rounded-lg border-2 border-gray-900 bg-[#fffef6] text-gray-900 shadow-sm overflow-x-auto">
      <div className="flex flex-wrap gap-4 px-3 py-2 text-xs font-semibold border-b-2 border-gray-900 bg-[#f5f0e6]">
        <span className="inline-flex items-center gap-1">
          <span className="h-3 w-6 rounded-sm bg-yellow-200 border border-gray-800" /> Days (08:00–20:00)
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="h-3 w-6 rounded-sm bg-sky-200 border border-gray-800" /> Nights (20:00–08:00)
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="h-3 w-6 rounded-sm bg-red-200 border border-gray-800" /> Training
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="h-3 w-6 rounded-sm bg-amber-100 border border-dashed border-amber-600" /> Holiday
        </span>
        <span className="inline-flex items-center gap-1">
          <span className="h-3 w-6 rounded-sm bg-slate-200 border border-gray-800" /> Rest day
        </span>
      </div>

      {showRotaLineGapsRow && (rotaLineGapsForWeek?.length ?? 0) > 0 && (
        <div className="border-b-2 border-gray-900 bg-[#ebe6dc]">
          <table className="w-full min-w-[720px] table-fixed border-collapse text-[10px] sm:text-xs">
            <caption className="sr-only">Staffing gaps by day: day and night line roles for this week</caption>
            <tbody>
              <tr>
                <th
                  scope="row"
                  colSpan={2}
                  className="border-2 border-gray-900 bg-[#e3ddd2] px-2 py-1.5 text-left font-semibold text-gray-800 align-top w-[220px] max-w-[28%]"
                >
                  Staffing gaps
                </th>
                {days.map((d) => {
                  const ymd = toLocalISODate(d);
                  const list = (rotaLineGapsForWeek ?? []).filter((g) => g.date === ymd);
                  return (
                    <td
                      key={ymd}
                      className="border-2 border-gray-900 bg-[#f5f0e6] px-1 py-1.5 align-top text-[9px] sm:text-[10px] leading-tight min-w-0 [overflow-wrap:anywhere]"
                    >
                      {list.length === 0 ? (
                        <span className="text-gray-500">—</span>
                      ) : (
                        <ul className="m-0 list-none space-y-0.5 pl-0 text-gray-900">
                          {list.map((g) => (
                            <li key={`${g.date}-${g.duty}-${g.position_key}-${g.kind}`} title={rotaLineGapTitle(g)}>
                              {rotaLineGapText(g)}
                            </li>
                          ))}
                        </ul>
                      )}
                    </td>
                  );
                })}
              </tr>
            </tbody>
          </table>
        </div>
      )}

      {showRotaLineGapsRow && (rotaLineOverstaffForWeek?.length ?? 0) > 0 && (
        <div className="border-b-2 border-gray-900 bg-[#f3e8e8]">
          <table className="w-full min-w-[720px] table-fixed border-collapse text-[10px] sm:text-xs">
            <caption className="sr-only">Overstaffed day/night line roles for this week</caption>
            <tbody>
              <tr>
                <th
                  scope="row"
                  colSpan={2}
                  className="border-2 border-gray-900 bg-[#ead7d7] px-2 py-1.5 text-left font-semibold text-gray-900 align-top w-[220px] max-w-[28%]"
                >
                  Overstaffed
                </th>
                {days.map((d) => {
                  const ymd = toLocalISODate(d);
                  const list = (rotaLineOverstaffForWeek ?? []).filter((o) => o.date === ymd);
                  return (
                    <td
                      key={`ov-${ymd}`}
                      className="border-2 border-gray-900 bg-[#f9efef] px-1 py-1.5 align-top text-[9px] sm:text-[10px] leading-tight min-w-0 [overflow-wrap:anywhere]"
                    >
                      {list.length === 0 ? (
                        <span className="text-gray-500">—</span>
                      ) : (
                        <ul className="m-0 list-none space-y-0.5 pl-0 text-gray-900">
                          {list.map((o) => (
                            <li
                              key={`${o.date}-${o.duty}-${o.position_key}-${o.assigned_count}`}
                              title={rotaLineOverstaffTitle(o)}
                            >
                              {rotaLineOverstaffText(o)}
                            </li>
                          ))}
                        </ul>
                      )}
                    </td>
                  );
                })}
              </tr>
            </tbody>
          </table>
        </div>
      )}

      {teams.map((teamNum) => (
        <table key={teamNum} className="w-full min-w-[720px] table-fixed border-collapse text-xs sm:text-sm">
          <thead>
            <tr className="bg-[#e8e4d9]">
              <th
                colSpan={2}
                className="border-2 border-gray-900 px-2 py-2 text-left font-bold uppercase tracking-wide"
              >
                Team {teamNum}
              </th>
              {days.map((d, i) => (
                <th
                  key={toLocalISODate(d)}
                  className="border-2 border-gray-900 px-1 py-2 text-center font-semibold min-w-0 align-top"
                >
                  <div className="break-words leading-tight whitespace-normal [overflow-wrap:anywhere]">
                    {`${WEEKDAY_LABELS[i]}, ${formatDateMonthLabel(d)}`}
                  </div>
                </th>
              ))}
            </tr>
            <tr className="bg-[#ddd8cc]">
              <th className="border-2 border-gray-900 px-2 py-1 text-left w-[120px]">Name</th>
              <th className="border-2 border-gray-900 px-2 py-1 text-left w-[100px]">Mobile</th>
              {days.map((d) => (
                <th key={`sub-${toLocalISODate(d)}`} className="border-2 border-gray-900 px-1 py-1 min-w-0" />
              ))}
            </tr>
          </thead>
          <tbody>
            {POSITION_ROWS.map(({ key, label }) => {
              const person = userForSlot(users, teamNum, key);
              const nameCellEditable =
                canAssignRosterNames &&
                (rosterEditableTeams === "all" || rosterEditableTeams.includes(teamNum));
              return (
                <tr key={`${teamNum}-${key}`}>
                  <td
                    className={`border-2 border-gray-900 px-2 py-1.5 align-top ${
                      nameCellEditable ? "cursor-pointer hover:bg-amber-100/90 transition-colors" : ""
                    }`}
                    title={nameCellEditable ? `Assign ${label} for Team ${teamNum}` : undefined}
                    onClick={() => {
                      if (!nameCellEditable) return;
                      onRosterNameClick(teamNum, key, label);
                    }}
                  >
                    <div className="font-medium">{person?.full_name ?? "Vacant"}</div>
                    <div className="text-[10px] text-gray-600 uppercase">{label}</div>
                  </td>
                  <td className="border-2 border-gray-900 px-2 py-1.5 align-top text-gray-800">
                    {person?.phone ? (
                      <a
                        href={`tel:${person.phone}`}
                        className="underline decoration-dotted underline-offset-2 hover:text-blue-700"
                        onClick={(e) => e.stopPropagation()}
                        title={`Call ${person.full_name}`}
                      >
                        {person.phone}
                      </a>
                    ) : (
                      "—"
                    )}
                  </td>
                  {days.map((d) => {
                    const dateStr = toLocalISODate(d);
                    const primary =
                      person ? shiftsOnDay(shifts, person.id, dateStr)[0] : undefined;
                    const kind = classifyShift(primary);
                    const canDrop =
                      !readOnlyDrag &&
                      draggingShift &&
                      person &&
                      draggingShift.user_id === person.id;

                    const vacantRowRosterClick =
                      !person && nameCellEditable && !draggingShift;

                    return (
                      <td
                        key={dateStr}
                        onDragOver={(e) => {
                          if (canDrop) e.preventDefault();
                        }}
                        onDrop={() => {
                          if (canDrop) onDropOnCell(dateStr, person!.id);
                        }}
                        onClick={(e) => {
                          if (vacantRowRosterClick) {
                            onRosterNameClick(teamNum, key, label);
                            return;
                          }
                          if (!canQuickAdd || !person || draggingShift) return;
                          if ((e.target as HTMLElement).closest("[data-shift-chip]")) return;
                          onCellAddClick(person.id, person.full_name, dateStr);
                        }}
                        title={
                          vacantRowRosterClick
                            ? "No one in this role yet — click to choose who fills this seat"
                            : canQuickAdd && person
                              ? "Click to add a shift"
                              : undefined
                        }
                        className={`border-2 border-gray-900 px-1 py-1 align-top min-h-[3rem] min-w-0 overflow-hidden ${cellClass(kind)} ${
                          vacantRowRosterClick
                            ? "cursor-pointer hover:brightness-[0.97] ring-1 ring-inset ring-amber-600/40"
                            : ""
                        } ${canQuickAdd && person ? "cursor-cell hover:brightness-[0.97]" : ""}`}
                      >
                        {person ? (
                          shiftsOnDay(shifts, person.id, dateStr).map((shift) => {
                            const otOnCall = overtimeOnCallBadges(shift);
                            const holidayApproval = formatApprovedHolidayAttribution(shift);
                            return (
                            <div
                              key={shift.id}
                              data-shift-chip
                              draggable={!readOnlyDrag}
                              onDragStart={() => onDragStart(shift)}
                              onDragEnd={onDragEnd}
                              onClick={(ev) => {
                                ev.stopPropagation();
                                onShiftClick(shift);
                              }}
                              title={holidayApproval || undefined}
                              className={`max-w-full min-w-0 rounded px-1 py-0.5 font-medium leading-tight break-words [overflow-wrap:anywhere] whitespace-normal ${
                                !readOnlyDrag ? "cursor-grab active:cursor-grabbing" : ""
                              }`}
                            >
                              <div className="break-words [overflow-wrap:anywhere]">
                                {formatShiftText(shift)}
                              </div>
                              {showTimesUnderTitle(shift) && (
                                <div className="text-[10px] font-normal text-gray-800/90 mt-0.5 break-words [overflow-wrap:anywhere]">
                                  {formatShiftTimeRangeForDisplay(shift)}
                                </div>
                              )}
                              {holidayApproval ? (
                                <div className="text-[9px] font-normal text-gray-800/90 mt-0.5 leading-snug break-words [overflow-wrap:anywhere]">
                                  {holidayApproval}
                                </div>
                              ) : null}
                              {otOnCall ? (
                                <div className="text-[10px] font-semibold text-amber-900 mt-0.5">{otOnCall}</div>
                              ) : null}
                              {isOvertimeInNotes(shift.notes) &&
                                canApproveOvertime &&
                                onApproveOvertime &&
                                !shift.overtime_report_sent_at &&
                                !shift.overtime_approved_for_report && (
                                  <div className="mt-1">
                                    <button
                                      type="button"
                                      className="rounded border border-amber-800/60 bg-amber-100/90 px-1.5 py-0.5 text-[9px] font-semibold text-amber-950 hover:bg-amber-200"
                                      onClick={(ev) => {
                                        ev.stopPropagation();
                                        onApproveOvertime(shift);
                                      }}
                                    >
                                      Approve overtime
                                    </button>
                                  </div>
                                )}
                              {isOvertimeInNotes(shift.notes) &&
                                shift.overtime_approved_for_report &&
                                !shift.overtime_report_sent_at && (
                                  <div className="text-[9px] font-medium text-teal-900 mt-0.5">Approved for payment</div>
                                )}
                              {isOvertimeInNotes(shift.notes) && shift.overtime_report_sent_at ? (
                                <div className="text-[9px] font-medium text-emerald-800 mt-0.5">
                                  Report emailed to managers
                                </div>
                              ) : null}
                            </div>
                            );
                          })
                        ) : (
                          <span className="opacity-70">—</span>
                        )}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      ))}
    </div>
  );
}
