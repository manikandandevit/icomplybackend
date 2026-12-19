import { AppError } from "../../core/errors/AppError.js";
import { expandHolidayMap, isWorkingDay } from "../../core/leave/workingDays.js";
import { resolveZone, todayIn } from "../../core/utils/timezone.js";
import { attendanceActorFromReq, caAttendanceService } from "../CAAttendance/caAttendance.service.js";
import { caEmployeesRepository } from "../CAEmployees/caEmployees.repository.js";
import { caEstablishmentsRepository } from "../CAEstablishments/caEstablishments.repository.js";
import { caHolidaysRepository } from "../CAHolidays/caHolidays.repository.js";
import { caLeaveRequestsService, leaveActorFromReq } from "../CALeaveRequests/caLeaveRequests.service.js";
import { matchEstablishments } from "./establishmentMatch.js";
import { LIST_LIMIT, count, datesSummary, failedLines, groupBy, shared, whoOf } from "./replyFormat.js";

/**
 * Attendance capability for company agents.
 * The agent works as the Company Admin and uses the same Attendance service as the Attendance pages
 * (check-in / out, edit time, regularization apply / approve / reject / cancel), so every rule,
 * notification and OT sync stays as it is. Nothing changes without the user approving an action card.
 */

export const hasAttendanceCapability = (agent) => agent.capabilities.includes("Attendance") || agent.capabilities.includes("HRMS");

const adminActor = (req, agentName) => ({
  ...attendanceActorFromReq(req),
  isOwner: true,
  allowedModules: ["all"],
  actorName: `${req.actorName || "Admin"}${agentName ? ` (AI Agent: ${agentName})` : ""}`,
});

/* ───────────── Parse keys (read together with the leave keys in one AI call) ───────────── */

export const ATTENDANCE_PROMPT_KEYS = [
  '"att_action": for topic "attendance" only: "view" (show attendance of a day or dates — one employee or everyone: who is present, absent, late, on leave, not checked in), "report" (statistics or rankings over a period: number of late / absent / present days, OT hours, who was late the most, more than N late days, by employee / establishment / department / date / month), "regularizations" (list regularization requests; pending by default), "check_in" (mark check-in NOW, no time given), "check_out" (mark check-out NOW, no time given), "edit_time" (directly set / change / correct check-in and/or check-out times for a date or dates — no approval; also use this when a check-in / check-out time is given), "regularize" (apply / request a regularization for a date or dates — it goes for approval), "reg_approve", "reg_reject", "reg_cancel" (cancel / withdraw a pending regularization), or "none".',
  '"check_in", "check_out": times the user gave, as "HH:MM" 24-hour (e.g. "9 am" → "09:00", "6.30 pm" → "18:30"), or null.',
  '"all": true when the user means everyone / every matching item (e.g. "all employees", "everyone in Malaysia", "approve all pending regularizations"), else false.',
  '"employees": when the user names SEVERAL employees (codes or names), the list of them as written (e.g. ["EMP-MY-001", "EMP-MY-002"]); otherwise []. For one employee use "employee".',
  '"att_report": for att_action "report" (and optional for "view" / "regularizations"): {"metric": "present" | "absent" | "late" | "early_out" | "no_checkout" | "ot_hours" | "on_leave" | "working_days", "group_by": "none" | "employee" | "date" | "establishment" | "department" | "month", "condition": {"op": ">" | ">=" | "<" | "<=" | "=", "value": number} or null, "sort": "desc" | "asc" | null, "limit": number or null, "reg_status": list of "Pending" | "Approved" | "Rejected" | "Cancelled" ([] = Pending)}.',
].join("\n");

const ATT_ACTIONS = ["view", "report", "regularizations", "check_in", "check_out", "edit_time", "regularize", "reg_approve", "reg_reject", "reg_cancel"];
const METRICS = ["present", "absent", "late", "early_out", "no_checkout", "ot_hours", "on_leave", "working_days"];
const GROUPS = ["none", "employee", "date", "establishment", "department", "month"];
const REG_STATUSES = ["Pending", "Approved", "Rejected", "Cancelled"];
const OPS = [">", ">=", "<", "<=", "="];

const hhmmOk = (v) => {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(v || "").trim());
  return m && Number(m[1]) < 24 && Number(m[2]) < 60 ? `${m[1].padStart(2, "0")}:${m[2]}` : null;
};

/** Cleans the attendance part of the AI's JSON. */
export const cleanAttendance = (raw, topic) => {
  const r = raw?.att_report && typeof raw.att_report === "object" ? raw.att_report : {};
  const cond = r.condition && OPS.includes(r.condition.op) && Number.isFinite(Number(r.condition.value)) ? { op: r.condition.op, value: Number(r.condition.value) } : null;
  return {
    attAction: topic === "attendance" && ATT_ACTIONS.includes(raw?.att_action) ? raw.att_action : "none",
    checkIn: hhmmOk(raw?.check_in),
    checkOut: hhmmOk(raw?.check_out),
    all: raw?.all === true,
    employees: (Array.isArray(raw?.employees) ? raw.employees : [])
      .map((x) => String(x || "").trim())
      .filter(Boolean)
      .slice(0, 200),
    attReport: {
      metric: METRICS.includes(r.metric) ? r.metric : null,
      groupBy: GROUPS.includes(r.group_by) ? r.group_by : "none",
      condition: cond,
      sort: r.sort === "asc" || r.sort === "desc" ? r.sort : null,
      limit: Number.isFinite(Number(r.limit)) && Number(r.limit) > 0 ? Math.min(Number(r.limit), 100) : null,
      regStatus: (Array.isArray(r.reg_status) ? r.reg_status : []).map((x) => REG_STATUSES.find((s) => s.toLowerCase() === String(x).toLowerCase())).filter(Boolean),
    },
  };
};

/* ───────────── Helpers ───────────── */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const fmtDate = (iso) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ""));
  return m ? `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}` : String(iso || "");
};
const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const who = (e) => `${e.name} (${e.employeeCode})`;
const plural = (n, w) => `${n} ${w}${Number(n) === 1 ? "" : "s"}`;
const dayMs = 86400000;
const addDays = (iso, n) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * dayMs).toISOString().slice(0, 10);
const datesBetween = (from, to, cap = 93) => {
  const out = [];
  for (let d = from; d <= to && out.length < cap; d = addDays(d, 1)) out.push(d);
  return out;
};

/** "2026-11-25T01:05:00Z" → "9:05 AM" in the establishment's time zone. */
const fmtTime = (iso, zone) => {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("en-US", { timeZone: zone, hour: "numeric", minute: "2-digit", hour12: true }).format(d);
};
/** Same, as "HH:MM" 24-hour (what the Attendance service takes). */
const hhmmIn = (iso, zone) => {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", hour12: false }).format(d);
};
/** "18:30" → "6:30 PM" */
const label12 = (hhmm) => {
  if (!hhmm) return "";
  const [h, m] = hhmm.split(":").map(Number);
  return `${h % 12 === 0 ? 12 : h % 12}:${String(m).padStart(2, "0")} ${h >= 12 ? "PM" : "AM"}`;
};

/** Employee by code (exact) or name: { match } | { many } | {}. */
const findEmployee = (list, query) => {
  if (!query) return {};
  const q = String(query).trim().toLowerCase();
  const byCode = list.filter((e) => String(e.employeeCode).toLowerCase() === q);
  if (byCode.length === 1) return { match: byCode[0] };
  const n = norm(query);
  const exact = list.filter((e) => norm(e.name) === n);
  if (exact.length === 1) return { match: exact[0] };
  const partial = list.filter((e) => n && (norm(e.name).includes(n) || norm(e.employeeCode).includes(n)));
  if (partial.length === 1) return { match: partial[0] };
  if (exact.length > 1 || partial.length > 1) return { many: (exact.length > 1 ? exact : partial).slice(0, 6) };
  return {};
};

/** Establishments the user named (by name or country). null = no filter. */
const establishmentFilter = (ests, text) => {
  const m = matchEstablishments(ests, text);
  return m ? { ids: new Set(m.hits.map((e) => String(e.id))), found: m.found, label: m.label } : null;
};

const test = (v, c) =>
  !c || (c.op === ">" ? v > c.value : c.op === ">=" ? v >= c.value : c.op === "<" ? v < c.value : c.op === "<=" ? v <= c.value : Math.abs(v - c.value) < 1e-9);

/* ───────────── Loading the company's attendance picture ───────────── */

/**
 * Everything needed to say what each employee's day was: attendance records, approved leave,
 * holidays (by country) and week offs. No attendance record on a working day = absent.
 */
const loadContext = async (req, from, to) => {
  const actor = adminActor(req);
  const [records, leaves, holidays, ests] = await Promise.all([
    caAttendanceService.list(req.companyId, actor, { from, to }),
    caLeaveRequestsService.list(req.companyId, { ...leaveActorFromReq(req), isOwner: true, allowedModules: ["all"] }, undefined, req.companyAccess),
    caHolidaysRepository.list(req.companyId),
    caEstablishmentsRepository.listByCreator(req.companyId),
  ]);
  const estById = new Map(ests.map((e) => [String(e.id), e]));
  const recByKey = new Map(records.map((r) => [`${r.employeeId}|${String(r.date).slice(0, 10)}`, r]));
  const approved = leaves.filter((l) => l.status === "Approved");
  const holidayMaps = new Map();
  const holidaysFor = (countryId) => {
    const key = String(countryId || "");
    if (!holidayMaps.has(key)) holidayMaps.set(key, expandHolidayMap(holidays, key));
    return holidayMaps.get(key);
  };
  const zoneOf = (emp) => {
    const est = estById.get(String(emp.establishmentId));
    return resolveZone(est?.timezone || est?.countryName || est?.countryId || emp.details?.countryId);
  };
  const calendarOf = (emp) => {
    const est = estById.get(String(emp.establishmentId));
    const map = holidaysFor(est?.countryId || emp.details?.countryId || "");
    return { weekOffDay: emp.details?.weekOffDay || "Sunday", holidayMap: map, holidayDates: [...map.keys()] };
  };
  const leaveOn = (emp, date) =>
    approved.find(
      (l) =>
        String(l.employeeId) === String(emp.id) &&
        (Array.isArray(l.leaveDates) && l.leaveDates.length ? l.leaveDates.some((d) => d.date === date) : l.startDate <= date && date <= l.endDate)
    );
  const lastRecord = new Map();
  for (const r of records) {
    const d = String(r.date).slice(0, 10);
    if ((r.checkIn || r.checkOut) && (!lastRecord.has(String(r.employeeId)) || d > lastRecord.get(String(r.employeeId)))) lastRecord.set(String(r.employeeId), d);
  }
  const lastRecordOf = (id) => lastRecord.get(String(id)) || "";
  return { records, recByKey, estById, ests, zoneOf, calendarOf, leaveOn, lastRecordOf };
};

/** What one employee's day was. */
const dayOf = (ctx, emp, date) => {
  const zone = ctx.zoneOf(emp);
  const today = todayIn(zone);
  const rec = ctx.recByKey.get(`${emp.id}|${date}`) || null;
  const cal = ctx.calendarOf(emp);
  const base = { date, rec, zone };
  if (date > today) return { ...base, kind: "future" };
  if (emp.joinDate && date < String(emp.joinDate).slice(0, 10)) return { ...base, kind: "before_join" };
  // Someone who has left: nothing is counted after their last working day (or their last attendance record).
  if (emp.status === "Inactive") {
    const lwd = String(emp.details?.lastWorkingDay || "").slice(0, 10) || ctx.lastRecordOf?.(emp.id) || "";
    if (!lwd || date > lwd) return { ...base, kind: "after_exit" };
  }
  if (rec?.checkIn) {
    return {
      ...base,
      kind: "present",
      late: Boolean(rec.lateCheckIn),
      earlyOut: Boolean(rec.earlyCheckOut),
      noCheckout: !rec.checkOut && date < today,
      ot: Number(rec.otHoursNum) || 0,
    };
  }
  const holiday = cal.holidayMap.get(date);
  if (holiday) return { ...base, kind: "holiday", holiday };
  if (!isWorkingDay(date, cal)) return { ...base, kind: "weekoff", weekOff: cal.weekOffDay };
  const leave = ctx.leaveOn(emp, date);
  if (leave) return { ...base, kind: "leave", leave };
  if (date === today) return { ...base, kind: "not_yet" };
  return { ...base, kind: "absent" };
};

const regText = (rec) =>
  rec?.regularizationStatus ? ` · Regularization ${rec.regularizationStatus.toLowerCase()}` : "";

/** "Present · In 9:05 AM · Out 6:40 PM · Late · OT 1h" */
const dayText = (d) => {
  switch (d.kind) {
    case "present": {
      const r = d.rec;
      const parts = [`Present · In ${fmtTime(r.checkIn, d.zone)}`, r.checkOut ? `Out ${fmtTime(r.checkOut, d.zone)}` : d.noCheckout ? "No check-out" : "Not checked out yet"];
      if (d.late) parts.push("Late");
      if (d.earlyOut) parts.push("Early check-out");
      if (d.ot > 0) parts.push(`OT ${r.otHours || `${d.ot}h`}`);
      return parts.join(" · ") + regText(r);
    }
    case "holiday":
      return `Holiday (${d.holiday})`;
    case "weekoff":
      return `Week off (${d.weekOff})`;
    case "leave":
      return `On leave (${d.leave.leaveTypeName}${d.leave.session && d.leave.session !== "full" ? `, ${d.leave.session === "first-half" ? "first half" : "second half"}` : ""})`;
    case "not_yet":
      return `Not checked in yet${regText(d.rec)}`;
    case "future":
      return "Upcoming";
    case "before_join":
      return "Before joining";
    case "after_exit":
      return "Left the company";
    default:
      return `Absent${regText(d.rec)}`;
  }
};

/** Counts for a set of days. */
const tally = (days) => {
  const t = { present: 0, absent: 0, late: 0, early_out: 0, no_checkout: 0, ot_hours: 0, on_leave: 0, working_days: 0 };
  for (const d of days) {
    if (["present", "absent", "leave", "not_yet"].includes(d.kind)) t.working_days += 1;
    if (d.kind === "present") {
      t.present += 1;
      if (d.late) t.late += 1;
      if (d.earlyOut) t.early_out += 1;
      if (d.noCheckout) t.no_checkout += 1;
      t.ot_hours += d.ot;
    }
    if (d.kind === "absent") t.absent += 1;
    if (d.kind === "leave") t.on_leave += 1;
  }
  t.ot_hours = Math.round(t.ot_hours * 10) / 10;
  return t;
};
const summaryText = (t) =>
  [
    `${t.present} present`,
    t.late ? `${t.late} late` : "",
    `${t.absent} absent`,
    t.on_leave ? `${t.on_leave} on leave` : "",
    t.early_out ? `${t.early_out} early check-out` : "",
    t.no_checkout ? `${t.no_checkout} no check-out` : "",
    t.ot_hours ? `OT ${t.ot_hours}h` : "",
  ]
    .filter(Boolean)
    .join(", ");

const METRIC_LABEL = {
  present: "present days",
  absent: "absent days",
  late: "late check-ins",
  early_out: "early check-outs",
  no_checkout: "missed check-outs",
  ot_hours: "OT hours",
  on_leave: "leave days",
  working_days: "working days",
};
const metricValue = (m, v) => (m === "ot_hours" ? `${v}h` : `${v} ${v === 1 ? METRIC_LABEL[m].replace(/s$/, "").replace(/ies$/, "y") : METRIC_LABEL[m]}`);

/* ───────────── Answers ───────────── */

/** Period the user asked about; defaults to today for views / reports. */
const periodOf = (q, zone) => {
  if (q.dates?.length) return { list: q.dates.map((d) => d.date), from: q.dates[0].date, to: q.dates[q.dates.length - 1].date };
  const from = q.startDate || q.date || todayIn(zone);
  const to = q.endDate && q.endDate >= from ? q.endDate : from;
  return { list: datesBetween(from, to), from, to };
};
const periodText = (p) => (p.from === p.to ? `on ${fmtDate(p.from)}` : p.list.length && p.list.length !== datesBetween(p.from, p.to).length ? p.list.map(fmtDate).join(", ") : `from ${fmtDate(p.from)} to ${fmtDate(p.to)}`);

export const answerAttendanceMessage = async (req, agent, q) => {
  if (!q || q.topic !== "attendance" || q.attAction === "none") return null;

  const everyone = await caEmployeesRepository.list(req.companyId);
  const all = everyone.filter((e) => e.status !== "Inactive");
  const ests = await caEstablishmentsRepository.listByCreator(req.companyId);
  const est = establishmentFilter(ests, q.establishment);
  if (est && !est.found) return { reply: `I couldn't find an establishment or country called "${est.label}".` };

  // Named employees: one ("employee") or several ("employees"); codes are matched exactly, names if unique.
  const named = [...new Set([...(q.employees || []), ...(q.employee ? [q.employee] : [])])];
  const picked = [];
  const notFound = [];
  // History (view / report / regularization list) may name people who have since left; actions use active employees.
  const history = ["view", "report", "regularizations"].includes(q.attAction);
  for (const text of named) {
    const found = findEmployee(history ? everyone : all, text);
    if (found.many) return { reply: `Which employee do you mean by "${text}": ${found.many.map(who).join(", ")}? Please use employee codes.` };
    if (found.match) {
      if (!picked.some((e) => e.id === found.match.id)) picked.push(found.match);
    } else notFound.push(text);
  }
  if (named.length && !picked.length) {
    return { reply: `I couldn't find active employee${notFound.length === 1 ? "" : "s"} ${notFound.map((t) => `"${t}"`).join(", ")}. Please check the employee code${notFound.length === 1 ? "" : "s"}.` };
  }
  const emp = picked.length === 1 ? picked[0] : null;
  const inGroup = (e) => (!est || est.ids.has(String(e.establishmentId))) && (!q.department || norm(e.departmentName).includes(norm(q.department)));
  const scoped = picked.length ? picked : (history ? everyone : all).filter(inGroup);
  const groupText = `${est ? ` in ${est.label}` : ""}${q.department ? ` in the ${q.department} department` : ""}`;
  const scopeText = picked.length
    ? picked.length === 1
      ? ` for ${who(emp)}`
      : ` for ${picked.length} employees`
    : groupText;
  const zone = resolveZone(ests.find((e) => String(e.id) === String(scoped[0]?.establishmentId))?.timezone || ests[0]?.countryName);
  const missing = notFound.length ? `Not found (skipped): ${notFound.join(", ")}.` : "";

  // Actions that change attendance need employee codes, or "all" (everyone, or everyone in a group).
  const targetsForAction = () => {
    if (picked.length) return { emps: picked };
    if (q.all) {
      if (!scoped.length) return { reply: `No active employees${groupText}.` };
      return { emps: scoped };
    }
    if (est || q.department) {
      return { reply: `Everyone${groupText} (${plural(scoped.length, "employee")})? Say "all" to confirm, or give the employee codes (e.g. EMP-MY-001, EMP-MY-002).` };
    }
    return { reply: `Which employees? Please give the employee codes (e.g. EMP-MY-001, EMP-MY-002), or say "all" for everyone.` };
  };
  const withMissing = (out) => (missing && out?.reply ? { ...out, reply: `${out.reply}\n${missing}` } : out);

  switch (q.attAction) {
    case "view":
    case "report":
      return withMissing(await viewOrReport(req, q, scoped, emp, scopeText, zone));
    case "regularizations":
      return withMissing(await listRegularizations(req, q, { everyone, emp, picked, est, scopeText }));
    case "check_in":
    case "check_out": {
      const t = targetsForAction();
      return t.reply ? t : withMissing(await punchCard(req, q, t.emps));
    }
    case "edit_time":
    case "regularize": {
      const t = targetsForAction();
      return t.reply ? t : withMissing(await timeCard(req, q, t.emps, picked.length ? "" : groupText));
    }
    case "reg_approve":
    case "reg_reject":
    case "reg_cancel":
      return withMissing(await reviewCard(req, picked.length > 1 ? { ...q, all: true } : q, emp, scoped, scopeText));
    default:
      return null;
  }
};

const viewOrReport = async (req, q, scoped, emp, scopeText, zone) => {
  if (!scoped.length) return { reply: `No active employees${scopeText}.` };
  const p = periodOf(q, zone);
  if (datesBetween(p.from, p.to, 400).length > 93) return { reply: "That period is too long. Please ask for up to 3 months at a time." };
  const ctx = await loadContext(req, p.from, p.to);
  // Employees who have left are included only if they worked in this period.
  const people = scoped.filter(
    (e) => e.status !== "Inactive" || ctx.lastRecordOf(e.id) || String(e.details?.lastWorkingDay || "").slice(0, 10) >= p.from
  );
  if (!people.length) return { reply: `No employees${scopeText} ${periodText(p)}.` };
  const cells = people.map((e) => ({ emp: e, days: p.list.map((d) => dayOf(ctx, e, d)) }));
  const r = q.attReport;

  // Statistics / rankings.
  if (q.attAction === "report" && r.metric) {
    const keyOf = (e, d) => {
      switch (r.groupBy) {
        case "employee":
          return who(e);
        case "date":
          return fmtDate(d.date);
        case "month":
          return `${MONTHS[Number(d.date.slice(5, 7)) - 1]} ${d.date.slice(0, 4)}`;
        case "establishment":
          return e.establishmentName || "—";
        case "department":
          return e.departmentName || "—";
        default:
          return "All";
      }
    };
    const groups = new Map();
    for (const c of cells) {
      for (const d of c.days) {
        const k = keyOf(c.emp, d);
        if (!groups.has(k)) groups.set(k, []);
        groups.get(k).push(d);
      }
    }
    let rows = [...groups.entries()].map(([k, days]) => [k, tally(days)[r.metric]]).filter(([, v]) => test(v, r.condition));
    const what = `${METRIC_LABEL[r.metric]}${scopeText} ${periodText(p)}`;
    if (r.groupBy === "none") return { reply: `${metricValue(r.metric, rows[0]?.[1] ?? 0)}${scopeText} ${periodText(p)}.` };
    rows = rows.filter(([, v]) => v > 0 || r.condition);
    if (!rows.length) return { reply: `No ${what}${r.condition ? ` (${r.condition.op} ${r.condition.value})` : ""}.` };
    rows.sort((a, b) => (r.sort === "asc" ? a[1] - b[1] : b[1] - a[1]));
    if (r.limit === 1 && r.sort) {
      const top = rows[0][1];
      const names = rows.filter(([, v]) => v === top).map(([k]) => k);
      return { reply: `${names.join(", ")} ${names.length > 1 ? "have" : "has"} the ${r.sort === "asc" ? "fewest" : "most"} ${METRIC_LABEL[r.metric]}${scopeText} ${periodText(p)}: ${metricValue(r.metric, top)}.` };
    }
    if (r.limit) rows = rows.slice(0, r.limit);
    return { reply: [`${METRIC_LABEL[r.metric].charAt(0).toUpperCase()}${METRIC_LABEL[r.metric].slice(1)}${scopeText} ${periodText(p)} by ${r.groupBy}:`, ...rows.slice(0, 50).map(([k, v]) => `• ${k}: ${metricValue(r.metric, v)}`)].join("\n") };
  }

  // One employee: day by day.
  if (emp) {
    const days = cells[0].days;
    if (days.length === 1) return { reply: `${who(emp)} ${periodText(p)}: ${dayText(days[0])}.` };
    const head = `Attendance of ${who(emp)} ${periodText(p)}: ${summaryText(tally(days))}.`;
    if (days.length <= 7) return { reply: [head, ...days.map((d) => `• ${fmtDate(d.date)}: ${dayText(d)}`)].join("\n") };
    // Longer periods: only the days that need attention (absent, late, early out, missing check-out, leave).
    const notable = days.filter((d) => d.kind === "absent" || d.kind === "leave" || d.kind === "not_yet" || (d.kind === "present" && (d.late || d.earlyOut || d.noCheckout)));
    if (!notable.length) return { reply: `${head}\nNo absences, late check-ins or early check-outs.` };
    return {
      reply: [head, ...notable.slice(0, LIST_LIMIT).map((d) => `• ${fmtDate(d.date)}: ${dayText(d)}`), ...(notable.length > LIST_LIMIT ? [`…and ${notable.length - LIST_LIMIT} more days`] : [])].join("\n"),
    };
  }

  // Everyone, one day: grouped lists.
  if (p.list.length === 1) {
    const day = cells.map((c) => ({ emp: c.emp, d: c.days[0] }));
    const t = tally(day.map((x) => x.d));
    const line = (x) => `• ${who(x.emp)} · ${dayText(x.d)}`;
    const part = (title, rows) => (rows.length ? [`${title} (${rows.length}):`, ...rows.slice(0, 40).map(line)] : []);
    const notYet = day.filter((x) => x.d.kind === "not_yet");
    return {
      reply: [
        `Attendance${scopeText} ${periodText(p)}: ${summaryText(t)}${notYet.length ? `, ${notYet.length} not checked in yet` : ""}.`,
        ...part("Present", day.filter((x) => x.d.kind === "present")),
        ...part("Absent", day.filter((x) => x.d.kind === "absent")),
        ...part("Not checked in yet", notYet),
        ...part("On leave", day.filter((x) => x.d.kind === "leave")),
        ...part("Holiday / week off", day.filter((x) => x.d.kind === "holiday" || x.d.kind === "weekoff")),
      ].join("\n"),
    };
  }

  // Everyone, several days: one summary line each.
  return {
    reply: [`Attendance${scopeText} ${periodText(p)}:`, ...cells.slice(0, 60).map((c) => `• ${who(c.emp)}: ${summaryText(tally(c.days))}`)].join("\n"),
  };
};

/**
 * Regularization requests. A period with no status = every status (history); no period and no status = pending.
 * Inactive employees' past requests are included; filters use the record's own establishment.
 */
const listRegularizations = async (req, q, { everyone, emp, picked = [], est, scopeText }) => {
  const p = q.startDate || q.dates?.length ? periodOf(q, "Asia/Singapore") : null;
  const statuses = q.attReport.regStatus.length ? q.attReport.regStatus : p ? REG_STATUSES : ["Pending"];
  const records = await caAttendanceService.list(req.companyId, adminActor(req), p ? { from: p.from, to: p.to } : {});
  const empById = new Map(everyone.map((e) => [String(e.id), e]));
  const rows = records
    .filter((r) => statuses.includes(r.regularizationStatus))
    .filter((r) => !picked.length || picked.some((e) => String(e.id) === String(r.employeeId)))
    .filter((r) => !est || est.ids.has(String(r.establishmentId ?? empById.get(String(r.employeeId))?.establishmentId)))
    .filter((r) => !q.department || norm(empById.get(String(r.employeeId))?.departmentName).includes(norm(q.department)))
    .sort((a, b) => String(b.date).localeCompare(String(a.date)));
  const allStatuses = statuses.length === REG_STATUSES.length;
  const what = (n) => `${allStatuses ? "" : `${statuses.map((s) => s.toLowerCase()).join(" / ")} `}regularization request${n === 1 ? "" : "s"}${scopeText}${p ? ` ${periodText(p)}` : ""}`;
  if (!rows.length) return { reply: `There are no ${what(2)}.` };
  const counts = allStatuses
    ? ` (${REG_STATUSES.map((s) => [s, rows.filter((r) => r.regularizationStatus === s).length]).filter(([, n]) => n).map(([s, n]) => `${n} ${s.toLowerCase()}`).join(", ")})`
    : "";
  const people = groupBy(rows, (r) => `${r.employeeName} (${r.employeeCode})`);
  const oneStatus = shared(rows, (r) => r.regularizationStatus);
  const head = `${people.length === 1 && !scopeText.includes(people[0][0]) ? `${people[0][0]}: ` : ""}${rows.length} ${what(rows.length)}${counts}`;
  if (rows.length <= LIST_LIMIT) {
    return { reply: [`${head}:`, ...rows.map((r) => `• ${regLine(r, { withEmp: people.length > 1, withStatus: !oneStatus })}`)].join("\n") };
  }
  if (people.length === 1) return { reply: `${head}.\nDates: ${datesSummary(rows.map((r) => r.date))}.` };
  return {
    reply: [`${head}:`, ...people.slice(0, 25).map(([w, list]) => `• ${w}: ${count(list.length, "request")} · ${datesSummary(list.map((r) => r.date))}`), ...(people.length > 25 ? [`…and ${people.length - 25} more employees`] : [])].join("\n"),
  };
};

const regLine = (r, { withEmp = true, withStatus = true } = {}) => {
  const zone = r.timeZone || "Asia/Kolkata";
  const reqd = `${fmtTime(r.requestedCheckIn, zone) || "—"} – ${fmtTime(r.requestedCheckOut, zone) || "—"}`;
  return [
    withEmp ? `${r.employeeName} (${r.employeeCode})` : "",
    fmtDate(r.date),
    reqd,
    withStatus ? r.regularizationStatus : "",
    r.regularizationReason ? `"${String(r.regularizationReason).replace(/ \[via AI Agent[^\]]*\]/, "").slice(0, 50)}"` : "",
  ]
    .filter(Boolean)
    .join(" · ");
};

/* ───────────── Cards ───────────── */

const MAX_ENTRIES = 300;

/** Check-in / check-out NOW for one or more employees. */
const punchCard = async (req, q, emps) => {
  const isIn = q.attAction === "check_in";
  const t = todayIn("Asia/Kolkata");
  const ctx = await loadContext(req, addDays(t, -1), addDays(t, 1));
  const ok = [];
  const rows = [];
  const skipped = [];
  for (const emp of emps.slice(0, MAX_ENTRIES)) {
    const zone = ctx.zoneOf(emp);
    const today = todayIn(zone);
    const rec = ctx.recByKey.get(`${emp.id}|${today}`);
    let why = "";
    if (isIn && rec?.checkIn) why = `already checked in at ${fmtTime(rec.checkIn, zone)}`;
    if (!isIn && !rec?.checkIn) why = "not checked in today";
    if (!isIn && rec?.checkOut) why = `already checked out at ${fmtTime(rec.checkOut, zone)}`;
    const d = dayOf(ctx, emp, today);
    const note = d.kind === "holiday" ? `holiday (${d.holiday})` : d.kind === "weekoff" ? "week off" : d.kind === "leave" ? "on approved leave" : "";
    if (why) {
      skipped.push(`${who(emp)}: ${why}`);
      rows.push({ label: who(emp), value: `Skipped — ${why}` });
      continue;
    }
    ok.push(emp.id);
    rows.push({ label: who(emp), value: `${isIn ? "Check in" : `In ${fmtTime(rec.checkIn, zone)} → check out`} now (${fmtTime(new Date().toISOString(), zone)})${note ? ` · note: ${note}` : ""}` });
  }
  if (!ok.length) return { reply: [`Nothing to ${isIn ? "check in" : "check out"}:`, ...skipped.slice(0, 30).map((x) => `• ${x}`)].join("\n") };
  const n = plural(ok.length, "employee");
  return {
    reply: `${isIn ? "Check in" : "Check out"} ${ok.length === 1 ? rows.find((r) => !r.value.startsWith("Skipped")).label : n} now?${skipped.length ? ` ${skipped.length} skipped.` : ""}`,
    action: {
      type: isIn ? "attendance_check_in" : "attendance_check_out",
      title: isIn ? "Check in" : "Check out",
      employee: ok.length === 1 ? rows.find((r) => !r.value.startsWith("Skipped")).label : n,
      rows: rows.slice(0, 60).concat(rows.length > 60 ? [{ label: "…", value: `and ${rows.length - 60} more` }] : []),
      note: isIn ? "" : "OT is recalculated after check-out.",
      noteTone: "",
      confirmLabel: isIn ? `Check in${ok.length > 1 ? ` (${ok.length})` : ""}` : `Check out${ok.length > 1 ? ` (${ok.length})` : ""}`,
      payload: { employeeIds: ok },
    },
  };
};

/** Why a date can't be changed / regularized for this employee ("" = fine), plus the times to use. */
const planDay = (ctx, emp, date, q, regularize) => {
  const d = dayOf(ctx, emp, date);
  const rec = d.rec;
  let why = "";
  if (d.kind === "future") why = "future date";
  else if (d.kind === "before_join") why = "before joining";
  else if (d.kind === "holiday") why = `holiday (${d.holiday})`;
  else if (d.kind === "weekoff") why = `week off (${d.weekOff})`;
  else if (d.kind === "leave" && (!d.leave.session || d.leave.session === "full")) why = `on leave (${d.leave.leaveTypeName})`;
  else if (regularize && rec?.regularizationStatus === "Pending") why = "a regularization is already pending";
  else if (regularize && rec?.regularizationStatus === "Approved") why = "already regularized and approved";
  else if (regularize && rec?.checkIn && rec?.checkOut && !rec.lateCheckIn && !rec.earlyCheckOut) why = "attendance is already correct (on time, full shift)";
  const checkIn = q.checkIn || hhmmIn(rec?.checkIn, d.zone);
  const checkOut = q.checkOut || (q.checkIn ? hhmmIn(rec?.checkOut, d.zone) : null) || null;
  if (!why && !checkIn) why = "no check-in on this day — give a check-in time too";
  if (!why && checkOut && checkOut <= checkIn) why = "check-out would be before check-in";
  if (!why && rec?.checkIn && hhmmIn(rec.checkIn, d.zone) === checkIn && (hhmmIn(rec.checkOut, d.zone) || null) === checkOut) why = "times are already the same";
  const before = rec?.checkIn ? `${fmtTime(rec.checkIn, d.zone)} – ${rec.checkOut ? fmtTime(rec.checkOut, d.zone) : "no check-out"}` : "No check-in";
  return { why, before, checkIn, checkOut };
};

const shortDates = (dates) => (dates.length <= 4 ? dates.map(fmtDate).join(", ") : `${fmtDate(dates[0])} – ${fmtDate(dates[dates.length - 1])} (${dates.length} days)`);

/** Edit time (direct) or regularization (approval) for one or more employees and one or more dates. */
const timeCard = async (req, q, emps, groupText = "") => {
  const regularize = q.attAction === "regularize";
  const one = emps.length === 1 ? emps[0] : null;
  const forWho = one ? who(one) : `${plural(emps.length, "employee")}${groupText}`;
  if (!q.dates?.length && !q.startDate && !q.date) {
    return { reply: `Which date${regularize ? "s should be regularized" : "s should I update"} for ${forWho}? You can give one date, a range or separate dates.` };
  }
  if (!q.checkIn && !q.checkOut) {
    return { reply: `What ${regularize ? "check-in and check-out times should be requested" : "check-in and/or check-out time should I set"} for ${forWho}?` };
  }
  if (q.checkIn && q.checkOut && q.checkOut <= q.checkIn) return { reply: `Check-out (${label12(q.checkOut)}) must be after check-in (${label12(q.checkIn)}).` };

  const p = periodOf(q, "Asia/Kolkata");
  if (p.list.length > 31) return { reply: "Please give up to 31 days at a time." };
  if (emps.length * p.list.length > MAX_ENTRIES * 3) {
    return { reply: `That's ${emps.length} employees × ${p.list.length} days — too many for one go. Please split it (e.g. a shorter range or one establishment at a time).` };
  }
  const ctx = await loadContext(req, p.from, p.to);

  const entries = [];
  const rows = [];
  let skippedCount = 0;
  const skipLines = [];
  for (const emp of emps) {
    const mine = [];
    const skips = [];
    for (const date of p.list) {
      const plan = planDay(ctx, emp, date, q, regularize);
      if (plan.why) {
        skips.push({ date, why: plan.why });
        if (one) rows.push({ label: fmtDate(date), value: `Skipped — ${plan.why}` });
        continue;
      }
      mine.push({ employeeId: emp.id, date, checkIn: plan.checkIn, checkOut: plan.checkOut });
      if (one) rows.push({ label: fmtDate(date), value: `${plan.before} → ${label12(plan.checkIn)} – ${plan.checkOut ? label12(plan.checkOut) : "no check-out"}` });
    }
    skippedCount += skips.length;
    skips.forEach((x) => skipLines.push(`${one ? "" : `${who(emp)} · `}${fmtDate(x.date)}: ${x.why}`));
    entries.push(...mine);
    if (!one) {
      const times = mine[0] ? `${label12(mine[0].checkIn)} – ${mine[0].checkOut ? label12(mine[0].checkOut) : "no check-out"}` : "";
      const sameTimes = mine.every((m) => m.checkIn === mine[0]?.checkIn && m.checkOut === mine[0]?.checkOut);
      const why = [...new Set(skips.map((x) => x.why.replace(/ \(.*\)$/, "")))].join(", ");
      rows.push({
        label: who(emp),
        value: mine.length
          ? `${shortDates(mine.map((m) => m.date))} → ${sameTimes ? times : "times as given"}${skips.length ? ` · ${skips.length} skipped (${why})` : ""}`
          : `Skipped — ${why}`,
      });
    }
  }
  if (entries.length > MAX_ENTRIES) {
    return { reply: `That's ${entries.length} attendance entries — the limit is ${MAX_ENTRIES} at a time. Please use a shorter range or fewer employees.` };
  }
  if (!entries.length) {
    return { reply: [`Nothing to ${regularize ? "regularize" : "change"} for ${forWho}:`, ...skipLines.slice(0, 30).map((x) => `• ${x}`), ...(skipLines.length > 30 ? [`…and ${skipLines.length - 30} more`] : [])].join("\n") };
  }

  const empCount = new Set(entries.map((e) => e.employeeId)).size;
  const size = one ? plural(entries.length, "day") : `${plural(empCount, "employee")}, ${plural(entries.length, "entry").replace("entrys", "entries")}`;
  if (one && p.list.length > 7) {
    // Long ranges: a short summary instead of one row per day.
    const times = shared(entries, (e) => `${label12(e.checkIn)} – ${e.checkOut ? label12(e.checkOut) : "no check-out"}`);
    const skipWhy = [...new Set(skipLines.map((l) => l.replace(/^.*?: /, "").replace(/ \(.*\)$/, "")))].join(", ");
    rows.length = 0;
    rows.push({ label: "Dates", value: datesSummary(entries.map((e) => e.date)) });
    rows.push({ label: "New times", value: times || "as given per day" });
    if (skippedCount) rows.push({ label: "Skipped", value: `${count(skippedCount, "day")} (${skipWhy})` });
  }
  if (one) rows.unshift({ label: "Employee", value: who(one) });
  else rows.unshift({ label: "Total", value: `${size}${skippedCount ? ` · ${skippedCount} skipped` : ""}` });
  const shown = rows.slice(0, 70).concat(rows.length > 70 ? [{ label: "…", value: `and ${rows.length - 70} more` }] : []);
  return {
    reply: regularize
      ? `Regularization request for ${forWho} (${size}). It goes to the reporting manager / admin for approval. Check the times, add a reason and confirm.${skippedCount ? ` ${skippedCount} skipped.` : ""}`
      : `Update the attendance of ${forWho} (${size})? This changes the times directly, no approval needed.${skippedCount ? ` ${skippedCount} skipped.` : ""}`,
    action: {
      type: regularize ? "attendance_regularize" : "attendance_edit",
      title: regularize ? "Apply regularization" : "Edit attendance time",
      employee: forWho,
      rows: shown,
      note: regularize ? "Managers are notified. OT is recalculated when approved." : "Status becomes Present and OT is recalculated for these dates.",
      noteTone: "",
      reasonLabel: regularize ? "Reason" : "Note (optional)",
      reasonRequired: regularize,
      reason: q.reason || "",
      confirmLabel: regularize ? `Apply regularization (${entries.length})` : `Update (${entries.length})`,
      payload: { entries },
    },
  };
};

/** Approve / reject / cancel pending regularization requests. */
const reviewCard = async (req, q, emp, scoped, scopeText) => {
  const records = await caAttendanceService.list(req.companyId, adminActor(req), {});
  const ids = new Set(scoped.map((e) => String(e.id)));
  let pending = records.filter((r) => r.regularizationStatus === "Pending" && ids.has(String(r.employeeId)));
  const wanted = q.dates?.length ? new Set(q.dates.map((d) => d.date)) : q.startDate ? new Set(datesBetween(q.startDate, q.endDate || q.startDate)) : null;
  if (wanted) pending = pending.filter((r) => wanted.has(String(r.date).slice(0, 10)));
  const verb = q.attAction === "reg_approve" ? "approve" : q.attAction === "reg_reject" ? "reject" : "cancel";
  if (!pending.length) return { reply: `There are no pending regularization requests${scopeText}${wanted ? " for that date" : ""} to ${verb}.` };
  if (pending.length > 1 && !q.all) {
    const people = groupBy(pending, (r) => `${r.employeeName} (${r.employeeCode})`);
    const lines =
      pending.length <= 6
        ? pending.map((r) => `• ${regLine(r, { withEmp: people.length > 1, withStatus: false })}`)
        : people.slice(0, 10).map(([w, list]) => `• ${w}: ${count(list.length, "request")} · ${datesSummary(list.map((r) => r.date))}`);
    if (!emp) return { reply: [`${pending.length} pending regularization requests${scopeText}. Which one should I ${verb}? Give the employee code and date, or say "all".`, ...lines].join("\n") };
    return { reply: [`Which one should I ${verb}? Give the date, or say "all".`, ...lines].join("\n") };
  }
  const picked = pending.slice(0, 100);
  const n = plural(picked.length, "request");
  return {
    reply: `${verb.charAt(0).toUpperCase()}${verb.slice(1)} ${picked.length === 1 ? "this regularization request" : `these ${n}`}?`,
    action: {
      type: `attendance_reg_${verb}`,
      title: `${verb.charAt(0).toUpperCase()}${verb.slice(1)} regularization`,
      employee: whoOf(picked),
      rows: groupBy(picked, (r) => `${r.employeeName} (${r.employeeCode})`).map(([w, list]) => ({
        label: w,
        value: list.length === 1 ? regLine(list[0], { withEmp: false, withStatus: false }) : `${count(list.length, "request")} · ${datesSummary(list.map((r) => r.date))}`,
      })),
      note: verb === "approve" ? "Approved times replace the attendance; OT is recalculated and the employee is notified." : "",
      reasonLabel: verb === "reject" ? "Reason for rejecting" : verb === "approve" ? "Comment (optional)" : "",
      reasonRequired: verb === "reject",
      reason: q.reason || "",
      danger: verb !== "approve",
      confirmLabel: `${verb.charAt(0).toUpperCase()}${verb.slice(1)}${picked.length > 1 ? ` all (${picked.length})` : ""}`,
      payload: { ids: picked.map((r) => String(r.id)) },
    },
  };
};

/* ───────────── Running an approved card ───────────── */

/** Runs fn for every item, a few at a time (fast enough for bulk, gentle on the database). */
export const eachLimited = async (items, n, fn) => {
  for (let i = 0; i < items.length; i += n) await Promise.all(items.slice(i, i + n).map(fn));
};

export const isAttendanceAction = (type) => String(type || "").startsWith("attendance_");

export const runAttendanceAction = async (req, type, payload, reason, agentName) => {
  const actor = adminActor(req, agentName);
  const p = payload && typeof payload === "object" ? payload : {};
  const note = String(reason || "").trim();
  const tag = agentName ? ` [via AI Agent: ${agentName}]` : "";

  switch (type) {
    case "attendance_check_in":
    case "attendance_check_out": {
      const ids = (Array.isArray(p.employeeIds) ? p.employeeIds : p.employeeId ? [p.employeeId] : []).map(String).slice(0, MAX_ENTRIES);
      if (!ids.length) throw new AppError("No employee selected", 422, "VALIDATION_ERROR");
      const isIn = type === "attendance_check_in";
      const done = [];
      const failed = [];
      await eachLimited(ids, 4, async (id) => {
        const e = await caEmployeesRepository.findById(id, req.companyId);
        try {
          if (!e) throw new AppError("Employee not found", 404, "EMPLOYEE_NOT_FOUND");
          const rec = await caAttendanceService.punch(req.companyId, isIn ? "in" : "out", { employeeId: e.id }, actor);
          const zone = rec?.timeZone || resolveZone(e.details?.countryId);
          done.push(`${who(e)} at ${fmtTime(isIn ? rec?.checkIn : rec?.checkOut, zone) || fmtTime(new Date().toISOString(), zone)}`);
        } catch (error) {
          failed.push(`${e ? who(e) : `#${id}`}: ${error?.message || "failed"}`);
        }
      });
      if (!done.length) throw new AppError(`Nothing was done: ${failed.slice(0, 10).join("; ")}`, 422, "ATTENDANCE_FAILED");
      const head = done.length === 1 ? `✅ ${isIn ? "Checked in" : "Checked out"} ${done[0]}.` : `✅ ${isIn ? "Checked in" : "Checked out"} ${done.length} employees.`;
      return head + failedLines(failed);
    }

    case "attendance_edit":
    case "attendance_regularize": {
      const entries = (
        Array.isArray(p.entries)
          ? p.entries
          : (Array.isArray(p.items) ? p.items : []).map((it) => ({ ...it, employeeId: p.employeeId }))
      ).slice(0, MAX_ENTRIES);
      if (!entries.length) throw new AppError("No dates to update", 422, "VALIDATION_ERROR");
      if (type === "attendance_regularize" && !note) throw new AppError("Reason is required", 422, "REASON_REQUIRED");
      const people = new Map();
      const done = [];
      const failed = [];
      await eachLimited(entries, 4, async (it) => {
        if (!people.has(String(it.employeeId))) people.set(String(it.employeeId), await caEmployeesRepository.findById(it.employeeId, req.companyId));
        const e = people.get(String(it.employeeId));
        const label = `${e ? who(e) : `#${it.employeeId}`} · ${fmtDate(it.date)}`;
        try {
          if (!e) throw new AppError("Employee not found", 404, "EMPLOYEE_NOT_FOUND");
          if (type === "attendance_edit") {
            await caAttendanceService.updateTimes("new", req.companyId, { employeeId: e.id, date: it.date, checkIn: it.checkIn, checkOut: it.checkOut || "" }, actor);
          } else {
            await caAttendanceService.applyRegularization(
              req.companyId,
              { employeeId: e.id, date: it.date, checkIn: it.checkIn, checkOut: it.checkOut || "", reason: `${note}${tag}` },
              actor,
            );
          }
          done.push({ e, it });
        } catch (error) {
          failed.push(`${label}: ${error?.message || "failed"}`);
        }
      });
      if (!done.length) throw new AppError(`Nothing was ${type === "attendance_edit" ? "updated" : "submitted"}: ${failed.slice(0, 10).join("; ")}`, 422, "ATTENDANCE_FAILED");
      const empCount = new Set(done.map((d) => d.e.id)).size;
      const times = shared(done, (d) => `${label12(d.it.checkIn)} – ${d.it.checkOut ? label12(d.it.checkOut) : "no check-out"}`);
      const dates = datesSummary(done.map((d) => d.it.date));
      const head =
        empCount === 1
          ? type === "attendance_edit"
            ? `✅ Attendance updated for ${who(done[0].e)}: ${dates}${times ? ` · ${times}` : ""}. OT recalculated.`
            : `✅ Regularization requested for ${who(done[0].e)}: ${dates}${times ? ` · ${times}` : ""}. Pending approval — the manager has been notified.`
          : type === "attendance_edit"
            ? `✅ Attendance updated for ${empCount} employees (${count(done.length, "entry", "entries")}). OT recalculated.`
            : `✅ Regularization requested for ${empCount} employees (${count(done.length, "entry", "entries")}). Pending approval — managers have been notified.`;
      return head + failedLines(failed);
    }

    case "attendance_reg_approve":
    case "attendance_reg_reject":
    case "attendance_reg_cancel": {
      const ids = (Array.isArray(p.ids) ? p.ids : []).map(String).slice(0, 100);
      if (!ids.length) throw new AppError("No request selected", 422, "VALIDATION_ERROR");
      if (type === "attendance_reg_reject" && !note) throw new AppError("Enter a reason for rejecting", 422, "REASON_REQUIRED");
      const done = [];
      const failed = [];
      await eachLimited(ids, 4, async (id) => {
        try {
          const rec =
            type === "attendance_reg_cancel"
              ? await caAttendanceService.cancelRegularization(id, req.companyId, actor)
              : await caAttendanceService.regularize(
                  id,
                  req.companyId,
                  { status: type === "attendance_reg_approve" ? "Approved" : "Rejected", adminReply: note ? `${note}${tag}` : tag.trim() },
                  actor,
                );
          done.push(rec);
        } catch (error) {
          failed.push(`#${id}: ${error?.message || "failed"}`);
        }
      });
      const verb = type === "attendance_reg_approve" ? "approved" : type === "attendance_reg_reject" ? "rejected" : "cancelled";
      if (!done.length) throw new AppError(`Nothing was ${verb}: ${failed.join("; ")}`, 422, "ATTENDANCE_FAILED");
      const w = whoOf(done);
      const one = !/^\d+ employees$/.test(w);
      const head = `✅ ${verb.charAt(0).toUpperCase()}${verb.slice(1)} ${count(done.length, "regularization request")} for ${w}${one ? ` · ${datesSummary(done.map((r) => r.date))}` : ""}.${verb === "cancelled" ? "" : ` ${one ? "The employee has" : "Employees have"} been notified.`}`;
      return head + failedLines(failed);
    }

    default:
      throw new AppError("Unknown action", 400, "BAD_REQUEST");
  }
};

/* Shared with the Overtime agent. */
export { findEmployee, establishmentFilter, loadContext, dayOf, fmtDate, who, plural, norm, periodOf, periodText, datesBetween, MONTHS };
