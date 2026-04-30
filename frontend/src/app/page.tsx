"use client";

import { PickerField } from "@/components/PickerField";
import {
  TeamRotaGrid,
  isSplitNightMorningTail,
  type RotaLineOverstaff,
  type RosterUser,
  type ShiftRow,
} from "@/components/TeamRotaGrid";
import { addDays, isoDateOnlyString, startOfWeekSunday, toLocalISODate } from "@/lib/rotaDates";
import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";

type Role = "admin" | "manager" | "employee";

type TeamPosition = "supervisor" | "operator" | "member_1" | "member_2";
type QuickShiftType = "day" | "night" | "training" | "rest_day" | "cover" | "holiday";
type PatternCell = "rest_day" | "day" | "night" | "cover" | "training";
type PatternWeeks = PatternCell[][];

type AuthUser = {
  id: string;
  full_name: string;
  email: string;
  role_name: Role;
  team_number: number | null;
  team_position: TeamPosition | null;
  phone: string | null;
};

type AppState = {
  token: string;
  user: AuthUser;
};

type UnreadHolidayOutcome = {
  id: string;
  status: "approved" | "rejected";
  start_date: string;
  end_date: string;
  requested_days: number;
  allowance_days_deducted: number | null;
};

type UserProfile = {
  id: string;
  full_name: string;
  email: string;
  phone: string | null;
  address: string | null;
  town: string | null;
  postcode: string | null;
  annual_holiday_allowance: number;
  holidays_taken: number;
  holidays_remaining: number;
  unread_holiday_outcome_count: number;
  unread_holiday_outcomes: UnreadHolidayOutcome[];
  /** Supervisors, managers, admins: pending team / org holiday approvals. */
  review_pending_holiday_requests?: number;
  /** Supervisors: their team. Managers: all teams. Overtime in notes, not yet emailed in digest. */
  review_unsent_overtime_shifts?: number;
  /** Incompletely staffed roster slots in the next ~3 weeks (supervisors + managers). */
  review_roster_coverage_gaps?: number;
  roster_coverage_gap_samples?: {
    date: string;
    position_key: string;
    position_label: string;
    kind: "vacant" | "missing_shift" | "not_on_required_shift";
    duty: "day" | "night";
  }[];
};

type WeekRotaCoverage = {
  from: string;
  to: string;
  gap_count: number;
  overstaff_count: number;
  gaps: {
    date: string;
    position_key: string;
    position_label: string;
    kind: "vacant" | "missing_shift" | "not_on_required_shift";
    duty: "day" | "night";
  }[];
  overstaff: {
    date: string;
    position_key: string;
    position_label: string;
    duty: "day" | "night";
    assigned_count: number;
    excess_count: number;
  }[];
};

function userProfileWithDefaults(p: UserProfile): UserProfile {
  return {
    ...p,
    unread_holiday_outcome_count: p.unread_holiday_outcome_count ?? 0,
    unread_holiday_outcomes: p.unread_holiday_outcomes ?? [],
    review_roster_coverage_gaps: p.review_roster_coverage_gaps ?? 0,
    roster_coverage_gap_samples: p.roster_coverage_gap_samples ?? [],
  };
}

type EmailChangeRow = {
  id: string;
  new_email: string;
  note: string;
  status: string;
  created_at: string;
};

type TeamEmailChangeRequest = EmailChangeRow & {
  user_id: string;
  full_name: string;
  current_email: string;
};

type HolidayRequest = {
  id: string;
  start_date: string;
  end_date: string;
  requested_days: number;
  allowance_days_deducted: number | null;
  reason: string;
  status: "pending" | "approved" | "rejected";
  created_at: string;
  approved_by: string | null;
  approved_by_name: string | null;
  approved_at: string | null;
};

type TeamHolidayRequest = HolidayRequest & {
  user_id: string;
  full_name: string;
  email: string;
};

type AdminSubTab = "users" | "holidays" | "overtime" | "shiftPatterns" | "emailChanges";

type OvertimeQueueShiftLine = {
  id: string;
  shift_date: string;
  notes: string;
  time_with_hours: string;
  report_hours: 10 | 12;
};

type OvertimeQueueWeek = {
  week_from: string;
  week_to: string;
  employees: {
    user_id: string;
    full_name: string;
    team_number: string | null;
    shifts: OvertimeQueueShiftLine[];
  }[];
};

const API_URL = process.env.NEXT_PUBLIC_API_URL || "http://localhost:4000";
const TEAM_POSITIONS = ["supervisor", "operator", "member_1", "member_2"] as const;
const PATTERN_CELL_ORDER: PatternCell[] = ["rest_day", "day", "night", "cover", "training"];
const PATTERN_CELL_META: Record<PatternCell, { label: string; className: string }> = {
  rest_day: { label: "Rest", className: "bg-slate-700 text-slate-100" },
  day: { label: "Day", className: "bg-yellow-500/70 text-yellow-50" },
  night: { label: "Night", className: "bg-indigo-600/80 text-indigo-50" },
  cover: { label: "Cover", className: "bg-cyan-700/80 text-cyan-50" },
  training: { label: "Training", className: "bg-rose-700/80 text-rose-50" },
};
const WEEKDAY_SHORT = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const DEFAULT_PATTERN_WEEKS: PatternCell[][] = [
  ["rest_day", "rest_day", "rest_day", "night", "night", "night", "night"],
  ["rest_day", "rest_day", "rest_day", "day", "day", "day", "day"],
  ["cover", "cover", "cover", "cover", "cover", "cover", "cover"],
  ["day", "day", "day", "rest_day", "rest_day", "rest_day", "rest_day"],
  ["night", "night", "night", "rest_day", "rest_day", "rest_day", "rest_day"],
];

function clonePatternWeeks(weeks: PatternWeeks): PatternWeeks {
  return weeks.map((w) => [...w]) as PatternWeeks;
}

/** Renders a calendar date as dd/mm/yyyy (no time). Accepts YYYY-MM-DD or ISO strings. */
function formatUkDate(input: string): string {
  const s = input.trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  if (m) return `${m[3]}/${m[2]}/${m[1]}`;
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return s;
  return d.toLocaleDateString("en-GB", { day: "2-digit", month: "2-digit", year: "numeric" });
}

function formatUkDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("en-GB", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

/** YYYY-MM-DD + one calendar day in local time */
function addOneLocalCalendarDay(iso: string): string {
  const s = isoDateOnlyString(iso);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return s;
  return toLocalISODate(addDays(new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])), 1));
}

function normalizeAuthUser(user: AuthUser): AuthUser {
  const teamNumberRaw = user.team_number;
  const normalizedTeamNumber =
    teamNumberRaw == null || Number.isNaN(Number(teamNumberRaw)) ? null : Number(teamNumberRaw);
  const teamPositionRaw = user.team_position as string | null;
  const normalizedTeamPosition = TEAM_POSITIONS.includes(teamPositionRaw as (typeof TEAM_POSITIONS)[number])
    ? (teamPositionRaw as TeamPosition)
    : null;
  return {
    ...user,
    team_number: normalizedTeamNumber,
    team_position: normalizedTeamPosition,
    phone: user.phone?.trim() || null,
  };
}

function isLikelyValidJwt(token: unknown): token is string {
  if (typeof token !== "string") return false;
  const parts = token.split(".");
  if (parts.length !== 3) return false;
  try {
    const payload = JSON.parse(atob(parts[1])) as { exp?: number };
    if (typeof payload.exp === "number") {
      return payload.exp * 1000 > Date.now();
    }
    return true;
  } catch {
    return false;
  }
}

async function apiRequest<T>(path: string, options: RequestInit = {}, token?: string): Promise<T> {
  const response = await fetch(`${API_URL}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.headers || {}),
    },
  });

  if (!response.ok) {
    const text = await response.text();
    let message = `${path}: Request failed (${response.status})`;
    try {
      const payload = JSON.parse(text) as { message?: string };
      if (payload.message) message = `${path}: ${payload.message}`;
    } catch {
      if (text.trim()) message = `${path}: ${text.trim().slice(0, 200)}`;
    }
    throw new Error(message);
  }

  return response.json();
}

class ShiftWriteCancelled extends Error {
  constructor() {
    super("Shift write cancelled");
    this.name = "ShiftWriteCancelled";
  }
}

type ShiftWritePayload = {
  userId: string;
  shiftDate: string;
  startTime: string;
  endTime: string;
  notes: string;
};

/**
 * Creates or updates a shift; if the rota is already fully covered for that day/night line, asks for confirmation.
 * Throws {@link ShiftWriteCancelled} if the user dismisses the browser dialog.
 */
async function postOrPutShiftWithOverstaffConfirm(
  method: "POST" | "PUT",
  path: string,
  payload: ShiftWritePayload,
  token: string,
): Promise<void> {
  const run = async (confirm: boolean) => {
    const body = { ...payload, ...(confirm ? { confirmOverStaff: true } : {}) };
    return fetch(`${API_URL}${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });
  };

  let res = await run(false);
  if (res.status === 409) {
    const data = (await res.json()) as { code?: string; message?: string };
    if (data.code === "ROTA_OVERSTAFF") {
      const ok = window.confirm(
        data.message || "Rota may already be fully staffed for this role. Add this shift anyway?",
      );
      if (!ok) throw new ShiftWriteCancelled();
      res = await run(true);
    }
  }
  if (!res.ok) {
    const text = await res.text();
    let message = `${path}: Request failed (${res.status})`;
    try {
      const p = JSON.parse(text) as { message?: string };
      if (p.message) message = `${path}: ${p.message}`;
    } catch {
      if (text.trim()) message = `${path}: ${text.trim().slice(0, 200)}`;
    }
    throw new Error(message);
  }
}

export default function Home() {
  const [activeTab, setActiveTab] = useState<"rota" | "profile" | "admin">("rota");
  const [auth, setAuth] = useState<AppState | null>(null);
  const [error, setError] = useState("");
  const [success, setSuccess] = useState("");
  const [loading, setLoading] = useState(false);
  const [users, setUsers] = useState<AuthUser[]>([]);
  const [shifts, setShifts] = useState<ShiftRow[]>([]);
  const [draggingShift, setDraggingShift] = useState<ShiftRow | null>(null);
  const [weekStart, setWeekStart] = useState(() => startOfWeekSunday(new Date()));
  const [rotaViewScope, setRotaViewScope] = useState<"all" | "myTeam">(() => {
    if (typeof window === "undefined") return "all";
    try {
      return localStorage.getItem("rota_team_view_scope") === "my" ? "myTeam" : "all";
    } catch {
      return "all";
    }
  });

  const [adminSubTab, setAdminSubTab] = useState<AdminSubTab>("users");

  const [authForm, setAuthForm] = useState({
    email: "",
    password: "",
  });

  const isManager = auth?.user.role_name === "admin" || auth?.user.role_name === "manager";

  const isSupervisor = useMemo(() => {
    if (!auth) return false;
    return auth.user.role_name === "employee" && auth.user.team_position === "supervisor";
  }, [auth]);

  /** Team supervisors and managers/admins get the Admin tab (approvals, directory). */
  const canAccessAdmin = useMemo(() => {
    if (!auth) return false;
    return isManager || isSupervisor;
  }, [auth, isManager, isSupervisor]);

  const adminSubTabs = useMemo((): { id: AdminSubTab; label: string }[] => {
    const core: { id: AdminSubTab; label: string }[] = [
      { id: "users", label: "Users" },
      { id: "holidays", label: "Holiday requests" },
      { id: "overtime", label: "Overtime" },
    ];
    if (isManager) {
      return [
        ...core,
        { id: "shiftPatterns", label: "Shift patterns" },
        { id: "emailChanges", label: "Email changes" },
      ];
    }
    return core;
  }, [isManager]);

  useEffect(() => {
    if (adminSubTabs.some((t) => t.id === adminSubTab)) return;
    setAdminSubTab("holidays");
  }, [adminSubTab, adminSubTabs]);

  useEffect(() => {
    if (!canAccessAdmin && activeTab === "admin") {
      setActiveTab("rota");
    }
  }, [canAccessAdmin, activeTab]);

  const refetchMyProfile = useCallback(async () => {
    if (!auth || !canAccessAdmin) return;
    try {
      const profileData = await apiRequest<UserProfile>("/users/me/profile", {}, auth.token);
      setProfile(userProfileWithDefaults({ ...profileData }));
    } catch {
      // ignore; main actions already set errors
    }
  }, [auth, canAccessAdmin]);

  useEffect(() => {
    if (!auth || !canAccessAdmin || activeTab !== "admin") return;
    void refetchMyProfile();
  }, [activeTab, auth, canAccessAdmin, refetchMyProfile]);

  const canEditHolidayAllowance = useMemo(() => {
    if (!auth) return false;
    if (auth.user.role_name === "admin" || auth.user.role_name === "manager") return true;
    return auth.user.role_name === "employee" && auth.user.team_position === "supervisor";
  }, [auth]);

  const canEditShiftsInGrid = useMemo(() => {
    if (!auth) return false;
    if (auth.user.role_name === "admin" || auth.user.role_name === "manager") return true;
    return auth.user.role_name === "employee" && auth.user.team_position === "supervisor";
  }, [auth]);

  /** Roster task counts in profile (e.g. coverage gaps) for anyone who can edit the grid. */
  const refetchRosterProfile = useCallback(async () => {
    if (!auth || !canEditShiftsInGrid) return;
    try {
      const profileData = await apiRequest<UserProfile>("/users/me/profile", {}, auth.token);
      setProfile(userProfileWithDefaults({ ...profileData }));
    } catch {
      // ignore
    }
  }, [auth, canEditShiftsInGrid]);

  // Roster seat assignment is managed only in Admin -> Users, never from the rota grid.
  const canAssignRosterNames = false;

  const rosterEditableTeams = useMemo((): "all" | number[] => {
    if (!auth || !canAssignRosterNames) return [];
    if (auth.user.role_name === "admin" || auth.user.role_name === "manager") return "all";
    const me = users.find((u) => u.id === auth.user.id);
    const raw = me?.team_number ?? auth.user.team_number;
    if (raw == null) return [];
    const n = Number(raw);
    if (Number.isNaN(n)) return [];
    return [n];
  }, [auth, canAssignRosterNames, users]);

  /** `null` = all five team columns; a team number = only that team’s block. */
  const rotaTeamFilter = useMemo((): number | null => {
    if (!auth?.user.team_number) return null;
    if (rotaViewScope !== "myTeam") return null;
    return auth.user.team_number;
  }, [auth, rotaViewScope]);

  const [rosterPick, setRosterPick] = useState<null | {
    teamNumber: number;
    position: TeamPosition;
    label: string;
  }>(null);
  const [rosterOptions, setRosterOptions] = useState<AuthUser[]>([]);
  const [rosterOptionsLoading, setRosterOptionsLoading] = useState(false);
  const [rosterFetchError, setRosterFetchError] = useState<string | null>(null);
  const [rosterMode, setRosterMode] = useState<"assign" | "create">("assign");
  const [newRosterUser, setNewRosterUser] = useState({
    fullName: "",
    email: "",
    password: "",
    phone: "",
    rosterRole: "team_member" as "supervisor" | "operator" | "team_member",
  });

  const [quickAdd, setQuickAdd] = useState<null | { userId: string; fullName: string; date: string }>(null);
  const [quickForm, setQuickForm] = useState({
    shiftType: "day" as QuickShiftType,
    startTime: "08:00",
    endTime: "20:00",
    notes: "",
    overtime: false,
    onCall: false,
  });
  const [editShift, setEditShift] = useState<ShiftRow | null>(null);
  const [editShiftForm, setEditShiftForm] = useState({
    shiftDate: "",
    startTime: "08:00",
    endTime: "20:00",
    notes: "",
  });
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [weekRotaCoverage, setWeekRotaCoverage] = useState<WeekRotaCoverage | null>(null);
  const rotaGapsListForWeek = useMemo(() => weekRotaCoverage?.gaps ?? [], [weekRotaCoverage]);
  const rotaOverstaffListForWeek = useMemo<RotaLineOverstaff[]>(
    () => weekRotaCoverage?.overstaff ?? [],
    [weekRotaCoverage],
  );
  const [profileForm, setProfileForm] = useState({
    fullName: "",
    address: "",
    town: "",
    postcode: "",
    phone: "",
    annualHolidayAllowance: "",
  });
  const [profileStatus, setProfileStatus] = useState("");
  const [myEmailChange, setMyEmailChange] = useState<EmailChangeRow | null>(null);
  const [emailChangeForm, setEmailChangeForm] = useState({ newEmail: "", note: "" });
  const [emailChangeMessage, setEmailChangeMessage] = useState("");
  const [teamEmailChangeRequests, setTeamEmailChangeRequests] = useState<TeamEmailChangeRequest[]>([]);
  const [adminDirectoryUsers, setAdminDirectoryUsers] = useState<AuthUser[]>([]);
  const [adminCreateForm, setAdminCreateForm] = useState({
    fullName: "",
    email: "",
    password: "",
    phone: "",
    teamNumber: 1,
    rosterRole: "team_member" as "supervisor" | "operator" | "team_member",
  });
  const [adminAssignDrafts, setAdminAssignDrafts] = useState<
    Record<string, { teamNumber: "" | "1" | "2" | "3" | "4" | "5"; teamPosition: "" | TeamPosition }>
  >({});
  const [adminEditingUserId, setAdminEditingUserId] = useState<string | null>(null);
  const [adminEditForm, setAdminEditForm] = useState({ fullName: "", email: "", phone: "" });
  const [adminRepopulateTargetId, setAdminRepopulateTargetId] = useState<string | null>(null);
  const [adminRepopulateConfirmed, setAdminRepopulateConfirmed] = useState(false);
  const [adminRepopulateDrafts, setAdminRepopulateDrafts] = useState<
    Record<string, { startDate: string; cycleCount: number; teamNumber: number }>
  >({});
  const [holidayRequests, setHolidayRequests] = useState<HolidayRequest[]>([]);
  const [teamHolidayRequests, setTeamHolidayRequests] = useState<TeamHolidayRequest[]>([]);
  const [holidayForm, setHolidayForm] = useState(() => {
    const start = toLocalISODate(new Date());
    return { startDate: start, endDate: addOneLocalCalendarDay(start), reason: "" };
  });
  const [patternBuilder, setPatternBuilder] = useState<{
    teamNumber: number;
    startDate: string;
    cycleCount: number;
    patternWeeks: PatternCell[][];
    applyTo: "team" | "user";
    singleUserId: string;
  }>({
    teamNumber: 5,
    startDate: "2026-04-12",
    cycleCount: 11,
    patternWeeks: clonePatternWeeks(DEFAULT_PATTERN_WEEKS),
    applyTo: "team",
    singleUserId: "",
  });
  const [patternLoading, setPatternLoading] = useState(false);
  const [patternIsDefaultForTeam, setPatternIsDefaultForTeam] = useState(true);

  const [overtimeForm, setOvertimeForm] = useState({
    recipient_emails: "",
    report_title: "Overtime report",
    intro_text: "",
    footer_text: "",
    col_date: "",
    col_employee: "",
    col_team: "",
    col_time: "",
    col_notes: "",
  });
  const [overtimeSettingsLoading, setOvertimeSettingsLoading] = useState(false);
  const [overtimeSettingsSaving, setOvertimeSettingsSaving] = useState(false);
  const [overtimeSettingsError, setOvertimeSettingsError] = useState<string | null>(null);
  const [overtimeRecipientHint, setOvertimeRecipientHint] = useState<number | null>(null);
  const [overtimeQueue, setOvertimeQueue] = useState<{
    week_from: string;
    week_to: string;
    last_completed_week?: { from: string; to: string };
    current_rota_week?: { from: string; to: string };
    weeks: OvertimeQueueWeek[];
  } | null>(null);
  const [overtimeQueueLoading, setOvertimeQueueLoading] = useState(false);
  const [overtimeQueueError, setOvertimeQueueError] = useState<string | null>(null);

  const loadOvertimeSettings = useCallback(async () => {
    if (!auth || !isManager) return;
    setOvertimeSettingsError(null);
    setOvertimeSettingsLoading(true);
    try {
      const d = await apiRequest<{
        recipient_emails: string;
        report_title: string;
        intro_text: string;
        footer_text: string;
        col_date: string | null;
        col_employee: string | null;
        col_team: string | null;
        col_time: string | null;
        col_notes: string | null;
        effective_recipient_count?: number;
      }>("/overtime/settings", {}, auth.token);
      setOvertimeForm({
        recipient_emails: d.recipient_emails,
        report_title: d.report_title,
        intro_text: d.intro_text,
        footer_text: d.footer_text,
        col_date: d.col_date ?? "",
        col_employee: d.col_employee ?? "",
        col_team: d.col_team ?? "",
        col_time: d.col_time ?? "",
        col_notes: d.col_notes ?? "",
      });
      setOvertimeRecipientHint(
        typeof d.effective_recipient_count === "number" ? d.effective_recipient_count : null,
      );
    } catch (err) {
      setOvertimeSettingsError(err instanceof Error ? err.message : "Could not load overtime settings");
    } finally {
      setOvertimeSettingsLoading(false);
    }
  }, [auth, isManager]);

  const loadOvertimeQueue = useCallback(async () => {
    if (!auth || !isManager) return;
    setOvertimeQueueError(null);
    setOvertimeQueueLoading(true);
    try {
      const d = await apiRequest<{
        week_from: string;
        week_to: string;
        last_completed_week?: { from: string; to: string };
        current_rota_week?: { from: string; to: string };
        weeks: OvertimeQueueWeek[];
      }>("/overtime/queue", {}, auth.token);
      setOvertimeQueue(d);
    } catch (err) {
      setOvertimeQueueError(err instanceof Error ? err.message : "Could not load overtime queue");
      setOvertimeQueue(null);
    } finally {
      setOvertimeQueueLoading(false);
    }
  }, [auth, isManager]);

  const saveOvertimeSettings = useCallback(async () => {
    if (!auth || !isManager) return;
    setOvertimeSettingsSaving(true);
    setOvertimeSettingsError(null);
    setSuccess("");
    try {
      const d = await apiRequest<{
        effective_recipient_count?: number;
      }>("/overtime/settings", { method: "PUT", body: JSON.stringify(overtimeForm) }, auth.token);
      setOvertimeRecipientHint(
        typeof d.effective_recipient_count === "number" ? d.effective_recipient_count : null,
      );
      setSuccess("Recipients saved.");
    } catch (err) {
      setOvertimeSettingsError(err instanceof Error ? err.message : "Could not save");
    } finally {
      setOvertimeSettingsSaving(false);
    }
  }, [auth, isManager, overtimeForm]);

  useEffect(() => {
    if (activeTab !== "admin" || adminSubTab !== "overtime" || !isManager || !auth) return;
    void (async () => {
      await Promise.all([loadOvertimeSettings(), loadOvertimeQueue()]);
    })();
  }, [activeTab, adminSubTab, isManager, auth, loadOvertimeSettings, loadOvertimeQueue]);

  const rosterUsers: RosterUser[] = useMemo(() => {
    return users.map((u) => ({
      id: u.id,
      full_name: u.full_name,
      team_number: u.team_number,
      team_position: u.team_position,
      phone: u.phone,
    }));
  }, [users]);

  function classifyShiftForPattern(shift: ShiftRow): "day" | "night" | "rest_day" | "cover" | "training" | "other" {
    const note = (shift.notes || "").toLowerCase();
    if (note.includes("approved holiday")) return "other";
    if (note.includes("rest day") || note === "rd") return "rest_day";
    if (note.includes("cover")) return "cover";
    if (note.includes("train")) return "training";
    const st = shift.start_time.slice(0, 5);
    const et = shift.end_time.slice(0, 5);
    if (st === "08:00" && et === "20:00") return "day";
    if (st === "20:00" || note.includes("night")) return "night";
    return "other";
  }

  const quickAddExpectedPattern = useMemo<"day" | "night" | "rest_day" | null>(() => {
    if (!quickAdd) return null;
    if (
      quickForm.shiftType !== "day" &&
      quickForm.shiftType !== "night" &&
      quickForm.shiftType !== "rest_day" &&
      quickForm.shiftType !== "cover"
    )
      return null;
    const target = users.find((u) => u.id === quickAdd.userId);
    if (!target?.team_number) return null;
    const peers = users.filter((u) => u.team_number === target.team_number).map((u) => u.id);
    const sameDayShifts = shifts
      .filter((s) => peers.includes(s.user_id) && s.shift_date === quickAdd.date)
      .filter((s) => !isSplitNightMorningTail(s, shifts, quickAdd.date));
    if (!sameDayShifts.length) return null;
    const counts = new Map<string, number>();
    for (const s of sameDayShifts) {
      const kind = classifyShiftForPattern(s);
      counts.set(kind, (counts.get(kind) ?? 0) + 1);
    }
    const expected = [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    if (!expected || (expected !== "day" && expected !== "night" && expected !== "rest_day")) return null;
    return expected;
  }, [quickAdd, quickForm.shiftType, shifts, users]);

  const quickAddPatternMismatch = useMemo(() => {
    if (quickAddExpectedPattern == null) return false;
    if (quickAddExpectedPattern === "rest_day") return true;
    return quickAddExpectedPattern !== quickForm.shiftType;
  }, [quickAddExpectedPattern, quickForm.shiftType]);

  /** Resolved times sent to POST (must match quickAddShift). */
  const quickAddResolvedTimes = useMemo(() => {
    const startTime =
      quickForm.shiftType === "night"
        ? "20:00"
        : quickForm.shiftType === "day" ||
            quickForm.shiftType === "rest_day" ||
            quickForm.shiftType === "cover" ||
            quickForm.shiftType === "holiday"
          ? "08:00"
          : quickForm.startTime;
    const endTime =
      quickForm.shiftType === "night"
        ? "08:00"
        : quickForm.shiftType === "day" ||
            quickForm.shiftType === "rest_day" ||
            quickForm.shiftType === "cover" ||
            quickForm.shiftType === "holiday"
          ? "20:00"
          : quickForm.endTime;
    return { startTime, endTime };
  }, [quickForm.shiftType, quickForm.startTime, quickForm.endTime]);

  useEffect(() => {
    const stored = localStorage.getItem("rota_auth");
    if (stored) {
      try {
        const parsed = JSON.parse(stored) as AppState;
        if (!isLikelyValidJwt(parsed.token)) {
          localStorage.removeItem("rota_auth");
          return;
        }
        parsed.user = normalizeAuthUser(parsed.user);
        setAuth(parsed);
      } catch {
        localStorage.removeItem("rota_auth");
      }
    }
  }, []);

  useEffect(() => {
    if (!auth) return;
    try {
      const storedScope = localStorage.getItem("rota_team_view_scope");
      if (storedScope !== null) return;
      if (auth.user.team_number != null) {
        setRotaViewScope("myTeam");
        localStorage.setItem("rota_team_view_scope", "my");
        return;
      }
      setRotaViewScope("all");
      localStorage.setItem("rota_team_view_scope", "all");
    } catch {
      // Ignore localStorage access issues (privacy mode, etc.)
    }
  }, [auth]);

  const handleUnauthorized = useCallback(() => {
    localStorage.removeItem("rota_auth");
    setAuth(null);
    setUsers([]);
    setShifts([]);
    setRosterPick(null);
    setQuickAdd(null);
    setRosterOptions([]);
    setRosterOptionsLoading(false);
    setRosterFetchError(null);
    setProfile(null);
    setWeekRotaCoverage(null);
    setHolidayRequests([]);
    setTeamHolidayRequests([]);
    setMyEmailChange(null);
    setTeamEmailChangeRequests([]);
    setAdminDirectoryUsers([]);
    setEmailChangeMessage("");
    setProfileStatus("");
    setError("Your session has expired. Please log in again.");
    setSuccess("");
  }, []);

  const loadData = useCallback(
    async (token: string, _role: Role, ws: Date, includeLineGapFetch: boolean) => {
      setLoading(true);
      setError("");
      const from = toLocalISODate(ws);
      const to = toLocalISODate(addDays(ws, 6));
      try {
        const shiftsResult = await apiRequest<ShiftRow[]>(`/shifts?from=${from}&to=${to}`, {}, token);
        setShifts(shiftsResult);

        const userResult = await apiRequest<AuthUser[]>("/users/rota-view", {}, token);
        const normalizedUsers = userResult.map(normalizeAuthUser);
        setUsers(normalizedUsers);
        if (includeLineGapFetch) {
          try {
            const cov = await apiRequest<WeekRotaCoverage>(
              `/shifts/coverage-gaps?from=${from}&to=${to}`,
              {},
              token,
            );
            setWeekRotaCoverage(cov);
          } catch {
            /* keep previous gaps on failure */
          }
        } else {
          setWeekRotaCoverage(null);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : "Failed loading data";
        if (message === "Invalid token" || message === "Missing token") {
          handleUnauthorized();
        } else {
          setError(message);
        }
      } finally {
        setLoading(false);
      }
    },
    [handleUnauthorized],
  );

  useEffect(() => {
    if (!auth) return;
    localStorage.setItem("rota_auth", JSON.stringify(auth));
    void loadData(auth.token, auth.user.role_name, weekStart, canEditShiftsInGrid);
  }, [auth, weekStart, loadData, canEditShiftsInGrid]);

  useEffect(() => {
    if (!auth) return;
    void (async () => {
      try {
        const [profileData, requests, pendingEmail] = await Promise.all([
          apiRequest<UserProfile>("/users/me/profile", {}, auth.token),
          apiRequest<HolidayRequest[]>("/users/me/holiday-requests", {}, auth.token),
          apiRequest<{ request: EmailChangeRow | null }>("/users/me/email-change-request", {}, auth.token),
        ]);
        setProfile(userProfileWithDefaults({ ...profileData }));
        setProfileForm({
          fullName: profileData.full_name,
          address: profileData.address ?? "",
          town: profileData.town ?? "",
          postcode: profileData.postcode ?? "",
          phone: profileData.phone ?? "",
          annualHolidayAllowance: String(profileData.annual_holiday_allowance),
        });
        setHolidayRequests(requests);
        setMyEmailChange(pendingEmail.request);
        if (profileData.email !== auth.user.email) {
          setAuth((prev) =>
            prev && profileData.email !== prev.user.email
              ? { ...prev, user: { ...prev.user, email: profileData.email } }
              : prev,
          );
        }
        const mgr = auth.user.role_name === "admin" || auth.user.role_name === "manager";
        const sup =
          auth.user.role_name === "employee" && auth.user.team_position === "supervisor";
        if (mgr || sup) {
          const teamHol = await apiRequest<TeamHolidayRequest[]>("/users/holiday-requests", {}, auth.token);
          setTeamHolidayRequests(teamHol);
        } else {
          setTeamHolidayRequests([]);
        }
        if (mgr) {
          const dir = await apiRequest<AuthUser[]>("/users", {}, auth.token);
          setAdminDirectoryUsers(dir.map(normalizeAuthUser));
          try {
            const emailQueue = await apiRequest<TeamEmailChangeRequest[]>("/users/email-change-requests", {}, auth.token);
            setTeamEmailChangeRequests(emailQueue);
          } catch {
            setTeamEmailChangeRequests([]);
          }
        } else if (sup) {
          setTeamEmailChangeRequests([]);
          const dir = await apiRequest<AuthUser[]>("/users/my-team", {}, auth.token);
          setAdminDirectoryUsers(dir.map(normalizeAuthUser));
        } else {
          setTeamEmailChangeRequests([]);
          setAdminDirectoryUsers([]);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : "Failed loading profile";
        if (message.includes("Invalid token") || message.includes("Missing token")) {
          handleUnauthorized();
        } else {
          setError(message);
          setProfileStatus("");
        }
      }
    })();
  }, [auth, handleUnauthorized]);

  useEffect(() => {
    if (!auth || auth.user.role_name !== "employee") return;
    const me = users.find((u) => u.id === auth.user.id);
    if (!me) return;
    if (
      me.team_number !== auth.user.team_number ||
      me.team_position !== auth.user.team_position ||
      (me.phone ?? null) !== (auth.user.phone ?? null)
    ) {
      setAuth((prev) =>
        prev
          ? {
              ...prev,
              user: {
                ...prev.user,
                team_number: me.team_number,
                team_position: me.team_position,
                phone: me.phone,
              },
            }
          : null,
      );
    }
  }, [users, auth]);

  useEffect(() => {
    if (quickAdd) {
      setQuickForm({ shiftType: "day", startTime: "08:00", endTime: "20:00", notes: "", overtime: false, onCall: false });
    }
  }, [quickAdd]);

  useEffect(() => {
    if (!editShift) return;
    setEditShiftForm({
      shiftDate: isoDateOnlyString(editShift.shift_date),
      startTime: editShift.start_time.slice(0, 5),
      endTime: editShift.end_time.slice(0, 5),
      notes: editShift.notes || "",
    });
  }, [editShift]);

  useEffect(() => {
    if (!rosterPick || !auth?.token) {
      setRosterOptions([]);
      setRosterOptionsLoading(false);
      setRosterFetchError(null);
      setRosterMode("assign");
      setNewRosterUser({ fullName: "", email: "", password: "", phone: "", rosterRole: "team_member" });
      return;
    }
    let cancelled = false;
    setRosterOptions([]);
    setRosterOptionsLoading(true);
    setRosterFetchError(null);
    const qs = new URLSearchParams({
      teamNumber: String(rosterPick.teamNumber),
      position: rosterPick.position,
    });
    void (async () => {
      try {
        const data = await apiRequest<AuthUser[]>(
          `/users/candidates?${qs.toString()}`,
          {},
          auth.token,
        );
        if (!cancelled) setRosterOptions(data.map(normalizeAuthUser));
      } catch (err) {
        if (!cancelled) {
          const message = err instanceof Error ? err.message : "Could not load people for this slot";
          if (message === "Invalid token" || message === "Missing token") {
            handleUnauthorized();
            return;
          }
          setRosterOptions([]);
          setRosterFetchError(message);
        }
      } finally {
        if (!cancelled) setRosterOptionsLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [rosterPick?.teamNumber, rosterPick?.position, auth?.token, handleUnauthorized]);

  async function handleAuthSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setLoading(true);
    setError("");
    setSuccess("");

    try {
      const raw = await apiRequest<{
        user: AuthUser;
        token: string;
        unread_holiday_outcome_count?: number;
        unread_holiday_outcomes?: UnreadHolidayOutcome[];
      }>("/auth/login", {
        method: "POST",
        body: JSON.stringify({ email: authForm.email, password: authForm.password }),
      });
      const normalized: AuthUser = normalizeAuthUser(raw.user);
      setAuth({ user: normalized, token: raw.token });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Authentication failed");
    } finally {
      setLoading(false);
    }
  }

  async function quickAddShift(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!auth || !quickAdd) return;
    setLoading(true);
    setError("");
    try {
      const { startTime, endTime } = quickAddResolvedTimes;
      const baseNote =
        quickForm.shiftType === "night"
          ? "Nights"
          : quickForm.shiftType === "day"
            ? "Day"
            : quickForm.shiftType === "rest_day"
              ? "Rest Day"
              : quickForm.shiftType === "cover"
                ? "Cover"
                : quickForm.shiftType === "holiday"
                  ? "Holiday"
              : quickForm.notes || "Training";
      const extraTags = [quickForm.overtime ? "Overtime" : "", quickForm.onCall ? "On-call" : ""]
        .filter(Boolean)
        .join(" · ");
      const notes = [baseNote, extraTags].filter(Boolean).join(" · ");
      await postOrPutShiftWithOverstaffConfirm(
        "POST",
        "/shifts",
        {
          userId: quickAdd.userId,
          shiftDate: isoDateOnlyString(quickAdd.date),
          startTime,
          endTime,
          notes,
        },
        auth.token,
      );
      setQuickAdd(null);
      setRosterPick(null);
      await loadData(auth.token, auth.user.role_name, weekStart, canEditShiftsInGrid);
      void refetchRosterProfile();
    } catch (err) {
      if (err instanceof ShiftWriteCancelled) {
        // User chose not to add when the line was already covered.
      } else {
        setError(err instanceof Error ? err.message : "Failed to create shift");
      }
    } finally {
      setLoading(false);
    }
  }

  async function saveProfile(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!auth) return;
    setLoading(true);
    setError("");
    setProfileStatus("Saving...");
    try {
      const body: {
        fullName: string;
        address: string;
        town: string;
        postcode: string;
        phone: string;
        annualHolidayAllowance?: number;
      } = {
        fullName: profileForm.fullName,
        address: profileForm.address,
        town: profileForm.town,
        postcode: profileForm.postcode,
        phone: profileForm.phone,
      };
      if (canEditHolidayAllowance) {
        const n = Number.parseInt(profileForm.annualHolidayAllowance, 10);
        if (Number.isNaN(n) || n < 0) {
          setError("Please enter a valid annual holiday allowance (0 or more days).");
          setProfileStatus("Save failed: invalid allowance.");
          return;
        }
        body.annualHolidayAllowance = n;
      }

      const refreshed = await apiRequest<UserProfile>(
        "/users/me/profile",
        {
          method: "PATCH",
          body: JSON.stringify(body),
        },
        auth.token,
      );
      setProfile(userProfileWithDefaults({ ...refreshed }));
      setProfileForm({
        fullName: refreshed.full_name,
        address: refreshed.address ?? "",
        town: refreshed.town ?? "",
        postcode: refreshed.postcode ?? "",
        phone: refreshed.phone ?? "",
        annualHolidayAllowance: String(refreshed.annual_holiday_allowance),
      });
      setAuth((prev) =>
        prev
          ? {
              ...prev,
              user: {
                ...prev.user,
                full_name: refreshed.full_name,
                phone: refreshed.phone,
                email: refreshed.email,
              },
            }
          : null,
      );
      setUsers((prev) =>
        prev.map((u) =>
          u.id === auth.user.id ? { ...u, full_name: refreshed.full_name, phone: refreshed.phone } : u,
        ),
      );
      setSuccess("Profile saved.");
      setProfileStatus("Saved.");
    } catch (err) {
      const message = err instanceof Error ? err.message : "Failed to update profile";
      setError(message);
      setProfileStatus(`Save failed: ${message}`);
    } finally {
      setLoading(false);
    }
  }

  async function submitHolidayRequest(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!auth) return;
    setLoading(true);
    setError("");
    setSuccess("");
    try {
      await apiRequest(
        "/users/me/holiday-requests",
        {
          method: "POST",
          body: JSON.stringify(holidayForm),
        },
        auth.token,
      );
      const [profileData, requests] = await Promise.all([
        apiRequest<UserProfile>("/users/me/profile", {}, auth.token),
        apiRequest<HolidayRequest[]>("/users/me/holiday-requests", {}, auth.token),
      ]);
      setProfile(userProfileWithDefaults({ ...profileData }));
      setHolidayRequests(requests);
      const mgr = auth.user.role_name === "admin" || auth.user.role_name === "manager";
      const sup = auth.user.role_name === "employee" && auth.user.team_position === "supervisor";
      if (mgr || sup) {
        const teamHol = await apiRequest<TeamHolidayRequest[]>("/users/holiday-requests", {}, auth.token);
        setTeamHolidayRequests(teamHol);
      }
      if (mgr) {
        const emailQueue = await apiRequest<TeamEmailChangeRequest[]>("/users/email-change-requests", {}, auth.token);
        setTeamEmailChangeRequests(emailQueue);
      }
      setHolidayForm((prev) => ({ ...prev, reason: "" }));
      setSuccess("Holiday request submitted.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to submit holiday request");
    } finally {
      setLoading(false);
    }
  }

  async function moveShiftToDate(date: string, rowUserId: string | null) {
    if (!auth || !draggingShift) return;
    if (!rowUserId || rowUserId !== draggingShift.user_id) return;
    setLoading(true);
    setError("");
    setSuccess("");
    try {
      await postOrPutShiftWithOverstaffConfirm(
        "PUT",
        `/shifts/${draggingShift.id}`,
        {
          userId: draggingShift.user_id,
          shiftDate: isoDateOnlyString(date),
          startTime: draggingShift.start_time.slice(0, 5),
          endTime: draggingShift.end_time.slice(0, 5),
          notes: draggingShift.notes,
        },
        auth.token,
      );
      await loadData(auth.token, auth.user.role_name, weekStart, canEditShiftsInGrid);
      void refetchRosterProfile();
    } catch (err) {
      if (err instanceof ShiftWriteCancelled) {
        /* user cancelled */
      } else {
        setError(err instanceof Error ? err.message : "Drag and drop update failed");
      }
    } finally {
      setDraggingShift(null);
      setLoading(false);
    }
  }

  async function saveEditedShift(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!auth || !editShift) return;
    setLoading(true);
    setError("");
    setSuccess("");
    try {
      await postOrPutShiftWithOverstaffConfirm(
        "PUT",
        `/shifts/${editShift.id}`,
        {
          userId: editShift.user_id,
          shiftDate: isoDateOnlyString(editShiftForm.shiftDate),
          startTime: editShiftForm.startTime,
          endTime: editShiftForm.endTime,
          notes: editShiftForm.notes,
        },
        auth.token,
      );
      setEditShift(null);
      setSuccess("Shift updated.");
      await loadData(auth.token, auth.user.role_name, weekStart, canEditShiftsInGrid);
      void refetchRosterProfile();
    } catch (err) {
      if (err instanceof ShiftWriteCancelled) {
        /* user cancelled */
      } else {
        setError(err instanceof Error ? err.message : "Failed to update shift");
      }
    } finally {
      setLoading(false);
    }
  }

  async function deleteShiftFromModal() {
    if (!auth || !editShift) return;
    setLoading(true);
    setError("");
    setSuccess("");
    try {
      await apiRequest(
        `/shifts/${editShift.id}`,
        {
          method: "DELETE",
        },
        auth.token,
      );
      setEditShift(null);
      setSuccess("Shift deleted.");
      await loadData(auth.token, auth.user.role_name, weekStart, canEditShiftsInGrid);
      void refetchRosterProfile();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete shift");
    } finally {
      setLoading(false);
    }
  }

  async function dismissHolidayOutcomes() {
    if (!auth) return;
    setError("");
    try {
      await apiRequest(
        "/users/me/holiday-outcomes/ack",
        { method: "POST", body: JSON.stringify({}) },
        auth.token,
      );
      const p = await apiRequest<UserProfile>("/users/me/profile", {}, auth.token);
      setProfile(userProfileWithDefaults({ ...p }));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not dismiss notifications");
    }
  }

  function openRotaToHoliday(isoYmd: string) {
    jumpToWeekContaining(isoYmd);
    setActiveTab("rota");
  }

  async function updateHolidayRequestStatus(requestId: string, status: "approved" | "rejected") {
    if (!auth) return;
    setLoading(true);
    setError("");
    try {
      await apiRequest(
        `/users/holiday-requests/${requestId}`,
        {
          method: "PATCH",
          body: JSON.stringify({ status }),
        },
        auth.token,
      );
      const [profileData, myRequests, allRequests] = await Promise.all([
        apiRequest<UserProfile>("/users/me/profile", {}, auth.token),
        apiRequest<HolidayRequest[]>("/users/me/holiday-requests", {}, auth.token),
        apiRequest<TeamHolidayRequest[]>("/users/holiday-requests", {}, auth.token),
      ]);
      setProfile(userProfileWithDefaults({ ...profileData }));
      setHolidayRequests(myRequests);
      setTeamHolidayRequests(allRequests);
      if (auth.user.role_name === "admin" || auth.user.role_name === "manager") {
        const emailQueue = await apiRequest<TeamEmailChangeRequest[]>("/users/email-change-requests", {}, auth.token);
        setTeamEmailChangeRequests(emailQueue);
      }
      await loadData(auth.token, auth.user.role_name, weekStart, canEditShiftsInGrid);
      setSuccess(`Holiday request set to ${status}.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update holiday request");
    } finally {
      setLoading(false);
    }
  }

  async function submitEmailChangeRequest(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!auth) return;
    setLoading(true);
    setError("");
    setEmailChangeMessage("");
    setSuccess("");
    try {
      await apiRequest(
        "/users/me/email-change-request",
        {
          method: "POST",
          body: JSON.stringify({ newEmail: emailChangeForm.newEmail.trim(), note: emailChangeForm.note.trim() }),
        },
        auth.token,
      );
      const p = await apiRequest<{ request: EmailChangeRow | null }>("/users/me/email-change-request", {}, auth.token);
      setMyEmailChange(p.request);
      setEmailChangeForm({ newEmail: "", note: "" });
      setSuccess("Email change request sent. A manager or admin will review it.");
      setEmailChangeMessage("Request submitted.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not submit email change request");
    } finally {
      setLoading(false);
    }
  }

  async function updateEmailChangeRequestStatus(id: string, status: "approved" | "rejected") {
    if (!auth) return;
    setLoading(true);
    setError("");
    setSuccess("");
    try {
      await apiRequest(
        `/users/email-change-requests/${id}`,
        { method: "PATCH", body: JSON.stringify({ status }) },
        auth.token,
      );
      const [queue, profileData] = await Promise.all([
        apiRequest<TeamEmailChangeRequest[]>("/users/email-change-requests", {}, auth.token),
        apiRequest<UserProfile>("/users/me/profile", {}, auth.token),
      ]);
      setTeamEmailChangeRequests(queue);
      setProfile(userProfileWithDefaults({ ...profileData }));
      await loadData(auth.token, auth.user.role_name, weekStart, canEditShiftsInGrid);
      setSuccess(
        status === "approved"
          ? "Email updated. Ask the person to use their new address next time they log in."
          : "Request rejected.",
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to update request");
    } finally {
      setLoading(false);
    }
  }

  function updatePatternCell(weekIndex: number, dayIndex: number, value: PatternCell) {
    setPatternBuilder((prev) => ({
      ...prev,
      patternWeeks: prev.patternWeeks.map((week, w) =>
        w === weekIndex ? week.map((cell, d) => (d === dayIndex ? value : cell)) : week,
      ),
    }));
  }

  function resetPatternBuilderToDefault() {
    setPatternBuilder((prev) => ({
      ...prev,
      patternWeeks: clonePatternWeeks(DEFAULT_PATTERN_WEEKS),
    }));
  }

  async function loadSavedPatternForTeam(teamNumber: number) {
    if (!auth || !isManager) return;
    setPatternLoading(true);
    try {
      const d = await apiRequest<{ patternWeeks: PatternWeeks; isDefault: boolean }>(
        `/users/rota-patterns/${teamNumber}`,
        {},
        auth.token,
      );
      setPatternBuilder((prev) => ({
        ...prev,
        teamNumber,
        patternWeeks: clonePatternWeeks(d.patternWeeks),
      }));
      setPatternIsDefaultForTeam(Boolean(d.isDefault));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load team pattern");
      setPatternBuilder((prev) => ({
        ...prev,
        teamNumber,
        patternWeeks: clonePatternWeeks(DEFAULT_PATTERN_WEEKS),
      }));
      setPatternIsDefaultForTeam(true);
    } finally {
      setPatternLoading(false);
    }
  }

  async function savePatternForTeam() {
    if (!auth || !isManager) return;
    setLoading(true);
    setError("");
    setSuccess("");
    try {
      const result = await apiRequest<{ message: string }>(
        `/users/rota-patterns/${patternBuilder.teamNumber}`,
        {
          method: "PUT",
          body: JSON.stringify({ patternWeeks: patternBuilder.patternWeeks }),
        },
        auth.token,
      );
      setPatternIsDefaultForTeam(false);
      setSuccess(result.message);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save team pattern");
    } finally {
      setLoading(false);
    }
  }

  async function applyPatternFromBuilder() {
    if (!auth || !isManager) return;
    if (patternBuilder.applyTo === "user" && !patternBuilder.singleUserId) {
      setError("Choose a person, or switch apply scope to the whole team.");
      return;
    }
    setLoading(true);
    setError("");
    setSuccess("");
    try {
      const { applyTo, singleUserId, ...payload } = patternBuilder;
      const result = await apiRequest<{ message: string }>(
        "/users/rota-populate-pattern",
        {
          method: "POST",
          body: JSON.stringify({
            ...payload,
            ...(applyTo === "user" && singleUserId ? { userId: singleUserId } : {}),
          }),
        },
        auth.token,
      );
      const seededWeekStart = startOfWeekSunday(new Date(`${patternBuilder.startDate}T00:00:00`));
      setWeekStart(seededWeekStart);
      await loadData(auth.token, auth.user.role_name, seededWeekStart, canEditShiftsInGrid);
      setSuccess(result.message);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to apply pattern");
    } finally {
      setLoading(false);
    }
  }

  async function deletePatternRotaFromBuilder() {
    if (!auth || !isManager) return;
    if (patternBuilder.applyTo === "user" && !patternBuilder.singleUserId) {
      setError("Choose a person to delete their rota pattern range.");
      return;
    }
    const targetLabel =
      patternBuilder.applyTo === "user"
        ? "this selected user"
        : `all users in Team ${patternBuilder.teamNumber}`;
    if (!window.confirm(`Delete generated pattern shifts for ${targetLabel}?`)) return;
    setLoading(true);
    setError("");
    setSuccess("");
    try {
      const result = await apiRequest<{ message: string }>(
        "/users/rota-delete-pattern",
        {
          method: "POST",
          body: JSON.stringify({
            teamNumber: patternBuilder.teamNumber,
            startDate: patternBuilder.startDate,
            cycleCount: patternBuilder.cycleCount,
            ...(patternBuilder.applyTo === "user" && patternBuilder.singleUserId
              ? { userId: patternBuilder.singleUserId }
              : {}),
          }),
        },
        auth.token,
      );
      const seededWeekStart = startOfWeekSunday(new Date(`${patternBuilder.startDate}T00:00:00`));
      setWeekStart(seededWeekStart);
      await loadData(auth.token, auth.user.role_name, seededWeekStart, canEditShiftsInGrid);
      setSuccess(result.message);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not delete pattern range");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (!auth || !isManager) return;
    void loadSavedPatternForTeam(patternBuilder.teamNumber);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [auth, isManager, patternBuilder.teamNumber]);

  async function runWeeklyOvertimeEmail() {
    if (!auth || !isManager) return;
    setLoading(true);
    setError("");
    setSuccess("");
    try {
      const result = await apiRequest<{
        weekFrom: string;
        weekTo: string;
        shiftCount: number;
        emailed: boolean;
        message: string;
      }>(
        "/overtime/digest/run",
        { method: "POST" },
        auth.token,
      );
      await loadData(auth.token, auth.user.role_name, weekStart, canEditShiftsInGrid);
      void refetchMyProfile();
      void loadOvertimeQueue();
      setSuccess(
        result.emailed
          ? `${result.message} (week ${result.weekFrom} → ${result.weekTo})`
          : result.message,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Overtime email failed");
    } finally {
      setLoading(false);
    }
  }

  async function approveOvertimeForReport(shift: ShiftRow) {
    if (!auth) return;
    setLoading(true);
    setError("");
    setSuccess("");
    try {
      await apiRequest(`/shifts/${shift.id}/approve-overtime`, { method: "POST" }, auth.token);
      await loadData(auth.token, auth.user.role_name, weekStart, canEditShiftsInGrid);
      void refetchRosterProfile();
      if (isManager) void loadOvertimeQueue();
      setSuccess("Overtime approved for payment.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not approve overtime for payment");
    } finally {
      setLoading(false);
    }
  }

  async function assignPersonToRosterSlot(selectedUserId: string) {
    if (!auth || !rosterPick) return;
    setLoading(true);
    setError("");
    try {
      await apiRequest(
        `/users/${selectedUserId}/roster`,
        {
          method: "PATCH",
          body: JSON.stringify({
            teamNumber: rosterPick.teamNumber,
            teamPosition: rosterPick.position,
          }),
        },
        auth.token,
      );
      setUsers((prev) =>
        prev.map((u) => {
          if (u.team_number === rosterPick.teamNumber && u.team_position === rosterPick.position && u.id !== selectedUserId) {
            return { ...u, team_number: null, team_position: null };
          }
          if (u.id === selectedUserId) {
            return { ...u, team_number: rosterPick.teamNumber, team_position: rosterPick.position };
          }
          return u;
        }),
      );
      setRosterPick(null);
      await loadData(auth.token, auth.user.role_name, weekStart, canEditShiftsInGrid);
      void refetchRosterProfile();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Roster update failed");
    } finally {
      setLoading(false);
    }
  }

  async function clearRosterSlotFromModal() {
    if (!auth || !rosterPick) return;
    const current = rosterUsers.find(
      (u) => u.team_number === rosterPick.teamNumber && u.team_position === rosterPick.position,
    );
    if (!current) {
      setRosterPick(null);
      return;
    }
    setLoading(true);
    setError("");
    try {
      await apiRequest(
        `/users/${current.id}/roster`,
        {
          method: "PATCH",
          body: JSON.stringify({ teamNumber: null, teamPosition: null }),
        },
        auth.token,
      );
      setRosterPick(null);
      await loadData(auth.token, auth.user.role_name, weekStart, canEditShiftsInGrid);
      void refetchRosterProfile();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Roster update failed");
    } finally {
      setLoading(false);
    }
  }

  async function createUserForRosterSlot(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!auth || !rosterPick) return;
    setLoading(true);
    setError("");
    setSuccess("");
    try {
      await apiRequest(
        "/users/roster-create",
        {
          method: "POST",
          body: JSON.stringify({
            fullName: newRosterUser.fullName,
            email: newRosterUser.email,
            password: newRosterUser.password,
            phone: newRosterUser.phone,
            teamNumber: rosterPick.teamNumber,
            rosterRole: newRosterUser.rosterRole,
            preferredMemberSlot:
              rosterPick.position === "member_1" || rosterPick.position === "member_2" ? rosterPick.position : null,
          }),
        },
        auth.token,
      );
      setSuccess("New user created and assigned.");
      setRosterPick(null);
      setRosterMode("assign");
      setNewRosterUser({ fullName: "", email: "", password: "", phone: "", rosterRole: "team_member" });
      await loadData(auth.token, auth.user.role_name, weekStart, canEditShiftsInGrid);
      void refetchRosterProfile();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create user for this slot");
    } finally {
      setLoading(false);
    }
  }

  function canDeleteUser(target: AuthUser): boolean {
    if (!auth) return false;
    if (target.id === auth.user.id) return false;
    if (isManager) {
      return target.role_name !== "admin" && target.role_name !== "manager";
    }
    if (!isSupervisor) return false;
    if (target.role_name !== "employee") return false;
    if (target.team_number !== auth.user.team_number) return false;
    return target.team_position === "operator" || target.team_position === "member_1" || target.team_position === "member_2";
  }

  function canEditUser(target: AuthUser): boolean {
    return canDeleteUser(target);
  }

  async function deleteUser(target: AuthUser) {
    if (!auth) return;
    if (!window.confirm(`Delete user ${target.full_name}? This cannot be undone.`)) return;
    setLoading(true);
    setError("");
    setSuccess("");
    try {
      await apiRequest(`/users/${target.id}`, { method: "DELETE" }, auth.token);
      const [directory, roster] = await Promise.all([
        isManager ? apiRequest<AuthUser[]>("/users", {}, auth.token) : apiRequest<AuthUser[]>("/users/my-team", {}, auth.token),
        apiRequest<AuthUser[]>("/users/rota-view", {}, auth.token),
      ]);
      setAdminDirectoryUsers(directory.map(normalizeAuthUser));
      setUsers(roster.map(normalizeAuthUser));
      setSuccess("User removed");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not delete user");
    } finally {
      setLoading(false);
    }
  }

  function startEditUser(target: AuthUser) {
    setAdminEditingUserId(target.id);
    setAdminEditForm({
      fullName: target.full_name,
      email: target.email,
      phone: target.phone ?? "",
    });
  }

  function cancelEditUser() {
    setAdminEditingUserId(null);
    setAdminEditForm({ fullName: "", email: "", phone: "" });
  }

  async function saveEditedUser(target: AuthUser) {
    if (!auth) return;
    setLoading(true);
    setError("");
    setSuccess("");
    try {
      await apiRequest(
        `/users/${target.id}`,
        {
          method: "PATCH",
          body: JSON.stringify({
            fullName: adminEditForm.fullName,
            email: adminEditForm.email,
            phone: adminEditForm.phone,
          }),
        },
        auth.token,
      );
      const [directory, roster] = await Promise.all([
        isManager ? apiRequest<AuthUser[]>("/users", {}, auth.token) : apiRequest<AuthUser[]>("/users/my-team", {}, auth.token),
        apiRequest<AuthUser[]>("/users/rota-view", {}, auth.token),
      ]);
      setAdminDirectoryUsers(directory.map(normalizeAuthUser));
      setUsers(roster.map(normalizeAuthUser));
      setSuccess("User details updated");
      cancelEditUser();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update user");
    } finally {
      setLoading(false);
    }
  }

  async function repopulateUserFromUsersTab(target: AuthUser) {
    if (!auth) return;
    if (!adminRepopulateConfirmed) {
      setError("Tick the confirmation box before repopulating this user's rota.");
      return;
    }
    const draft = adminRepopulateDrafts[target.id] ?? {
      startDate: toLocalISODate(new Date()),
      cycleCount: 11,
      teamNumber: target.team_number ?? 1,
    };
    setLoading(true);
    setError("");
    setSuccess("");
    try {
      const result = await apiRequest<{ message: string }>(
        "/users/rota-populate-pattern",
        {
          method: "POST",
          body: JSON.stringify({
            teamNumber: draft.teamNumber,
            startDate: draft.startDate,
            cycleCount: draft.cycleCount,
            patternWeeks: DEFAULT_PATTERN_WEEKS.map((w) => [...w]),
            userId: target.id,
          }),
        },
        auth.token,
      );
      const seededWeekStart = startOfWeekSunday(new Date(`${draft.startDate}T00:00:00`));
      setWeekStart(seededWeekStart);
      await loadData(auth.token, auth.user.role_name, seededWeekStart, canEditShiftsInGrid);
      setSuccess(result.message);
      setAdminRepopulateTargetId(null);
      setAdminRepopulateConfirmed(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not repopulate user rota");
    } finally {
      setLoading(false);
    }
  }

  async function deleteUserPatternFromUsersTab(target: AuthUser) {
    if (!auth) return;
    if (!adminRepopulateConfirmed) {
      setError("Tick the confirmation box before deleting this user's shift pattern.");
      return;
    }
    const draft = adminRepopulateDrafts[target.id] ?? {
      startDate: toLocalISODate(new Date()),
      cycleCount: 11,
      teamNumber: target.team_number ?? 1,
    };
    setLoading(true);
    setError("");
    setSuccess("");
    try {
      const result = await apiRequest<{ message: string }>(
        "/users/rota-delete-user-pattern",
        {
          method: "POST",
          body: JSON.stringify({
            userId: target.id,
            startDate: draft.startDate,
            cycleCount: draft.cycleCount,
            teamNumber: draft.teamNumber,
          }),
        },
        auth.token,
      );
      const seededWeekStart = startOfWeekSunday(new Date(`${draft.startDate}T00:00:00`));
      setWeekStart(seededWeekStart);
      await loadData(auth.token, auth.user.role_name, seededWeekStart, canEditShiftsInGrid);
      setSuccess(result.message);
      setAdminRepopulateTargetId(null);
      setAdminRepopulateConfirmed(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not delete user shift pattern");
    } finally {
      setLoading(false);
    }
  }

  function isTeamEmployee(u: AuthUser) {
    return u.role_name === "employee";
  }

  function assignDraftForUser(u: AuthUser) {
    const existing = adminAssignDrafts[u.id];
    if (existing) return existing;
    return {
      teamNumber:
        u.team_number == null ? "" : (String(u.team_number) as "1" | "2" | "3" | "4" | "5"),
      teamPosition: (u.team_position ?? "") as "" | TeamPosition,
    };
  }

  function updateAssignDraft(userId: string, patch: Partial<{ teamNumber: "" | "1" | "2" | "3" | "4" | "5"; teamPosition: "" | TeamPosition }>) {
    setAdminAssignDrafts((prev) => ({
      ...prev,
      [userId]: {
        ...(prev[userId] ?? { teamNumber: "", teamPosition: "" }),
        ...patch,
      },
    }));
  }

  async function saveAdminAssignment(u: AuthUser) {
    if (!auth) return;
    const draft = assignDraftForUser(u);
    const hasTeam = draft.teamNumber !== "";
    const hasPosition = draft.teamPosition !== "";
    if (hasTeam !== hasPosition) {
      setError("Team and seat must both be set (or both cleared).");
      return;
    }
    setLoading(true);
    setError("");
    try {
      await apiRequest(
        `/users/${u.id}/roster`,
        {
          method: "PATCH",
          body: JSON.stringify({
            teamNumber: hasTeam ? Number(draft.teamNumber) : null,
            teamPosition: hasPosition ? draft.teamPosition : null,
          }),
        },
        auth.token,
      );
      const [directory, roster] = await Promise.all([
        isManager ? apiRequest<AuthUser[]>("/users", {}, auth.token) : apiRequest<AuthUser[]>("/users/my-team", {}, auth.token),
        apiRequest<AuthUser[]>("/users/rota-view", {}, auth.token),
      ]);
      setAdminDirectoryUsers(directory.map(normalizeAuthUser));
      setUsers(roster.map(normalizeAuthUser));
      setSuccess("User assignment updated");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update assignment");
    } finally {
      setLoading(false);
    }
  }

  async function createUserFromAdminUsers(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!auth) return;
    setLoading(true);
    setError("");
    setSuccess("");
    try {
      await apiRequest(
        "/users/roster-create",
        {
          method: "POST",
          body: JSON.stringify({
            fullName: adminCreateForm.fullName,
            email: adminCreateForm.email,
            password: adminCreateForm.password,
            phone: adminCreateForm.phone,
            teamNumber: adminCreateForm.teamNumber,
            rosterRole: adminCreateForm.rosterRole,
          }),
        },
        auth.token,
      );
      const [directory, roster] = await Promise.all([
        isManager ? apiRequest<AuthUser[]>("/users", {}, auth.token) : apiRequest<AuthUser[]>("/users/my-team", {}, auth.token),
        apiRequest<AuthUser[]>("/users/rota-view", {}, auth.token),
      ]);
      setAdminDirectoryUsers(directory.map(normalizeAuthUser));
      setUsers(roster.map(normalizeAuthUser));
      setAdminCreateForm({
        fullName: "",
        email: "",
        password: "",
        phone: "",
        teamNumber: auth.user.team_number ?? 1,
        rosterRole: "team_member",
      });
      setSuccess("User created");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not create user");
    } finally {
      setLoading(false);
    }
  }

  function logout() {
    setAuth(null);
    setUsers([]);
    setShifts([]);
    setActiveTab("rota");
    localStorage.removeItem("rota_auth");
  }

  function shiftWeek(delta: number) {
    setWeekStart((w) => addDays(w, delta * 7));
  }

  function jumpToWeekContaining(isoDate: string) {
    const s = isoDateOnlyString(isoDate);
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
    if (!m) return;
    const y = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    if (!y || !month || !day) return;
    setWeekStart(startOfWeekSunday(new Date(y, month - 1, day)));
  }

  if (!auth) {
    return (
      <main className="min-h-screen bg-slate-950 text-slate-100 flex items-center justify-center px-4 py-8">
        <section className="w-full max-w-md rounded-2xl bg-slate-900 border border-slate-800 p-6 sm:p-8 space-y-5">
          <h1 className="text-2xl font-bold">DB Cargo Rota</h1>
          <p className="text-sm text-slate-300">Secure login for managers and employees.</p>
          <form onSubmit={handleAuthSubmit} className="space-y-3">
            <input
              className="w-full rounded-md bg-slate-800 px-3 py-2"
              placeholder="Email"
              type="email"
              value={authForm.email}
              onChange={(event) => setAuthForm({ ...authForm, email: event.target.value })}
              required
            />
            <input
              className="w-full rounded-md bg-slate-800 px-3 py-2"
              placeholder="Password"
              type="password"
              value={authForm.password}
              onChange={(event) => setAuthForm({ ...authForm, password: event.target.value })}
              required
            />
            <button className="w-full rounded-md bg-blue-600 py-2 font-semibold hover:bg-blue-500" disabled={loading}>
              {loading ? "Please wait..." : "Login"}
            </button>
          </form>
          <p className="text-xs text-slate-400">Accounts are created by a manager or supervisor.</p>
          {error && <p className="text-sm text-red-400">{error}</p>}
        </section>
      </main>
    );
  }

  return (
    <main className="min-h-screen bg-slate-950 text-slate-100 p-4 sm:p-6">
      <div className="mx-auto max-w-7xl space-y-6">
        <header className="rounded-xl border border-slate-800 bg-slate-900 p-4 flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h1 className="text-xl sm:text-2xl font-bold">DB Cargo Rota</h1>
            <p className="text-sm text-slate-300">
              {auth.user.full_name} · {auth.user.role_name}
              {auth.user.team_number != null && (
                <span className="text-slate-400"> · Team {auth.user.team_number}</span>
              )}
            </p>
            <p className="text-sm text-slate-400 break-all" title="Account email (login)">
              <span className="text-slate-500">Email </span>
              {auth.user.email}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-1">
              <button
                type="button"
                className="px-2 py-1.5 text-sm hover:bg-slate-700 rounded"
                onClick={() => shiftWeek(-1)}
              >
                ← Week
              </button>
              <span className="px-2 text-xs text-slate-300 whitespace-nowrap">
                {toLocalISODate(weekStart)} → {toLocalISODate(addDays(weekStart, 6))}
              </span>
              <button
                type="button"
                className="px-2 py-1.5 text-sm hover:bg-slate-700 rounded"
                onClick={() => shiftWeek(1)}
              >
                Week →
              </button>
            </div>
            <button
              type="button"
              className="rounded-md bg-slate-800 px-3 py-2 text-sm"
              onClick={() => setWeekStart(startOfWeekSunday(new Date()))}
            >
              This week
            </button>
            <label
              className="flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-800 px-2 py-1.5 text-sm"
              title="Open the rota week (Sun–Sat) that contains this date"
            >
              <span className="text-slate-400 text-xs sm:text-sm whitespace-nowrap">Jump to</span>
              <PickerField
                id="rota-jump-date"
                className="rounded bg-slate-900 border border-slate-600 px-1.5 py-0.5 text-slate-100 text-sm min-w-0 w-[8.5rem] sm:w-36"
                type="date"
                value={toLocalISODate(weekStart)}
                onChange={(e) => {
                  if (e.target.value) jumpToWeekContaining(e.target.value);
                }}
                aria-label="Jump to rota week containing date"
              />
            </label>
            <button
              type="button"
              className={`rounded-md px-3 py-2 text-sm ${activeTab === "rota" ? "bg-slate-600 text-white" : "bg-slate-800 hover:bg-slate-700"}`}
              onClick={() => setActiveTab("rota")}
            >
              Rota
            </button>
            <button
              type="button"
              className={`rounded-md px-3 py-2 text-sm ${activeTab === "profile" ? "bg-slate-600 text-white" : "bg-slate-800 hover:bg-slate-700"}`}
              onClick={() => setActiveTab("profile")}
            >
              Profile
            </button>
            {canAccessAdmin && (
              <button
                type="button"
                className={`rounded-md px-3 py-2 text-sm ${activeTab === "admin" ? "bg-slate-600 text-white" : "bg-slate-800 hover:bg-slate-700"}`}
                onClick={() => {
                  setActiveTab("admin");
                  setAdminSubTab("users");
                }}
              >
                Admin
              </button>
            )}
            <button className="rounded-md bg-red-600 px-3 py-2 text-sm" onClick={logout}>
              Logout
            </button>
          </div>
        </header>

        {canAccessAdmin && profile && (profile.review_pending_holiday_requests ?? 0) > 0 && (
            <div
              className="rounded-xl border border-sky-500/45 bg-sky-950/35 px-4 py-3 text-sm text-sky-50 space-y-2"
              role="status"
              aria-live="polite"
            >
              <div className="font-medium">Items need your attention</div>
              <ul className="list-disc pl-5 space-y-1 text-sky-100/90">
                <li>
                  {(profile.review_pending_holiday_requests ?? 0) === 1
                    ? "1 holiday request is waiting for a decision"
                    : `${profile.review_pending_holiday_requests} holiday requests are waiting for a decision`}
                </li>
              </ul>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className="rounded-md bg-sky-700 px-3 py-1.5 text-xs font-medium hover:bg-sky-600"
                  onClick={() => {
                    setAdminSubTab("holidays");
                    setActiveTab("admin");
                  }}
                >
                  Open Admin
                </button>
              </div>
            </div>
          )}

        {profile && profile.unread_holiday_outcome_count > 0 && (
          <div
            className="rounded-xl border border-amber-500/50 bg-amber-950/40 px-4 py-3 text-sm text-amber-100 space-y-2"
            role="status"
            aria-live="polite"
          >
            <div className="font-medium">Holiday request updates</div>
            <ul className="list-disc pl-5 space-y-1 text-amber-100/90">
              {profile.unread_holiday_outcomes.map((o) => (
                <li key={o.id}>
                  {o.status === "approved" ? "Approved" : "Rejected"}: {formatUkDate(o.start_date)} to{" "}
                  {formatUkDate(o.end_date)}
                  {o.status === "approved" && o.allowance_days_deducted != null && (
                    <span className="text-amber-200/80">
                      {" "}
                      — {o.allowance_days_deducted} day{o.allowance_days_deducted === 1 ? "" : "s"} deducted
                      (from your allowance in that range)
                    </span>
                  )}
                </li>
              ))}
            </ul>
            <p className="text-xs text-amber-200/70">
              Open the Rota tab and go to the week that contains those dates to see changes. Dismiss this when
              you have read it.
            </p>
            <div className="flex flex-wrap gap-2">
              {profile.unread_holiday_outcomes[0] && (
                <button
                  type="button"
                  className="rounded-md bg-amber-700 px-3 py-1.5 text-xs font-medium hover:bg-amber-600"
                  onClick={() => openRotaToHoliday(profile.unread_holiday_outcomes[0]!.start_date)}
                >
                  Open first on rota
                </button>
              )}
              <button
                type="button"
                className="rounded-md border border-amber-400/40 px-3 py-1.5 text-xs hover:bg-amber-900/50"
                onClick={() => void dismissHolidayOutcomes()}
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        {activeTab === "profile" && (
          <section className="rounded-xl border border-slate-800 bg-slate-900 p-4 space-y-4">
            <h2 className="font-semibold">Profile</h2>
            <div>
              <h3 className="text-sm font-medium text-slate-200 mb-2">User</h3>
              <form onSubmit={saveProfile} className="grid gap-2 sm:grid-cols-2">
                <label className="text-xs text-slate-400 sm:col-span-2">
                  Name
                  <input
                    className="mt-1 w-full rounded-md bg-slate-800 px-3 py-2 text-slate-100"
                    value={profileForm.fullName}
                    onChange={(event) => setProfileForm((prev) => ({ ...prev, fullName: event.target.value }))}
                    placeholder="Full name"
                    required
                    autoComplete="name"
                  />
                </label>
                <label className="text-xs text-slate-400 sm:col-span-2">
                  Address
                  <input
                    className="mt-1 w-full rounded-md bg-slate-800 px-3 py-2 text-slate-100"
                    value={profileForm.address}
                    onChange={(event) => setProfileForm((prev) => ({ ...prev, address: event.target.value }))}
                    placeholder="Street, building, etc."
                    autoComplete="street-address"
                  />
                </label>
                <label className="text-xs text-slate-400">
                  Town
                  <input
                    className="mt-1 w-full rounded-md bg-slate-800 px-3 py-2 text-slate-100"
                    value={profileForm.town}
                    onChange={(event) => setProfileForm((prev) => ({ ...prev, town: event.target.value }))}
                    placeholder="Town or city"
                    autoComplete="address-level2"
                  />
                </label>
                <label className="text-xs text-slate-400">
                  Postcode
                  <input
                    className="mt-1 w-full rounded-md bg-slate-800 px-3 py-2 text-slate-100"
                    value={profileForm.postcode}
                    onChange={(event) => setProfileForm((prev) => ({ ...prev, postcode: event.target.value }))}
                    placeholder="Postcode"
                    autoComplete="postal-code"
                  />
                </label>
                <label className="flex flex-col gap-1 text-xs text-slate-400 sm:col-span-2">
                  <span className="text-slate-400">Telephone</span>
                  <input
                    className="w-full max-w-md rounded-md bg-slate-800 px-3 py-2 text-slate-100"
                    value={profileForm.phone}
                    onChange={(event) => setProfileForm((prev) => ({ ...prev, phone: event.target.value }))}
                    placeholder="Phone number"
                    type="tel"
                    autoComplete="tel"
                  />
                </label>
                <div className="text-xs text-slate-400 sm:col-span-2 space-y-1">
                  <p>
                    <span className="text-slate-500">Email (login) </span>
                    <span className="text-sm text-slate-200 break-all">{auth.user.email}</span>
                  </p>
                  <p className="text-slate-500">To change the address you log in with, use the form below (reviewed by a manager).</p>
                </div>
                {profile && (
                  <div className="sm:col-span-2 space-y-2">
                    <h3 className="text-sm font-medium text-slate-200">Holiday allowance</h3>
                    {canEditHolidayAllowance ? (
                      <label className="text-xs text-slate-400 block max-w-xs">
                        Annual days
                        <input
                          className="mt-1 w-full rounded-md bg-slate-800 px-3 py-2 text-slate-100"
                          type="number"
                          min={0}
                          max={365}
                          value={profileForm.annualHolidayAllowance}
                          onChange={(event) =>
                            setProfileForm((prev) => ({ ...prev, annualHolidayAllowance: event.target.value }))
                          }
                        />
                        <p className="text-slate-500 mt-1 text-xs">
                          Used: {profile.holidays_taken} · Remaining: {profile.holidays_remaining}
                        </p>
                      </label>
                    ) : (
                      <p className="text-sm text-slate-300">
                        Allowance: {profile.annual_holiday_allowance} days per year · Used: {profile.holidays_taken} ·
                        Remaining: {profile.holidays_remaining}
                      </p>
                    )}
                    <p className="text-xs text-slate-500 max-w-lg">
                      “Used” counts approved holidays by the shifts you had in the rota in that date range: rest days
                      and empty days in the request window do not use allowance. Calendar span in your request is still
                      shown for reference.
                    </p>
                  </div>
                )}
                <div className="sm:col-span-2 flex items-center gap-3 pt-1">
                  <button
                    type="submit"
                    className="rounded-md bg-blue-600 px-3 py-2 text-sm font-semibold hover:bg-blue-500 disabled:opacity-50"
                    disabled={loading}
                  >
                    {loading ? "Saving..." : "Save profile"}
                  </button>
                  {profileStatus && (
                    <span
                      className={`text-sm ${profileStatus.startsWith("Saved") ? "text-emerald-400" : "text-amber-300"}`}
                    >
                      {profileStatus}
                    </span>
                  )}
                </div>
              </form>
              <div className="mt-4 rounded-lg border border-slate-800 bg-slate-950/50 p-3 space-y-3 max-w-2xl">
                <h4 className="text-sm font-medium text-slate-200">Request an email change</h4>
                {myEmailChange ? (
                  <p className="text-sm text-amber-200/90">
                    Pending: change to <span className="font-mono">{myEmailChange.new_email}</span>
                    {myEmailChange.note && (
                      <span className="block text-slate-400 text-xs mt-1">Note: {myEmailChange.note}</span>
                    )}
                  </p>
                ) : (
                  <form onSubmit={submitEmailChangeRequest} className="space-y-2 max-w-md">
                    <input
                      className="w-full rounded-md bg-slate-800 px-3 py-2 text-slate-100"
                      type="email"
                      value={emailChangeForm.newEmail}
                      onChange={(e) => setEmailChangeForm((f) => ({ ...f, newEmail: e.target.value }))}
                      placeholder="New email address"
                      required
                      autoComplete="email"
                    />
                    <input
                      className="w-full rounded-md bg-slate-800 px-3 py-2 text-slate-100"
                      value={emailChangeForm.note}
                      onChange={(e) => setEmailChangeForm((f) => ({ ...f, note: e.target.value }))}
                      placeholder="Note for admin (optional)"
                    />
                    <button
                      type="submit"
                      className="rounded-md bg-slate-600 px-3 py-1.5 text-sm hover:bg-slate-500 disabled:opacity-50"
                      disabled={loading}
                    >
                      Submit request
                    </button>
                  </form>
                )}
                {emailChangeMessage && <p className="text-sm text-emerald-400">{emailChangeMessage}</p>}
              </div>
            </div>
            <form onSubmit={submitHolidayRequest} className="grid gap-2 sm:grid-cols-2">
              <h3 className="text-sm font-medium text-slate-200 sm:col-span-2">Request holiday</h3>
              <label className="text-xs text-slate-400">
                Start date
                <PickerField
                  className="mt-1 w-full rounded-md bg-slate-800 px-3 py-2"
                  type="date"
                  value={holidayForm.startDate}
                  onChange={(event) => {
                    const v = event.target.value;
                    setHolidayForm((prev) => ({
                      ...prev,
                      startDate: v,
                      endDate: v ? addOneLocalCalendarDay(v) : prev.endDate,
                    }));
                  }}
                  required
                />
              </label>
              <label className="text-xs text-slate-400">
                End date
                <PickerField
                  className="mt-1 w-full rounded-md bg-slate-800 px-3 py-2"
                  type="date"
                  value={holidayForm.endDate}
                  onChange={(event) => setHolidayForm((prev) => ({ ...prev, endDate: event.target.value }))}
                  required
                />
              </label>
              <label className="text-xs text-slate-400 sm:col-span-2">
                Reason
                <input
                  className="mt-1 w-full rounded-md bg-slate-800 px-3 py-2"
                  value={holidayForm.reason}
                  onChange={(event) => setHolidayForm((prev) => ({ ...prev, reason: event.target.value }))}
                  placeholder="Optional"
                />
              </label>
              <div className="sm:col-span-2">
                <button className="rounded-md bg-emerald-600 px-3 py-2 text-sm font-semibold hover:bg-emerald-500" disabled={loading}>
                  Request holiday
                </button>
              </div>
            </form>
            <div className="space-y-2">
              <h3 className="text-sm font-medium text-slate-200">My holiday requests</h3>
              {holidayRequests.length === 0 ? (
                <p className="text-sm text-slate-400">No holiday requests yet.</p>
              ) : (
                <ul className="space-y-2">
                  {holidayRequests.slice(0, 8).map((request) => (
                    <li key={request.id} className="rounded-md bg-slate-800 p-3 text-sm">
                      <p className="font-medium">
                        {formatUkDate(request.start_date)} to {formatUkDate(request.end_date)} (
                        {request.requested_days} day{request.requested_days === 1 ? "" : "s"})
                      </p>
                      <p className="text-slate-300 capitalize">Status: {request.status}</p>
                      {request.status === "approved" &&
                        (request.approved_by_name || request.approved_at || request.approved_by) && (
                          <p className="text-slate-400 text-xs">
                            Approved
                            {request.approved_by_name ? ` by ${request.approved_by_name}` : ""}
                            {request.approved_at ? ` on ${formatUkDateTime(request.approved_at)}` : ""}
                          </p>
                        )}
                      {request.status === "approved" && request.allowance_days_deducted != null && (
                        <p className="text-slate-500 text-xs">
                          Allowance: {request.allowance_days_deducted} day
                          {request.allowance_days_deducted === 1 ? "" : "s"} counted from your allowance
                          {request.requested_days !== request.allowance_days_deducted && (
                            <span> (request was {request.requested_days} calendar day span)</span>
                          )}
                        </p>
                      )}
                      {request.reason && <p className="text-slate-400">{request.reason}</p>}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </section>
        )}

        {activeTab === "admin" && canAccessAdmin && (
          <section className="rounded-xl border border-slate-800 bg-slate-900 p-4 space-y-4">
            <div>
              <h2 className="font-semibold text-lg">Admin</h2>
              <p className="text-sm text-slate-400 mt-1">
                {isManager
                  ? "Review holiday and email change requests, manage reporting, and see everyone in the rota system."
                  : "Review holiday requests and people on your team. Email changes and pattern seeding are handled by a manager or admin."}
              </p>
            </div>

            <div
              className="flex flex-wrap gap-1 border-b border-slate-800 pb-2"
              role="tablist"
              aria-label="Admin sections"
            >
              {adminSubTabs.map((t) => (
                <button
                  key={t.id}
                  type="button"
                  role="tab"
                  id={`admin-tab-${t.id}`}
                  aria-selected={adminSubTab === t.id}
                  className={`rounded-t-md px-3 py-2 text-sm font-medium transition-colors ${
                    adminSubTab === t.id
                      ? "bg-slate-800 text-slate-100 border border-b-0 border-slate-600 -mb-px"
                      : "text-slate-400 hover:text-slate-200 hover:bg-slate-800/50"
                  }`}
                  onClick={() => setAdminSubTab(t.id)}
                >
                  {t.label}
                </button>
              ))}
            </div>

            {adminSubTab === "users" && (
              <div className="space-y-2 pt-1" role="tabpanel" aria-labelledby="admin-tab-users">
                <h3 className="text-sm font-medium text-slate-200">
                  {isManager ? "People (all teams)" : `Team ${auth.user.team_number ?? "—"} people`}
                </h3>
                <form onSubmit={createUserFromAdminUsers} className="rounded-md border border-slate-800 bg-slate-950/40 p-3 space-y-2">
                  <p className="text-xs text-slate-400">Add and assign user</p>
                  <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                    <input
                      className="w-full rounded-md bg-slate-800 px-3 py-2 text-sm"
                      placeholder="Full name"
                      value={adminCreateForm.fullName}
                      onChange={(event) => setAdminCreateForm((prev) => ({ ...prev, fullName: event.target.value }))}
                      required
                    />
                    <input
                      className="w-full rounded-md bg-slate-800 px-3 py-2 text-sm"
                      placeholder="Email"
                      type="email"
                      value={adminCreateForm.email}
                      onChange={(event) => setAdminCreateForm((prev) => ({ ...prev, email: event.target.value }))}
                      required
                    />
                    <input
                      className="w-full rounded-md bg-slate-800 px-3 py-2 text-sm"
                      placeholder="Temporary password (min 8 chars)"
                      type="password"
                      value={adminCreateForm.password}
                      onChange={(event) => setAdminCreateForm((prev) => ({ ...prev, password: event.target.value }))}
                      required
                    />
                    <input
                      className="w-full rounded-md bg-slate-800 px-3 py-2 text-sm"
                      placeholder="Phone (optional)"
                      value={adminCreateForm.phone}
                      onChange={(event) => setAdminCreateForm((prev) => ({ ...prev, phone: event.target.value }))}
                    />
                    <select
                      className="w-full min-h-10 rounded-md bg-slate-800 px-3 py-2 text-sm"
                      value={adminCreateForm.teamNumber}
                      onChange={(event) =>
                        setAdminCreateForm((prev) => ({ ...prev, teamNumber: Number(event.target.value) }))
                      }
                    >
                      {[1, 2, 3, 4, 5].map((n) => (
                        <option key={n} value={n}>
                          Team {n}
                        </option>
                      ))}
                    </select>
                    <select
                      className="w-full min-h-10 rounded-md bg-slate-800 px-3 py-2 text-sm"
                      value={adminCreateForm.rosterRole}
                      onChange={(event) =>
                        setAdminCreateForm((prev) => ({
                          ...prev,
                          rosterRole: event.target.value as "supervisor" | "operator" | "team_member",
                        }))
                      }
                    >
                      {isManager && <option value="supervisor">Supervisor</option>}
                      <option value="operator">Operator</option>
                      <option value="team_member">Team member</option>
                    </select>
                  </div>
                  <button
                    type="submit"
                    disabled={loading}
                    className="rounded-md bg-blue-600 px-3 py-2 text-sm font-semibold hover:bg-blue-500 disabled:opacity-50"
                  >
                    Add user
                  </button>
                </form>
                {(() => {
                  const managers = adminDirectoryUsers.filter((u) => u.role_name === "admin" || u.role_name === "manager");
                  const supervisors = adminDirectoryUsers.filter(
                    (u) => u.role_name === "employee" && u.team_position === "supervisor",
                  );
                  const operators = adminDirectoryUsers.filter(
                    (u) => u.role_name === "employee" && u.team_position === "operator",
                  );
                  const teamMembers = adminDirectoryUsers.filter(
                    (u) =>
                      u.role_name === "employee" &&
                      (u.team_position === "member_1" || u.team_position === "member_2" || u.team_position == null),
                  );
                  const groups: { title: string; users: AuthUser[] }[] = [
                    { title: "Managers", users: managers },
                    { title: "Supervisors", users: supervisors },
                    { title: "Operators", users: operators },
                    { title: "Team members", users: teamMembers },
                  ];
                  return groups.map((group) => (
                    <div key={group.title} className="rounded-md border border-slate-800">
                      <div className="border-b border-slate-800 bg-slate-950/60 px-3 py-2 text-xs text-slate-300">
                        {group.title} ({group.users.length})
                      </div>
                      {group.users.length === 0 ? (
                        <p className="px-3 py-2 text-sm text-slate-500">None</p>
                      ) : (
                        <div className="overflow-x-auto">
                          <table className="w-full text-sm text-left min-w-[46rem]">
                            <thead>
                              <tr className="border-b border-slate-800 bg-slate-950/30 text-slate-400 text-xs">
                                <th className="px-3 py-2 font-medium">Name</th>
                                <th className="px-3 py-2 font-medium">Email</th>
                                <th className="px-3 py-2 font-medium">Team</th>
                                <th className="px-3 py-2 font-medium">Seat</th>
                                <th className="px-3 py-2 font-medium">Phone</th>
                                <th className="px-3 py-2 font-medium">Assign</th>
                                <th className="px-3 py-2 font-medium">Actions</th>
                              </tr>
                            </thead>
                            <tbody>
                              {group.users.map((u) => {
                                const draft = assignDraftForUser(u);
                                const editing = adminEditingUserId === u.id;
                                const repopulateDraft = adminRepopulateDrafts[u.id] ?? {
                                  startDate: toLocalISODate(new Date()),
                                  cycleCount: 11,
                                  teamNumber: u.team_number ?? 1,
                                };
                                return (
                                  <tr key={u.id} className="border-b border-slate-800/80 last:border-0">
                                    <td className="px-3 py-2 text-slate-200">
                                      {editing ? (
                                        <input
                                          className="w-full rounded bg-slate-800 px-2 py-1 text-xs"
                                          value={adminEditForm.fullName}
                                          onChange={(event) =>
                                            setAdminEditForm((prev) => ({ ...prev, fullName: event.target.value }))
                                          }
                                        />
                                      ) : (
                                        u.full_name
                                      )}
                                    </td>
                                    <td className="px-3 py-2 font-mono text-xs break-all text-slate-300">
                                      {editing ? (
                                        <input
                                          className="w-full rounded bg-slate-800 px-2 py-1 text-xs"
                                          type="email"
                                          value={adminEditForm.email}
                                          onChange={(event) =>
                                            setAdminEditForm((prev) => ({ ...prev, email: event.target.value }))
                                          }
                                        />
                                      ) : (
                                        u.email
                                      )}
                                    </td>
                                    <td className="px-3 py-2 text-slate-400">{u.team_number ?? "—"}</td>
                                    <td className="px-3 py-2 text-slate-400 text-xs">
                                      {u.team_position ? u.team_position.replace(/_/g, " ") : "—"}
                                    </td>
                                    <td className="px-3 py-2 text-slate-400 text-xs">
                                      {editing ? (
                                        <input
                                          className="w-full rounded bg-slate-800 px-2 py-1 text-xs"
                                          value={adminEditForm.phone}
                                          onChange={(event) =>
                                            setAdminEditForm((prev) => ({ ...prev, phone: event.target.value }))
                                          }
                                        />
                                      ) : (
                                        (u.phone || "—")
                                      )}
                                    </td>
                                    <td className="px-3 py-2">
                                      {isTeamEmployee(u) ? (
                                        <div className="flex flex-wrap items-center gap-1">
                                          <select
                                            className="min-h-9 rounded bg-slate-800 px-2 py-1 text-xs"
                                            value={draft.teamNumber}
                                            onChange={(event) => {
                                              const v = event.target.value as "" | "1" | "2" | "3" | "4" | "5";
                                              updateAssignDraft(u.id, { teamNumber: v });
                                            }}
                                          >
                                            <option value="">No team</option>
                                            {[1, 2, 3, 4, 5].map((n) => (
                                              <option key={n} value={String(n)}>
                                                Team {n}
                                              </option>
                                            ))}
                                          </select>
                                          <select
                                            className="min-h-9 rounded bg-slate-800 px-2 py-1 text-xs"
                                            value={draft.teamPosition}
                                            onChange={(event) =>
                                              updateAssignDraft(u.id, {
                                                teamPosition: event.target.value as "" | TeamPosition,
                                              })
                                            }
                                          >
                                            <option value="">No seat</option>
                                            {isManager && <option value="supervisor">Supervisor</option>}
                                            <option value="operator">Operator</option>
                                            <option value="member_1">Member 1</option>
                                            <option value="member_2">Member 2</option>
                                          </select>
                                          <button
                                            type="button"
                                            disabled={loading}
                                            onClick={() => void saveAdminAssignment(u)}
                                            className="rounded bg-indigo-700 px-2 py-1 text-xs hover:bg-indigo-600 disabled:opacity-50"
                                          >
                                            Save
                                          </button>
                                        </div>
                                      ) : (
                                        <span className="text-slate-600 text-xs">—</span>
                                      )}
                                    </td>
                                    <td className="px-3 py-2 text-right">
                                      {editing ? (
                                        <div className="flex items-center justify-end gap-1">
                                          <button
                                            type="button"
                                            className="rounded bg-emerald-700 px-2 py-1 text-xs hover:bg-emerald-600 disabled:opacity-50"
                                            disabled={loading}
                                            onClick={() => void saveEditedUser(u)}
                                          >
                                            Save
                                          </button>
                                          <button
                                            type="button"
                                            className="rounded bg-slate-700 px-2 py-1 text-xs hover:bg-slate-600 disabled:opacity-50"
                                            disabled={loading}
                                            onClick={cancelEditUser}
                                          >
                                            Cancel
                                          </button>
                                        </div>
                                      ) : canEditUser(u) || canDeleteUser(u) ? (
                                        <div className="flex items-center justify-end gap-1">
                                          {u.role_name === "employee" && (
                                            <button
                                              type="button"
                                              className="rounded bg-sky-800/60 px-2 py-1 text-xs text-sky-100 hover:bg-sky-700/70 disabled:opacity-50"
                                              disabled={loading}
                                              onClick={() => {
                                                setAdminRepopulateTargetId(u.id);
                                                setAdminRepopulateConfirmed(false);
                                                setAdminRepopulateDrafts((prev) => ({
                                                  ...prev,
                                                  [u.id]: prev[u.id] ?? {
                                                    startDate: toLocalISODate(new Date()),
                                                    cycleCount: 11,
                                                    teamNumber: u.team_number ?? 1,
                                                  },
                                                }));
                                              }}
                                            >
                                              Repopulate
                                            </button>
                                          )}
                                          {canEditUser(u) && (
                                            <button
                                              type="button"
                                              className="rounded bg-amber-800/60 px-2 py-1 text-xs text-amber-100 hover:bg-amber-700/70 disabled:opacity-50"
                                              disabled={loading}
                                              onClick={() => startEditUser(u)}
                                            >
                                              Edit
                                            </button>
                                          )}
                                          {canDeleteUser(u) && (
                                            <button
                                              type="button"
                                              className="rounded bg-red-900/50 px-2 py-1 text-xs text-red-200 hover:bg-red-900/70 disabled:opacity-50"
                                              disabled={loading}
                                              onClick={() => void deleteUser(u)}
                                            >
                                              Delete
                                            </button>
                                          )}
                                        </div>
                                      ) : (
                                        <span className="text-slate-600">—</span>
                                      )}
                                      {adminRepopulateTargetId === u.id && (
                                        <div className="mt-2 rounded border border-slate-700 bg-slate-950/70 p-2 text-left">
                                          <div className="mb-2 grid gap-2 sm:grid-cols-3">
                                            <label className="text-xs text-slate-300">
                                              Start date
                                              <PickerField
                                                className="mt-1 w-full rounded bg-slate-800 px-2 py-1 text-xs"
                                                type="date"
                                                value={repopulateDraft.startDate}
                                                onChange={(event) =>
                                                  setAdminRepopulateDrafts((prev) => ({
                                                    ...prev,
                                                    [u.id]: { ...repopulateDraft, startDate: event.target.value },
                                                  }))
                                                }
                                              />
                                            </label>
                                            <label className="text-xs text-slate-300">
                                              Team rota
                                              <select
                                                className="mt-1 w-full rounded bg-slate-800 px-2 py-1 text-xs min-h-8"
                                                value={repopulateDraft.teamNumber}
                                                onChange={(event) =>
                                                  setAdminRepopulateDrafts((prev) => ({
                                                    ...prev,
                                                    [u.id]: { ...repopulateDraft, teamNumber: Number(event.target.value) },
                                                  }))
                                                }
                                              >
                                                {[1, 2, 3, 4, 5].map((n) => (
                                                  <option key={n} value={n}>
                                                    Team {n}
                                                  </option>
                                                ))}
                                              </select>
                                            </label>
                                            <label className="text-xs text-slate-300">
                                              5-week cycles
                                              <input
                                                className="mt-1 w-full rounded bg-slate-800 px-2 py-1 text-xs"
                                                type="number"
                                                min={1}
                                                max={30}
                                                value={repopulateDraft.cycleCount}
                                                onChange={(event) =>
                                                  setAdminRepopulateDrafts((prev) => ({
                                                    ...prev,
                                                    [u.id]: {
                                                      ...repopulateDraft,
                                                      cycleCount: Number(event.target.value) || 11,
                                                    },
                                                  }))
                                                }
                                              />
                                            </label>
                                          </div>
                                          <label className="flex items-center gap-2 text-xs text-slate-300">
                                            <input
                                              type="checkbox"
                                              checked={adminRepopulateConfirmed}
                                              onChange={(event) => setAdminRepopulateConfirmed(event.target.checked)}
                                            />
                                            I confirm repopulating this user&apos;s rota.
                                          </label>
                                          <div className="mt-2 flex items-center gap-1 justify-end">
                                            <button
                                              type="button"
                                              className="rounded bg-blue-700 px-2 py-1 text-xs hover:bg-blue-600 disabled:opacity-50"
                                              disabled={loading || !adminRepopulateConfirmed}
                                              onClick={() => void repopulateUserFromUsersTab(u)}
                                            >
                                              Confirm
                                            </button>
                                            <button
                                              type="button"
                                              className="rounded bg-rose-800 px-2 py-1 text-xs hover:bg-rose-700 disabled:opacity-50"
                                              disabled={loading || !adminRepopulateConfirmed}
                                              onClick={() => void deleteUserPatternFromUsersTab(u)}
                                            >
                                              Delete pattern
                                            </button>
                                            <button
                                              type="button"
                                              className="rounded bg-slate-700 px-2 py-1 text-xs hover:bg-slate-600 disabled:opacity-50"
                                              disabled={loading}
                                              onClick={() => {
                                                setAdminRepopulateTargetId(null);
                                                setAdminRepopulateConfirmed(false);
                                              }}
                                            >
                                              Cancel
                                            </button>
                                          </div>
                                        </div>
                                      )}
                                    </td>
                                  </tr>
                                );
                              })}
                            </tbody>
                          </table>
                        </div>
                      )}
                    </div>
                  ));
                })()}
              </div>
            )}

            {adminSubTab === "holidays" && (
              <div className="space-y-2 pt-1" role="tabpanel" aria-labelledby="admin-tab-holidays">
                <h3 className="text-sm font-medium text-slate-200">Holiday requests {isManager ? "" : "(your team)"}</h3>
                {teamHolidayRequests.length === 0 ? (
                  <p className="text-sm text-slate-400">No holiday requests in this list.</p>
                ) : (
                  <ul className="space-y-2">
                    {teamHolidayRequests.map((request) => (
                      <li key={request.id} className="rounded-md bg-slate-800 p-3 text-sm space-y-1">
                        <p className="font-medium">
                          {request.full_name} ({request.email})
                        </p>
                        <p>
                          {formatUkDate(request.start_date)} to {formatUkDate(request.end_date)} (
                          {request.requested_days} day{request.requested_days === 1 ? "" : "s"})
                        </p>
                        <p className="text-slate-300 capitalize">Status: {request.status}</p>
                        {request.status === "approved" &&
                          (request.approved_by_name || request.approved_at || request.approved_by) && (
                            <p className="text-slate-400 text-xs">
                              Approved
                              {request.approved_by_name ? ` by ${request.approved_by_name}` : ""}
                              {request.approved_at ? ` on ${formatUkDateTime(request.approved_at)}` : ""}
                            </p>
                          )}
                        {request.status === "approved" && request.allowance_days_deducted != null && (
                          <p className="text-slate-500 text-xs">
                            Allowance deducted: {request.allowance_days_deducted} day
                            {request.allowance_days_deducted === 1 ? "" : "s"} (from their allowance)
                          </p>
                        )}
                        {request.reason && <p className="text-slate-400">{request.reason}</p>}
                        <div className="flex flex-wrap gap-2 pt-1">
                          <button
                            type="button"
                            className="rounded-md bg-emerald-700 px-2.5 py-1 text-xs font-medium hover:bg-emerald-600 disabled:opacity-50"
                            onClick={() => void updateHolidayRequestStatus(request.id, "approved")}
                            disabled={loading || (request.status === "approved" && !!request.approved_by)}
                          >
                            Approve
                          </button>
                          <button
                            type="button"
                            className="rounded-md bg-rose-700 px-2.5 py-1 text-xs font-medium hover:bg-rose-600 disabled:opacity-50"
                            onClick={() => void updateHolidayRequestStatus(request.id, "rejected")}
                            disabled={loading || request.status === "rejected"}
                          >
                            Reject
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {adminSubTab === "overtime" && (
              <div className="space-y-3 pt-1" role="tabpanel" aria-labelledby="admin-tab-overtime">
                {isManager ? (
                  <div className="space-y-4">
                    <div className="rounded-lg border border-slate-700 bg-white text-black p-4">
                      <h3 className="text-base font-semibold">Overtime Processing Sheet</h3>
                      <p className="mt-1 text-xs text-gray-700">
                        Printable view for payroll checks and weekly overtime processing.
                      </p>
                    </div>
                    <p className="text-sm text-slate-300">
                      Approve for payment on the <strong>Rota</strong> first. Each <strong>rota week</strong> is its own
                      block: one row per employee, with that person&apos;s overtime shifts listed in date order. The
                      Sunday 08:00 and &quot;Send now&quot; email only covers the <strong>last completed</strong> rota
                      week (see dates below). Times include billable hours (12 h day/night, 10 h training).
                    </p>
                    {overtimeSettingsError && (
                      <p className="text-sm text-red-400 rounded-md border border-red-800/50 bg-red-950/30 px-3 py-2">
                        {overtimeSettingsError}
                      </p>
                    )}
                    {overtimeQueueError && (
                      <p className="text-sm text-red-400 rounded-md border border-red-800/50 bg-red-950/30 px-3 py-2">
                        {overtimeQueueError}
                      </p>
                    )}

                    <div className="rounded-lg border border-slate-700 bg-white text-black p-4">
                      <h3 className="text-sm font-semibold mb-2">Approved — Not Yet Emailed</h3>
                      {overtimeQueueLoading || overtimeSettingsLoading ? (
                        <p className="text-sm text-gray-600">Loading…</p>
                      ) : overtimeQueue ? (
                        <>
                          <div className="text-xs text-gray-700 mb-3 space-y-0.5">
                            <p>
                              <span className="text-gray-600">Emailed on Sunday / &quot;Send now&quot; covers:</span>{" "}
                              {formatUkDate(overtimeQueue.last_completed_week?.from ?? overtimeQueue.week_from)} –{" "}
                              {formatUkDate(overtimeQueue.last_completed_week?.to ?? overtimeQueue.week_to)}
                            </p>
                            {overtimeQueue.current_rota_week && (
                              <p>
                                <span className="text-gray-600">Current rota week (Sun–Sat with today in it):</span>{" "}
                                {formatUkDate(overtimeQueue.current_rota_week.from)} –{" "}
                                {formatUkDate(overtimeQueue.current_rota_week.to)}
                              </p>
                            )}
                          </div>
                          {overtimeQueue.weeks.length === 0 ? (
                            <p className="text-sm text-gray-700">
                              None yet. On the Rota, the shift must include &quot;Overtime&quot; in its note, then click
                              Approve for payment. Refresh this tab after saving.
                            </p>
                          ) : (
                            <div className="space-y-4">
                              {overtimeQueue.weeks.map((week) => (
                                <div key={`${week.week_from}-${week.week_to}`} className="rounded border border-gray-300">
                                  <h4 className="text-xs font-semibold text-black px-3 py-2 border-b border-gray-300 bg-gray-100">
                                    Rota week {formatUkDate(week.week_from)} – {formatUkDate(week.week_to)}
                                  </h4>
                                  <div className="overflow-x-auto">
                                    <table className="w-full text-sm text-left min-w-[42rem] border-collapse">
                                      <thead>
                                        <tr className="text-xs bg-gray-50">
                                          <th className="px-3 py-2 font-semibold border-b border-gray-300 border-r border-gray-300">Employee</th>
                                          <th className="px-3 py-2 font-semibold border-b border-gray-300 border-r border-gray-300">Team</th>
                                          <th className="px-3 py-2 font-semibold border-b border-gray-300 border-r border-gray-300">Overtime (date order)</th>
                                          <th className="px-3 py-2 font-semibold border-b border-gray-300">Notes</th>
                                        </tr>
                                      </thead>
                                      <tbody>
                                        {week.employees.map((emp) => (
                                          <tr
                                            key={`${week.week_from}-${emp.user_id}`}
                                            className="align-top last:border-b-0"
                                          >
                                            <td className="px-3 py-2 whitespace-nowrap border-b border-gray-200 border-r border-gray-300">{emp.full_name}</td>
                                            <td className="px-3 py-2 whitespace-nowrap border-b border-gray-200 border-r border-gray-300">
                                              {emp.team_number ?? "—"}
                                            </td>
                                            <td className="px-3 py-2 font-mono text-xs border-b border-gray-200 border-r border-gray-300">
                                              <div className="flex flex-col gap-1">
                                                {emp.shifts.map((s) => (
                                                  <div key={s.id}>
                                                    {formatUkDate(s.shift_date)} — {s.time_with_hours}
                                                  </div>
                                                ))}
                                              </div>
                                            </td>
                                            <td className="px-3 py-2 text-xs break-words max-w-xs border-b border-gray-200">
                                              <div className="flex flex-col gap-1">
                                                {emp.shifts.map((s) => (
                                                  <div key={s.id}>{s.notes}</div>
                                                ))}
                                              </div>
                                            </td>
                                          </tr>
                                        ))}
                                      </tbody>
                                    </table>
                                  </div>
                                </div>
                              ))}
                            </div>
                          )}
                        </>
                      ) : null}
                    </div>

                    <form
                      className="space-y-2 rounded-lg border border-slate-700 bg-slate-950/40 p-4"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void saveOvertimeSettings();
                      }}
                    >
                      <h3 className="text-sm font-medium text-slate-200">Report recipients</h3>
                      <label className="block text-xs text-slate-400">
                        Email addresses (one per line or comma‑separated)
                        <textarea
                          className="mt-1 w-full min-h-[4rem] rounded-md bg-slate-800 px-2 py-2 text-sm text-slate-100"
                          value={overtimeForm.recipient_emails}
                          onChange={(e) => setOvertimeForm((p) => ({ ...p, recipient_emails: e.target.value }))}
                          placeholder={"managers@example.com"}
                          spellCheck={false}
                          autoComplete="off"
                        />
                      </label>
                      <p className="text-xs text-slate-500">
                        {overtimeRecipientHint != null
                          ? `${overtimeRecipientHint} valid in this list. If empty, the server uses MANAGER_EMAIL_OVERRIDE or manager/admin logins.`
                          : "If empty, the server uses environment override or manager/admin emails."}
                      </p>
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="submit"
                          className="rounded-md bg-slate-700 px-3 py-2 text-sm font-medium hover:bg-slate-600 disabled:opacity-50"
                          disabled={overtimeSettingsSaving || overtimeSettingsLoading}
                        >
                          {overtimeSettingsSaving ? "Saving…" : "Save recipients"}
                        </button>
                        <button
                          type="button"
                          className="rounded-md bg-emerald-800 px-3 py-2 text-sm font-semibold hover:bg-emerald-700 disabled:opacity-50"
                          disabled={loading}
                          onClick={() => void runWeeklyOvertimeEmail()}
                        >
                          Send report now (this week)
                        </button>
                      </div>
                    </form>
                    <p className="text-xs text-slate-500">SMTP must be configured on the server for auto or manual send.</p>
                  </div>
                ) : (
                  <p className="text-sm text-slate-400">
                    Only managers and admins can see the approved overtime list and send the report. Overtime on your
                    team still appears in the Rota; ask a manager if you need a copy.
                  </p>
                )}
              </div>
            )}

            {adminSubTab === "shiftPatterns" && isManager && (
              <div className="space-y-2 pt-1" role="tabpanel" aria-labelledby="admin-tab-shiftPatterns">
                <h3 className="text-sm font-medium text-slate-200">Rota pattern builder (5-week rolling)</h3>
                <p className="text-sm text-slate-500">
                  Build a 5-week pattern, choose whether to apply it to a whole team or one employee on that team, set how
                  many rolling cycles to fill, then apply. The Rota tab jumps to the pattern start week when done.
                </p>
                <div className="rounded-md border border-slate-700 bg-slate-950/40 p-3 space-y-3">
                  <div className="flex flex-wrap items-end gap-2">
                    <label className="flex flex-col cursor-pointer">
                      <span className="text-xs text-slate-400 mb-1">Team</span>
                      <select
                        className="min-h-10 min-w-[7.5rem] rounded-md bg-slate-800 px-2 py-1.5 text-sm"
                        value={patternBuilder.teamNumber}
                        onChange={(event) => {
                          const teamNumber = Number(event.target.value);
                          setPatternBuilder((prev) => ({
                            ...prev,
                            teamNumber,
                            singleUserId: "",
                          }));
                        }}
                      >
                        {[1, 2, 3, 4, 5].map((n) => (
                          <option key={n} value={n}>
                            Team {n}
                          </option>
                        ))}
                      </select>
                    </label>
                    <fieldset className="flex flex-col gap-1 border-0 p-0 m-0 min-w-[11rem]">
                      <legend className="text-xs text-slate-400 mb-1">Apply to</legend>
                      <div className="flex flex-wrap gap-3 text-sm">
                        <label className="inline-flex items-center gap-1.5 cursor-pointer">
                          <input
                            type="radio"
                            name="pattern-apply-scope"
                            className="accent-indigo-500"
                            checked={patternBuilder.applyTo === "team"}
                            onChange={() =>
                              setPatternBuilder((prev) => ({ ...prev, applyTo: "team", singleUserId: "" }))
                            }
                          />
                          Whole team
                        </label>
                        <label className="inline-flex items-center gap-1.5 cursor-pointer">
                          <input
                            type="radio"
                            name="pattern-apply-scope"
                            className="accent-indigo-500"
                            checked={patternBuilder.applyTo === "user"}
                            onChange={() =>
                              setPatternBuilder((prev) => ({ ...prev, applyTo: "user" }))
                            }
                          />
                          One person
                        </label>
                      </div>
                    </fieldset>
                    {patternBuilder.applyTo === "user" && (
                      <label className="flex flex-col cursor-pointer min-w-[14rem] flex-1">
                        <span className="text-xs text-slate-400 mb-1">Employee on this team</span>
                        <select
                          className="min-h-10 rounded-md bg-slate-800 px-2 py-1.5 text-sm"
                          value={patternBuilder.singleUserId}
                          onChange={(event) =>
                            setPatternBuilder((prev) => ({ ...prev, singleUserId: event.target.value }))
                          }
                        >
                          <option value="">Select employee…</option>
                          {users
                            .filter(
                              (u) =>
                                u.role_name === "employee" && u.team_number === patternBuilder.teamNumber,
                            )
                            .sort((a, b) => a.full_name.localeCompare(b.full_name))
                            .map((u) => (
                              <option key={u.id} value={u.id}>
                                {u.full_name}
                                {u.team_position ? ` · ${u.team_position.replace(/_/g, " ")}` : ""}
                              </option>
                            ))}
                        </select>
                      </label>
                    )}
                    <label className="flex flex-col cursor-pointer">
                      <span className="text-xs text-slate-400 mb-1">Pattern start date</span>
                      <PickerField
                        className="w-full min-w-[9.5rem] rounded-md bg-slate-800 px-2 py-1.5 text-sm"
                        type="date"
                        value={patternBuilder.startDate}
                        onChange={(event) =>
                          setPatternBuilder((prev) => ({ ...prev, startDate: event.target.value }))
                        }
                      />
                    </label>
                    <label className="flex flex-col cursor-pointer">
                      <span className="text-xs text-slate-400 mb-1">5-week cycles</span>
                      <input
                        className="min-h-10 rounded-md bg-slate-800 px-2 py-1.5 text-sm w-28"
                        type="number"
                        min={1}
                        max={30}
                        value={patternBuilder.cycleCount}
                        onChange={(event) =>
                          setPatternBuilder((prev) => ({ ...prev, cycleCount: Number(event.target.value) || 11 }))
                        }
                      />
                    </label>
                    <button
                      type="button"
                      className="rounded-md bg-slate-700 px-3 py-2 text-sm font-semibold hover:bg-slate-600 disabled:opacity-50"
                      disabled={loading || patternLoading}
                      onClick={() => void savePatternForTeam()}
                    >
                      Save to Team
                    </button>
                  </div>
                  <p className="text-xs text-slate-400">
                    {patternLoading
                      ? "Loading saved team pattern…"
                      : patternIsDefaultForTeam
                        ? "Team is using default pattern (not saved yet)."
                        : "Loaded saved team pattern."}
                  </p>
                  <div className="overflow-x-auto">
                    <table className="min-w-[760px] w-full table-fixed border-collapse text-xs">
                      <thead>
                        <tr className="bg-slate-800/80">
                          <th className="border border-slate-700 px-2 py-1.5 text-left font-semibold text-slate-200">
                            Week
                          </th>
                          {WEEKDAY_SHORT.map((dayLabel) => (
                            <th
                              key={dayLabel}
                              className="border border-slate-700 px-2 py-1.5 text-center font-semibold text-slate-200"
                            >
                              {dayLabel}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {patternBuilder.patternWeeks.map((week, weekIndex) => (
                          <tr key={`pattern-week-${weekIndex}`} className="odd:bg-slate-900/20">
                            <th className="border border-slate-700 px-2 py-1.5 text-left text-slate-300">
                              Week {weekIndex + 1}
                            </th>
                            {week.map((cell, dayIndex) => (
                              <td key={`pattern-${weekIndex}-${dayIndex}`} className="border border-slate-700 p-1.5">
                                <select
                                  className={`min-h-9 w-full rounded-md px-2 py-1 text-xs font-medium ${PATTERN_CELL_META[cell].className}`}
                                  value={cell}
                                  onChange={(event) =>
                                    updatePatternCell(
                                      weekIndex,
                                      dayIndex,
                                      event.target.value as PatternCell,
                                    )
                                  }
                                >
                                  {PATTERN_CELL_ORDER.map((opt) => (
                                    <option key={opt} value={opt}>
                                      {PATTERN_CELL_META[opt].label}
                                    </option>
                                  ))}
                                </select>
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                  <div className="flex flex-wrap gap-2 text-xs">
                    {PATTERN_CELL_ORDER.map((k) => (
                      <span
                        key={k}
                        className={`inline-flex items-center rounded px-2 py-1 font-medium ${PATTERN_CELL_META[k].className}`}
                      >
                        {PATTERN_CELL_META[k].label}
                      </span>
                    ))}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      className="rounded-md bg-indigo-600 px-3 py-2 text-sm font-semibold hover:bg-indigo-500 disabled:opacity-50"
                      disabled={
                        loading ||
                        patternLoading ||
                        (patternBuilder.applyTo === "user" && !patternBuilder.singleUserId)
                      }
                      onClick={() => void applyPatternFromBuilder()}
                    >
                      Apply pattern
                    </button>
                    <button
                      type="button"
                      className="rounded-md bg-rose-700 px-3 py-2 text-sm font-semibold hover:bg-rose-600 disabled:opacity-50"
                      disabled={
                        loading ||
                        patternLoading ||
                        (patternBuilder.applyTo === "user" && !patternBuilder.singleUserId)
                      }
                      onClick={() => void deletePatternRotaFromBuilder()}
                    >
                      Delete rota for {patternBuilder.applyTo === "user" ? "user" : "team"}
                    </button>
                    <button
                      type="button"
                      className="rounded-md bg-slate-700 px-3 py-2 text-sm font-semibold hover:bg-slate-600 disabled:opacity-50"
                      disabled={loading || patternLoading}
                      onClick={resetPatternBuilderToDefault}
                    >
                      Load default into editor
                    </button>
                  </div>
                </div>
              </div>
            )}

            {adminSubTab === "emailChanges" && isManager && (
              <div className="space-y-2 pt-1" role="tabpanel" aria-labelledby="admin-tab-emailChanges">
                <h3 className="text-sm font-medium text-slate-200">Email change requests</h3>
                {teamEmailChangeRequests.length === 0 ? (
                  <p className="text-sm text-slate-400">No pending email change requests.</p>
                ) : (
                  <ul className="space-y-2">
                    {teamEmailChangeRequests.map((row) => (
                      <li key={row.id} className="rounded-md bg-slate-800 p-3 text-sm space-y-1">
                        <p className="font-medium">
                          {row.full_name} — <span className="text-slate-400 font-mono break-all">{row.current_email}</span>
                        </p>
                        <p>
                          Requested: <span className="font-mono break-all text-emerald-200/90">{row.new_email}</span>
                        </p>
                        {row.note && <p className="text-slate-400 text-xs">Note: {row.note}</p>}
                        <div className="flex flex-wrap gap-2 pt-1">
                          <button
                            type="button"
                            className="rounded-md bg-emerald-700 px-2.5 py-1 text-xs font-medium hover:bg-emerald-600 disabled:opacity-50"
                            onClick={() => void updateEmailChangeRequestStatus(row.id, "approved")}
                            disabled={loading}
                          >
                            Approve (update account)
                          </button>
                          <button
                            type="button"
                            className="rounded-md bg-rose-700 px-2.5 py-1 text-xs font-medium hover:bg-rose-600 disabled:opacity-50"
                            onClick={() => void updateEmailChangeRequestStatus(row.id, "rejected")}
                            disabled={loading}
                          >
                            Reject
                          </button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
          </section>
        )}

        {activeTab === "rota" && (
          <section className="rounded-xl border border-slate-800 bg-slate-900 p-4 space-y-3">
          <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
            <h2 className="font-semibold">
              {canEditShiftsInGrid
                ? "Weekly rota — click empty space in a day cell to add a shift, or drag a shift to another day"
                : "Weekly rota (view only)"}
            </h2>
            {auth.user.team_number != null && (
              <div className="flex flex-wrap items-center gap-1.5 shrink-0" role="group" aria-label="Rota team scope">
                <span className="text-xs text-slate-500">View</span>
                <div className="inline-flex rounded-md border border-slate-600 overflow-hidden">
                  <button
                    type="button"
                    className={`px-2.5 py-1.5 text-xs font-medium ${
                      rotaViewScope === "myTeam" ? "bg-slate-600 text-white" : "bg-slate-800 text-slate-200 hover:bg-slate-700"
                    }`}
                    onClick={() => {
                      setRotaViewScope("myTeam");
                      try {
                        localStorage.setItem("rota_team_view_scope", "my");
                      } catch {
                        /* ignore */
                      }
                    }}
                  >
                    My team (Team {auth.user.team_number})
                  </button>
                  <button
                    type="button"
                    className={`px-2.5 py-1.5 text-xs font-medium ${
                      rotaViewScope === "all" ? "bg-slate-600 text-white" : "bg-slate-800 text-slate-200 hover:bg-slate-700"
                    }`}
                    onClick={() => {
                      setRotaViewScope("all");
                      try {
                        localStorage.setItem("rota_team_view_scope", "all");
                      } catch {
                        /* ignore */
                      }
                    }}
                  >
                    All teams
                  </button>
                </div>
              </div>
            )}
          </div>
          <TeamRotaGrid
            weekStart={weekStart}
            users={rosterUsers}
            shifts={shifts}
            teamFilter={rotaTeamFilter}
            readOnlyDrag={!canEditShiftsInGrid}
            draggingShift={draggingShift}
            onDragStart={setDraggingShift}
            onDragEnd={() => setDraggingShift(null)}
            onDropOnCell={(date, rowUserId) => void moveShiftToDate(date, rowUserId)}
            canQuickAdd={canEditShiftsInGrid}
            onCellAddClick={(userId, fullName, date) => {
              setRosterPick(null);
              setQuickAdd({ userId, fullName, date });
            }}
            onShiftClick={(shift) => {
              if (!canEditShiftsInGrid) return;
              setQuickAdd(null);
              setEditShift(shift);
            }}
            canAssignRosterNames={canAssignRosterNames}
            rosterEditableTeams={rosterEditableTeams}
            onRosterNameClick={(teamNumber, position, label) => {
              setQuickAdd(null);
              setRosterPick({ teamNumber, position, label });
            }}
            canApproveOvertime={canEditShiftsInGrid}
            onApproveOvertime={(s) => void approveOvertimeForReport(s)}
            showRotaLineGapsRow={canEditShiftsInGrid}
            rotaLineGapsForWeek={rotaGapsListForWeek}
            rotaLineOverstaffForWeek={rotaOverstaffListForWeek}
          />
          </section>
        )}

        {rosterPick && (
          <div
            className="fixed inset-0 z-[55] flex items-center justify-center bg-black/60 p-4"
            role="dialog"
            aria-modal="true"
            aria-labelledby="roster-pick-title"
            onClick={() => setRosterPick(null)}
          >
            <div
              className="w-full max-w-md max-h-[85vh] overflow-y-auto rounded-xl border border-slate-700 bg-slate-900 p-6 shadow-xl space-y-4"
              onClick={(e) => e.stopPropagation()}
            >
              <h3 id="roster-pick-title" className="text-lg font-semibold">
                Assign {rosterPick.label}
              </h3>
              <p className="text-sm text-slate-400">
                Team {rosterPick.teamNumber} · Assign a user or create a new user for this seat.{" "}
                {rosterPick.position === "supervisor"
                  ? "Only users currently tagged as supervisors are listed."
                  : rosterPick.position === "operator"
                    ? "Only users currently tagged as operators are listed."
                    : "Only users currently tagged as team members are listed."}
              </p>
              <div className="flex gap-2">
                <button
                  type="button"
                  className={`rounded-md px-3 py-1.5 text-sm ${rosterMode === "assign" ? "bg-slate-600" : "bg-slate-700 hover:bg-slate-600"}`}
                  onClick={() => setRosterMode("assign")}
                >
                  Assign existing user
                </button>
                <button
                  type="button"
                  className={`rounded-md px-3 py-1.5 text-sm ${rosterMode === "create" ? "bg-slate-600" : "bg-slate-700 hover:bg-slate-600"}`}
                  onClick={() => setRosterMode("create")}
                >
                  Create new user
                </button>
              </div>
              {rosterMode === "assign" ? (
                <>
                  {rosterFetchError && (
                    <p className="text-sm text-red-400 rounded-md bg-red-950/40 border border-red-900/50 px-3 py-2">
                      {rosterFetchError}
                    </p>
                  )}
                  {rosterOptionsLoading && <p className="text-sm text-slate-500">Loading people…</p>}
                  {!rosterOptionsLoading && !rosterFetchError && rosterOptions.length === 0 && (
                    <p className="text-sm text-amber-400">No existing user matches this slot yet. Create one instead.</p>
                  )}
                  {!rosterOptionsLoading && !rosterFetchError && rosterOptions.length > 0 && (
                    <ul className="space-y-2">
                      {rosterOptions.map((u) => (
                        <li key={u.id}>
                          <button
                            type="button"
                            disabled={loading}
                            className="w-full rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-left text-sm hover:bg-slate-700/80 disabled:opacity-50"
                            onClick={() => void assignPersonToRosterSlot(u.id)}
                          >
                            <span className="font-medium">{u.full_name}</span>
                            <span className="text-slate-500 text-xs block">{u.email}</span>
                            <span className="text-slate-500 text-xs capitalize">{u.role_name}</span>
                            {u.team_number != null && (
                              <span className="text-slate-500 text-xs block">
                                Team {u.team_number}
                                {u.team_position ? ` · ${u.team_position.replace("_", " ")}` : ""}
                              </span>
                            )}
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </>
              ) : (
                <form onSubmit={createUserForRosterSlot} className="space-y-2">
                  <select
                    className="w-full min-h-10 rounded-md bg-slate-800 px-3 py-2 text-sm"
                    value={newRosterUser.rosterRole}
                    onChange={(event) =>
                      setNewRosterUser((prev) => ({
                        ...prev,
                        rosterRole: event.target.value as "supervisor" | "operator" | "team_member",
                      }))
                    }
                  >
                    {isManager && <option value="supervisor">Supervisor</option>}
                    <option value="operator">Operator</option>
                    <option value="team_member">Team member</option>
                  </select>
                  <input
                    className="w-full rounded-md bg-slate-800 px-3 py-2 text-sm"
                    placeholder="Full name"
                    value={newRosterUser.fullName}
                    onChange={(event) => setNewRosterUser((prev) => ({ ...prev, fullName: event.target.value }))}
                    required
                  />
                  <input
                    className="w-full rounded-md bg-slate-800 px-3 py-2 text-sm"
                    type="email"
                    placeholder="Email"
                    value={newRosterUser.email}
                    onChange={(event) => setNewRosterUser((prev) => ({ ...prev, email: event.target.value }))}
                    required
                  />
                  <input
                    className="w-full rounded-md bg-slate-800 px-3 py-2 text-sm"
                    type="password"
                    placeholder="Temporary password (min 8 chars)"
                    value={newRosterUser.password}
                    onChange={(event) => setNewRosterUser((prev) => ({ ...prev, password: event.target.value }))}
                    required
                  />
                  <input
                    className="w-full rounded-md bg-slate-800 px-3 py-2 text-sm"
                    placeholder="Phone (optional)"
                    value={newRosterUser.phone}
                    onChange={(event) => setNewRosterUser((prev) => ({ ...prev, phone: event.target.value }))}
                  />
                  <button
                    type="submit"
                    disabled={loading}
                    className="rounded-md bg-blue-600 px-3 py-2 text-sm font-semibold hover:bg-blue-500 disabled:opacity-50"
                  >
                    Create user and assign
                  </button>
                </form>
              )}
              <div className="flex flex-wrap gap-2 pt-2 border-t border-slate-800">
                {rosterUsers.some(
                  (u) =>
                    u.team_number === rosterPick.teamNumber && u.team_position === rosterPick.position,
                ) && (
                  <button
                    type="button"
                    className="rounded-md bg-red-900/50 px-3 py-2 text-sm text-red-200 hover:bg-red-900/70"
                    disabled={loading}
                    onClick={() => void clearRosterSlotFromModal()}
                  >
                    Clear this slot
                  </button>
                )}
                <button
                  type="button"
                  className="rounded-md bg-slate-700 px-3 py-2 text-sm ml-auto"
                  onClick={() => setRosterPick(null)}
                >
                  Cancel
                </button>
              </div>
            </div>
          </div>
        )}

        {quickAdd && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
            role="dialog"
            aria-modal="true"
            aria-labelledby="quick-add-title"
            onClick={() => setQuickAdd(null)}
          >
            <div
              className="w-full max-w-md rounded-xl border border-slate-700 bg-slate-900 p-6 shadow-xl space-y-4"
              onClick={(e) => e.stopPropagation()}
            >
              <h3 id="quick-add-title" className="text-lg font-semibold">
                Add shift
              </h3>
              <p className="text-sm text-slate-400">
                {quickAdd.fullName} · {quickAdd.date}
              </p>
              <form onSubmit={quickAddShift} className="space-y-3">
                <label className="text-xs text-slate-400 block cursor-pointer">
                  Shift type
                  <select
                    className="mt-1 w-full rounded-md bg-slate-800 px-2 py-2 min-h-10"
                    value={quickForm.shiftType}
                    onChange={(e) =>
                      setQuickForm((f) => ({
                        ...f,
                        shiftType: e.target.value as QuickShiftType,
                        startTime:
                          e.target.value === "day" ||
                          e.target.value === "rest_day" ||
                          e.target.value === "holiday"
                            ? "08:00"
                            : e.target.value === "night"
                              ? "20:00"
                              : f.startTime,
                        endTime:
                          e.target.value === "day" ||
                          e.target.value === "rest_day" ||
                          e.target.value === "holiday"
                            ? "20:00"
                            : e.target.value === "night"
                              ? "08:00"
                              : f.endTime,
                        notes:
                          e.target.value === "day"
                            ? "Day"
                            : e.target.value === "night"
                              ? "Nights"
                              : e.target.value === "rest_day"
                                ? "Rest Day"
                                : e.target.value === "holiday"
                                  ? "Holiday"
                                : f.notes,
                      }))
                    }
                  >
                    <option value="day">Day</option>
                    <option value="night">Nights</option>
                    <option value="rest_day">Rest Day</option>
                    <option value="cover">Cover</option>
                    <option value="holiday">Holiday</option>
                    <option value="training">Training</option>
                  </select>
                </label>
                {quickForm.shiftType === "training" && (
                  <div className="grid grid-cols-2 gap-2">
                    <label className="text-xs text-slate-400 block cursor-pointer">
                      Start
                      <PickerField
                        type="time"
                        className="mt-1 w-full rounded-md bg-slate-800 px-2 py-2"
                        value={quickForm.startTime}
                        onChange={(e) => setQuickForm((f) => ({ ...f, startTime: e.target.value }))}
                        required
                      />
                    </label>
                    <label className="text-xs text-slate-400 block cursor-pointer">
                      End
                      <PickerField
                        type="time"
                        className="mt-1 w-full rounded-md bg-slate-800 px-2 py-2"
                        value={quickForm.endTime}
                        onChange={(e) => setQuickForm((f) => ({ ...f, endTime: e.target.value }))}
                        required
                      />
                    </label>
                  </div>
                )}
                {quickForm.shiftType !== "training" && (
                  <p className="text-xs text-slate-400">
                    {quickForm.shiftType === "day"
                      ? "Day shift: 08:00-20:00"
                      : quickForm.shiftType === "night"
                        ? "Night shift: 20:00-08:00"
                        : quickForm.shiftType === "cover"
                          ? "Cover shift: 08:00-20:00"
                          : quickForm.shiftType === "holiday"
                            ? "Holiday shift: 08:00-20:00"
                        : "Rest Day shift: 08:00-20:00"}
                  </p>
                )}
                <label className="text-xs text-slate-400 block">
                  Notes
                  <input
                    className="mt-1 w-full rounded-md bg-slate-800 px-2 py-2"
                    placeholder="RD, Training, etc."
                    value={quickForm.notes}
                    onChange={(e) => setQuickForm((f) => ({ ...f, notes: e.target.value }))}
                  />
                </label>
                {(quickForm.shiftType === "day" ||
                  quickForm.shiftType === "night" ||
                  quickForm.shiftType === "rest_day" ||
                  quickForm.shiftType === "cover") && (
                  <div className="space-y-2">
                    {quickAddPatternMismatch && (
                      <div className="rounded-md border border-amber-700/40 bg-amber-950/30 px-3 py-2 text-xs text-amber-200">
                        {quickAddExpectedPattern === "rest_day"
                          ? "This is normally a Rest Day for this team/date."
                          : "This does not match the usual pattern for this team/date."}
                      </div>
                    )}
                    <p className="text-xs text-slate-400">
                      Saved times:{" "}
                      <span className="font-mono text-slate-200">
                        {quickAddResolvedTimes.startTime} – {quickAddResolvedTimes.endTime}
                      </span>
                    </p>
                  </div>
                )}
                {(quickForm.shiftType === "day" ||
                  quickForm.shiftType === "night" ||
                  quickForm.shiftType === "rest_day" ||
                  quickForm.shiftType === "cover") && (
                  <div className="flex flex-wrap gap-x-6 gap-y-2 pt-1 border-t border-slate-700/80">
                    <label className="inline-flex items-center gap-2 text-sm text-slate-200">
                      <input
                        type="checkbox"
                        checked={quickForm.overtime}
                        onChange={(e) => setQuickForm((f) => ({ ...f, overtime: e.target.checked }))}
                      />
                      Overtime
                    </label>
                    <label className="inline-flex items-center gap-2 text-sm text-slate-200">
                      <input
                        type="checkbox"
                        checked={quickForm.onCall}
                        onChange={(e) => setQuickForm((f) => ({ ...f, onCall: e.target.checked }))}
                      />
                      On-call
                    </label>
                  </div>
                )}
                <div className="flex justify-end gap-2 pt-2">
                  <button
                    type="button"
                    className="rounded-md bg-slate-700 px-4 py-2 text-sm"
                    onClick={() => setQuickAdd(null)}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="rounded-md bg-blue-600 px-4 py-2 text-sm font-semibold hover:bg-blue-500 disabled:opacity-50"
                    disabled={loading}
                  >
                    Save
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

        {editShift && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"
            role="dialog"
            aria-modal="true"
            aria-labelledby="edit-shift-title"
            onClick={() => setEditShift(null)}
          >
            <div
              className="w-full max-w-md rounded-xl border border-slate-700 bg-slate-900 p-6 shadow-xl space-y-4"
              onClick={(e) => e.stopPropagation()}
            >
              <h3 id="edit-shift-title" className="text-lg font-semibold">
                Edit this shift
              </h3>
              <p className="text-sm text-slate-400">{editShift.full_name}</p>
              <form onSubmit={saveEditedShift} className="space-y-3">
                <label className="text-xs text-slate-400 block cursor-pointer">
                  Date
                  <PickerField
                    className="mt-1 w-full rounded-md bg-slate-800 px-3 py-2"
                    type="date"
                    value={editShiftForm.shiftDate}
                    onChange={(e) => setEditShiftForm((f) => ({ ...f, shiftDate: e.target.value }))}
                    required
                  />
                </label>
                <div className="grid grid-cols-2 gap-2">
                  <label className="text-xs text-slate-400 block cursor-pointer">
                    Start
                    <PickerField
                      className="mt-1 w-full rounded-md bg-slate-800 px-3 py-2"
                      type="time"
                      value={editShiftForm.startTime}
                      onChange={(e) => setEditShiftForm((f) => ({ ...f, startTime: e.target.value }))}
                      required
                    />
                  </label>
                  <label className="text-xs text-slate-400 block cursor-pointer">
                    End
                    <PickerField
                      className="mt-1 w-full rounded-md bg-slate-800 px-3 py-2"
                      type="time"
                      value={editShiftForm.endTime}
                      onChange={(e) => setEditShiftForm((f) => ({ ...f, endTime: e.target.value }))}
                      required
                    />
                  </label>
                </div>
                <input
                  className="w-full rounded-md bg-slate-800 px-3 py-2"
                  placeholder="Notes"
                  value={editShiftForm.notes}
                  onChange={(e) => setEditShiftForm((f) => ({ ...f, notes: e.target.value }))}
                />
                <div className="flex flex-wrap gap-2 pt-2">
                  <button
                    type="button"
                    className="rounded-md bg-red-700 px-3 py-2 text-sm hover:bg-red-600 disabled:opacity-50"
                    disabled={loading}
                    onClick={() => void deleteShiftFromModal()}
                  >
                    Delete shift
                  </button>
                  <button
                    type="button"
                    className="rounded-md bg-slate-700 px-3 py-2 text-sm ml-auto"
                    onClick={() => setEditShift(null)}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="rounded-md bg-blue-600 px-3 py-2 text-sm font-semibold hover:bg-blue-500 disabled:opacity-50"
                    disabled={loading}
                  >
                    Save changes
                  </button>
                </div>
              </form>
            </div>
          </div>
        )}

        {success && <p className="text-sm text-emerald-400">{success}</p>}
        {error && <p className="text-sm text-red-400">{error}</p>}
        {loading && <p className="text-xs text-slate-500">Loading…</p>}
      </div>
    </main>
  );
}
