import { AppError } from "../../core/errors/AppError.js";
import { askAi } from "../AiChat/aiChat.provider.js";
import { caEmployeesRepository } from "../CAEmployees/caEmployees.repository.js";
import { caHrMasterRepository } from "../CAHrMaster/caHrMaster.repository.js";
import { caEstablishmentsRepository } from "../CAEstablishments/caEstablishments.repository.js";
import { caLeaveRequestsRepository } from "../CALeaveRequests/caLeaveRequests.repository.js";
import { leaveCalendarFor } from "../CALeaveRequests/leaveCalendar.js";
import { caLeaveYearBalancesService } from "../CALeaveYearBalances/caLeaveYearBalances.service.js";
import { calculateSandwichLeave } from "../../core/leave/sandwichLeave.js";
import { expandHolidayMap, isWorkingDay } from "../../core/leave/workingDays.js";
import { caHolidaysRepository } from "../CAHolidays/caHolidays.repository.js";
import { bridgedOffDays, totalUnits } from "../../core/leave/leaveDates.js";
import { caLeaveRequestsService, leaveActorFromReq } from "../CALeaveRequests/caLeaveRequests.service.js";
import { validateLeaveRequestBody } from "../CALeaveRequests/caLeaveRequests.validator.js";
import { caLeaveRevokesService } from "../CALeaveRevokes/caLeaveRevokes.service.js";
import { caLeaveEntitlementsRepository } from "../CALeaveEntitlements/caLeaveEntitlements.repository.js";
import { validateRevokeBody } from "../CALeaveRevokes/caLeaveRevokes.validator.js";
import { REPORT_PROMPT_KEYS, answerReport, cleanReport } from "./leaveReports.js";
import { ATTENDANCE_PROMPT_KEYS, cleanAttendance } from "./attendanceAgent.js";
import { matchEstablishments } from "./establishmentMatch.js";
import { OVERTIME_PROMPT_KEYS, cleanOvertime } from "./overtimeAgent.js";
import { PAYROLL_PROMPT_KEYS, cleanPayroll } from "./payrollAgent.js";
import { LIST_LIMIT, count, groupBy } from "./replyFormat.js";

/**
 * Leave capability for company agents.
 * The agent works as the Company Admin (full permission) and uses the same leave / revoke
 * services as the Leave pages, so every rule (balance, holidays, overlap, status, notifications)
 * stays exactly as it is. Nothing changes without the user approving an action card.
 */

export const hasLeaveCapability = (agent) => agent.capabilities.includes("Leave") || agent.capabilities.includes("HRMS");

/** Company Admin with full permission (the agent acts for the admin). */
export const adminActor = (req) => ({ ...leaveActorFromReq(req), isOwner: true, allowedModules: ["all"] });
const reviewerName = (req) => req.actorName || "Company Admin";

/* ───────────── Helpers ───────────── */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const fmtDate = (iso) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ""));
  return m ? `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}` : String(iso || "");
};
const SESSION_LABEL = { full: "Full day", "first-half": "First half", "second-half": "Second half" };
const datesText = (r) => {
  if (Array.isArray(r.leaveDates) && r.leaveDates.length) {
    return r.leaveDates.map((d) => `${fmtDate(d.date)}${d.session && d.session !== "full" ? ` (${SESSION_LABEL[d.session]})` : ""}`).join(", ");
  }
  const range = r.startDate === r.endDate ? fmtDate(r.startDate) : `${fmtDate(r.startDate)} – ${fmtDate(r.endDate)}`;
  return r.session && r.session !== "full" ? `${range} (${SESSION_LABEL[r.session]})` : range;
};
const covers = (r, date) =>
  Array.isArray(r.leaveDates) && r.leaveDates.length
    ? r.leaveDates.some((d) => d.date === date)
    : r.startDate <= date && date <= r.endDate;
const isIso = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ""));
const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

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
const who = (e) => `${e.name} (${e.employeeCode})`;

const leaveTypeLabel = (t) => {
  const name = t?.values?.name || "Leave";
  return t?.values?.code ? `${name} (${t.values.code})` : name;
};
const isAll = (v) => {
  const t = String(v ?? "").trim().toLowerCase();
  return !t || t === "all";
};
/** Leave types the employee can take — same filters as the Apply Leave page (establishment, country, gender, entitlement). */
const leaveTypesFor = async (companyId, emp) => {
  const all = await caHrMasterRepository.list(companyId, "leave-types").catch(() => []);
  // Employee Master → Leave Management: only the employee's Common / Level leaves.
  const isEntitled = await caLeaveEntitlementsRepository.allowedChecker(companyId);
  const est = await caEstablishmentsRepository.findById(emp.establishmentId).catch(() => null);
  const countryId = est?.countryId;
  return all.filter((t) => {
    const v = t.values || {};
    const estOk = isAll(v.establishmentId) || String(v.establishmentId) === String(emp.establishmentId);
    const countryOk = !countryId || isAll(countryId) || isAll(v.countryId) || String(v.countryId) === String(countryId);
    const gId = String(v.eligibleGenderId || "").trim().toLowerCase();
    const gName = String(v.eligibleGenderName || "").trim().toLowerCase();
    const genderOk =
      !gId ||
      gId === "all" ||
      gName === "all" ||
      (emp.genderId && String(emp.genderId) === String(v.eligibleGenderId)) ||
      Boolean(emp.genderName && gName && String(emp.genderName).trim().toLowerCase() === gName);
    return estOk && countryOk && genderOk && isEntitled(emp, t.id);
  });
};
const matchLeaveType = (types, text) => {
  const q = norm(text);
  if (!q) return {};
  const exact = types.filter((t) => norm(t.values?.name) === q || norm(t.values?.code) === q || norm(leaveTypeLabel(t)) === q);
  if (exact.length === 1) return { match: exact[0] };
  const partial = types.filter((t) => norm(t.values?.name).includes(q) || q.includes(norm(t.values?.name)));
  if (partial.length === 1) return { match: partial[0] };
  if (partial.length > 1) return { many: partial };
  return {};
};

/** One line per request: "Annual Leave (AL) · 1 Dec 2026 – 2 Dec 2026 · 2 days · Approved". */
const leaveLines = (rows, withEmployee) =>
  rows
    .map(
      (r) =>
        `• ${withEmployee ? `${r.employeeName} (${r.employeeCode}) · ` : ""}${r.leaveTypeName} · ${datesText(r)} · ${r.days} day${Number(r.days) === 1 ? "" : "s"} · ${r.status}${
          r.status === "Rejected" && r.rejectReason ? ` (${r.rejectReason})` : ""
        }`
    )
    .join("\n");

/** Requests as a short reply: lines when few, one line per employee when many. */
const shortList = (title, rows, withEmployee) => {
  if (rows.length <= LIST_LIMIT) return `${title} (${rows.length}):\n${leaveLines(rows, withEmployee)}`;
  if (!withEmployee) {
    return `${title} (${rows.length}):\n${leaveLines(rows.slice(0, LIST_LIMIT), false)}\n…and ${rows.length - LIST_LIMIT} older`;
  }
  const people = groupBy(rows, (r) => `${r.employeeName} (${r.employeeCode})`);
  return [
    `${title} (${rows.length}, ${count(people.length, "employee")}):`,
    ...people.slice(0, 25).map(([w, list]) => `• ${w}: ${count(list.length, "request")} · ${list.reduce((n, r) => n + (Number(r.days) || 0), 0)} days`),
    ...(people.length > 25 ? [`…and ${people.length - 25} more employees`] : []),
  ].join("\n");
};

/* ───────────── AI reads the request ───────────── */

const ACTIONS = ["apply", "balance", "on_leave", "report", "status", "pending", "cancel", "revoke_apply", "revoke_status", "revoke_cancel", "approve", "reject"];

/** Topics a message can be about, and the capability each one needs. */
const TOPIC_CAPABILITY = {
  leave: "Leave",
  attendance: "Attendance",
  overtime: "Overtime",
  payroll: "Payroll",
  recruitment: "Recruitment",
  onboarding: "Onboarding",
  offboarding: "Offboarding",
};
const COVERED_BY_HRMS = ["Leave", "Attendance", "Overtime"];

/** Is this topic inside the agent's capabilities? (general / employee info is open to every agent) */
export const topicAllowed = (agent, topic) => {
  const needed = TOPIC_CAPABILITY[topic];
  if (!needed) return true;
  return agent.capabilities.includes(needed) || (COVERED_BY_HRMS.includes(needed) && agent.capabilities.includes("HRMS"));
};
export const topicLabel = (topic) => TOPIC_CAPABILITY[topic] || "this";

const PARSE_PROMPT = (today) =>
  [
    "You read a company admin's chat message to an HR agent and turn it into JSON. Reply with ONE JSON object only.",
    `Today is ${today}. The user may write in any language or style (English, Malay, Chinese, Tamil, Tanglish, short commands, typos). Understand the meaning.`,
    "If the LAST user message is only a greeting, thanks or small talk (in any language), it is topic \"general\" with every action \"none\" — even if an earlier question was never answered.",
    "Decide from the LAST user message; earlier user and assistant messages are context (e.g. the last message only answers the assistant's question with a leave type, date, reason, employee code or which request) — then combine them into the full request.",
    '"topic": what the LAST message is about: "leave" (leave, time off, leave requests, revoke of leave, leave balance or policy), "attendance" (check-in/out, punches, regularization, absent/present), "overtime" (OT), "payroll" (salary, payslip, deductions, pay run), "recruitment" (jobs, candidates, interviews, hiring), "onboarding" (new joiners), "offboarding" (exits, resignation, final settlement), "employee" (employee or establishment data: list / names / count of establishments, branches or entities, headcount, employee lists, one employee\'s details), or "general" (greetings, thanks, what can you do, anything else). A request for company data is never "general".',
    'Keys: "action": "apply" (apply / request leave for an employee), "balance" (leave balance, available / remaining leave days, year-end balance, which leave types an employee can take), "on_leave" (who is / was / will be on leave today, this week, on a date or between dates — a team leave calendar), "report" (any question about leave or revoke history or statistics: requests in a period such as last month or October, counts, total days, who took the most / least leave, who took more than N days, by leave type / month / department / establishment / status, approved / rejected / cancelled requests), "status" (the current leave requests of ONE employee, no period or statistics) (show an employee\'s leave requests or their status), "pending" (list pending leave / revoke requests waiting for approval), "cancel" (cancel a leave request), "revoke_apply" (revoke / take back an approved leave), "revoke_status" (show revoke requests), "revoke_cancel" (cancel / withdraw a revoke request), "approve", "reject", or "none" (anything else, greetings, general questions).',
    '"target": for approve / reject / pending: "leave" or "revoke" (default "leave").',
    '"employee": employee code or name exactly as written, or null.',
    '"leave_type": leave type name as written (e.g. "annual", "sick", "casual"), or null.',
    '"dates": when the user names separate days (e.g. "2 Dec and 5 Dec", "Monday, Wednesday"), a list of {"date": "YYYY-MM-DD", "session": "full" | "first-half" | "second-half"} (e.g. "2 Dec full day and 5 Dec first half"); otherwise []. Never turn separate days into a range.',
    '"start_date" and "end_date": "YYYY-MM-DD" only for one day or a continuous range the user gave (e.g. "2 to 5 Dec", "from Monday to Friday", "tomorrow"); resolve words using today. Otherwise null.',
    'If the user gives NO date at all, leave dates, start_date and end_date empty — never assume today or any other date.',
    REPORT_PROMPT_KEYS,
    ATTENDANCE_PROMPT_KEYS,
    OVERTIME_PROMPT_KEYS,
    PAYROLL_PROMPT_KEYS,
    'For topic "attendance" use the same "employee", "dates", "start_date" / "end_date", "date", "reason", "establishment" and "department" keys. For viewing / reports with no date, leave the dates empty (today is used); for edit_time / regularize never assume a date.',
    '"year": a year the user asked about (e.g. "2025 balance", "year-end balance for 2026"), or null.',
    '"day_count": the number of days the user said (e.g. "two days" → 2, "half day" → 0.5), or null.',
    '"session": "full", "first-half" or "second-half" (half day / morning = first-half, afternoon = second-half). Default "full".',
    '"date": for cancel / revoke / approve / reject / revoke_cancel: a date that identifies which request ("YYYY-MM-DD"), or null.',
    '"reason": the reason the user gave for applying / revoking / rejecting, or null.',
    '"employee_query": for topic "employee" only: "establishments" (list or count of establishments), "headcount" (how many employees, overall or in an establishment), "employee_list" (list employees, of an establishment or department), "employee_details" (details of one employee); otherwise null. Set it whenever the message asks for that data in any wording or with typos (e.g. "lisrt establishment name", "i need all establishment", "how many staff").',
    '"establishment": establishment name as written, or null. "department": department name as written, or null.',
    '"employee_change": true when the LAST message asks to CHANGE employee master data: add / create a new employee, edit / update an employee field, deactivate / reactivate, change reporting manager, change password, upload a document, or add bank / education / family / referral details. Requests phrased as questions or wishes count too ("can I add employee?", "I want to add a new employee", "how do I change EMP001 mobile?" → true). Only questions that just ask to SEE data (details, lists, counts) are false.',
    'An employee_change request has topic "employee".',
    "Never invent values the user did not give.",
  ].join("\n");

const parseJson = (text) => {
  const s = String(text || "");
  const a = s.indexOf("{");
  const b = s.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  try {
    return JSON.parse(s.slice(a, b + 1));
  } catch {
    return null;
  }
};

/** today: "YYYY-MM-DD" in the company's own time zone (so "today" / "tomorrow" are right in SG / MY / IN). */
export const parseMessage = async (history, todayLocal = null) => {
  const today = /^\d{4}-\d{2}-\d{2}$/.test(String(todayLocal || "")) ? todayLocal : new Date().toISOString().slice(0, 10);
  // Last 10 turns (user + agent) so follow-ups like "for 2 Dec" or a reply to "which one?" keep their context.
  const questions = history.slice(-10).map((m) => ({ role: m.role, content: String(m.content).slice(0, 600) }));
  const opts = { temperature: 0, maxTokens: 1200, reasoningEffort: "low" };
  let raw = parseJson(await askAi(PARSE_PROMPT(today), questions, opts).catch(() => ""));
  if (!raw) raw = parseJson(await askAi(PARSE_PROMPT(today), questions.slice(-1), opts).catch(() => ""));
  if (!raw) return null;
  let topic = typeof raw.topic === "string" && (TOPIC_CAPABILITY[raw.topic] || raw.topic === "employee") ? raw.topic : "general";
  // An establishment / employee data question the model left as "general" is still an employee question.
  if (topic === "general" && ["establishments", "headcount", "employee_list", "employee_details"].includes(raw.employee_query)) topic = "employee";
  const str = (v) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 200) : null);
  const SESSIONS = ["full", "first-half", "second-half"];
  const seen = new Set();
  const dates = (Array.isArray(raw.dates) ? raw.dates : [])
    .map((d) => (typeof d === "string" ? { date: d, session: "full" } : { date: d?.date, session: SESSIONS.includes(d?.session) ? d.session : "full" }))
    .filter((d) => isIso(d.date) && !seen.has(d.date) && seen.add(d.date))
    .sort((a, b) => a.date.localeCompare(b.date));
  const start = isIso(raw.start_date) ? raw.start_date : null;
  const end = isIso(raw.end_date) ? raw.end_date : start;
  return {
    topic,
    action: topic === "leave" && ACTIONS.includes(raw.action) ? raw.action : "none",
    target: raw.target === "revoke" ? "revoke" : "leave",
    employee: str(raw.employee),
    leaveType: str(raw.leave_type),
    startDate: start,
    endDate: end && start && end < start ? start : end,
    session: ["first-half", "second-half"].includes(raw.session) ? raw.session : "full",
    dates,
    dayCount: Number.isFinite(Number(raw.day_count)) && Number(raw.day_count) > 0 ? Number(raw.day_count) : null,
    date: isIso(raw.date) ? raw.date : start || dates[0]?.date || null,
    report: raw.action === "report" ? cleanReport(raw.report) : null,
    year: Number(raw.year) >= 2000 && Number(raw.year) <= 2100 ? Number(raw.year) : null,
    reason: str(raw.reason),
    employeeQuery: ["establishments", "headcount", "employee_list", "employee_details"].includes(raw.employee_query) ? raw.employee_query : null,
    establishment: str(raw.establishment),
    department: str(raw.department),
    today,
    employeeChange: topic === "employee" && raw.employee_change === true,
    ...cleanAttendance(raw, topic),
    ...cleanOvertime(raw, topic),
    ...cleanPayroll(raw, topic),
  };
};

/* ───────────── Leave balance of one employee ───────────── */

/** Per leave type: entitled, taken (approved), pending, available — same maths as the Leave service. */
const balancesFor = async (companyId, emp, types, year) => {
  const employee = await caEmployeesRepository.findById(emp.id, companyId);
  if (!employee) return [];
  const rows = [];
  for (const t of types) {
    const entitled = await caLeaveYearBalancesService.entitledFor(companyId, employee, t, year);
    const taken = await caLeaveRequestsRepository.usedDays(companyId, employee.id, t.id, year, ["Approved"]);
    const pending = await caLeaveRequestsRepository.usedDays(companyId, employee.id, t.id, year, ["Pending"]);
    rows.push({ type: t, entitled, taken, pending, available: Math.max(entitled - taken - pending, 0) });
  }
  return rows;
};

/* ───────────── Balance check before applying (read-only, same maths as the Leave service) ───────────── */

const plural = (n, word) => `${n} ${word}${Number(n) === 1 ? "" : "s"}`;
const dayCount = (n) => plural(Number(n), "day");

/**
 * What the leave would cost: balance, working days, paid / LOP. Mirrors caLeaveRequestsService.create
 * for a date-range request, without saving anything. Returns { error } when the dates can't be applied.
 */
const previewApply = async (companyId, emp, leaveType, payload) => {
  const employee = await caEmployeesRepository.findById(emp.id, companyId);
  const establishment = await caEstablishmentsRepository.findById(payload.establishmentId);
  if (!employee || !establishment) return { error: "Employee or establishment not found." };
  const calendar = await leaveCalendarFor(companyId, employee, establishment);
  const { startDate, endDate, session } = payload;
  const year = Number(String(startDate).slice(0, 4)) || new Date().getFullYear();
  const sandwichEnabled = String(leaveType?.values?.sandwich || "no").toLowerCase() === "yes";

  // Separate days (day lines): same checks as the Leave service's day-line branch.
  const dayLines = Array.isArray(payload.leaveDates) ? payload.leaveDates : [];
  if (dayLines.length) {
    for (const item of dayLines) {
      const holiday = calendar.holidayMap?.get(item.date);
      if (holiday) return { error: `${fmtDate(item.date)} is a holiday (${holiday}); leave isn't needed that day.` };
      if (!isWorkingDay(item.date, calendar)) return { error: `${fmtDate(item.date)} is a weekly off (${calendar.weekOffDay}); leave isn't needed that day.` };
    }
    const entitled = await caLeaveYearBalancesService.entitledFor(companyId, employee, leaveType, year);
    const used = await caLeaveRequestsRepository.usedDays(companyId, employee.id, leaveType.id, year);
    const remaining = Math.max(entitled - used, 0);
    const units = totalUnits(dayLines);
    const sandwichDates = sandwichEnabled ? bridgedOffDays(dayLines, calendar) : [];
    const totalDays = units + sandwichDates.length;
    const paidDays = sandwichEnabled ? Math.min(remaining, totalDays) : units;
    return {
      year,
      entitled,
      remaining,
      workingDays: units,
      totalDays,
      sandwichDays: sandwichDates.length,
      paidDays,
      lopDays: Math.max(totalDays - paidDays, 0),
      deductions: [],
      sandwichEnabled,
      blocked: !sandwichEnabled && units > remaining,
    };
  }

  const startHoliday = calendar.holidayMap?.get(startDate);
  if (startHoliday) return { error: `${fmtDate(startDate)} is a holiday (${startHoliday}); leave isn't needed that day.` };
  const endHoliday = calendar.holidayMap?.get(endDate);
  if (endHoliday) return { error: `${fmtDate(endDate)} is a holiday (${endHoliday}); leave isn't needed that day.` };
  if (startDate === endDate && !isWorkingDay(startDate, calendar)) {
    return { error: `${fmtDate(startDate)} is a weekly off (${calendar.weekOffDay}); leave isn't needed that day.` };
  }

  const entitled = await caLeaveYearBalancesService.entitledFor(companyId, employee, leaveType, year);
  const used = await caLeaveRequestsRepository.usedDays(companyId, employee.id, leaveType.id, year);
  const remaining = Math.max(entitled - used, 0);

  const allTypes = await caHrMasterRepository.list(companyId, "leave-types").catch(() => []);
  const isEntitled = await caLeaveEntitlementsRepository.allowedChecker(companyId);
  const otherSandwichBalances = [];
  for (const lt of allTypes) {
    if (String(lt.values?.sandwich || "no").toLowerCase() === "yes" && String(lt.id) !== String(leaveType.id) && isEntitled(employee, lt.id)) {
      const ent = await caLeaveYearBalancesService.entitledFor(companyId, employee, lt, year);
      const u = await caLeaveRequestsRepository.usedDays(companyId, employee.id, lt.id, year);
      otherSandwichBalances.push({ leaveTypeId: String(lt.id), leaveTypeName: leaveTypeLabel(lt), remaining: Math.max(ent - u, 0) });
    }
  }
  const existingLeaves = await caLeaveRequestsRepository.list(companyId, { scope: "mine", actor: { employeeId: employee.id } }).catch(() => []);
  const calc = calculateSandwichLeave({
    startDate,
    endDate,
    session,
    leaveType,
    calendar,
    existingLeaves,
    primaryBalance: remaining,
    otherSandwichBalances,
  });
  if (calc.workingDays <= 0 && !calc.isSandwich) return { error: "The selected dates are week offs or holidays. Choose working days." };

  return {
    year,
    entitled,
    remaining,
    workingDays: calc.workingDays,
    totalDays: calc.totalDays,
    sandwichDays: calc.sandwichDays,
    paidDays: calc.paidDays,
    lopDays: calc.lopDays,
    deductions: calc.deductions || [],
    sandwichEnabled,
    // Without sandwich the Leave service refuses requests above the balance (no LOP).
    blocked: !sandwichEnabled && calc.workingDays > remaining,
  };
};

/* ───────────── Answer a chat message ───────────── */

// No silent fallback: if the requests can't be loaded the user gets an error, never a wrong "nothing found".
const listLeaves = async (req) => caLeaveRequestsService.list(req.companyId, adminActor(req), undefined, req.companyAccess);
const listRevokes = async (req) => caLeaveRevokesService.list(req.companyId, adminActor(req), undefined);

/**
 * Establishment filter from what the user typed: matches the establishment name OR its country
 * ("Malaysia" → every establishment in Malaysia). Returns null when no establishment was named.
 */
const establishmentFilter = async (req, text) => {
  if (!norm(text)) return null;
  const m = matchEstablishments(await caEstablishmentsRepository.listByCreator(req.companyId), text);
  return { ids: new Set(m.hits.map((e) => String(e.id))), names: m.hits.map((e) => norm(e.name)), label: m.label, found: m.found };
};
const inEstablishment = (rows, f) =>
  !f ? rows : rows.filter((r) => f.ids.has(String(r.establishmentId)) || f.names.includes(norm(r.establishmentName)));

/**
 * The request the user means: narrowed by date and leave type. Returns { pick } or { ask } when more than one fits
 * (the agent then asks "which one?" instead of guessing), or {} when none fits.
 */
const chooseRequest = (rows, q) => {
  let list = q.date ? rows.filter((r) => covers(r, q.date)) : rows;
  if (q.leaveType && list.length > 1) {
    const t = norm(q.leaveType);
    const byType = list.filter((r) => norm(r.leaveTypeName).includes(t));
    if (byType.length) list = byType;
  }
  if (list.length === 1) return { pick: list[0] };
  if (list.length > 1) {
    const sorted = [...list].sort((a, b) => String(a.startDate).localeCompare(String(b.startDate))).slice(0, 8);
    return { ask: `Which one do you mean?\n${sorted.map((r) => `• ${r.leaveTypeName} · ${datesText(r)} · ${r.status}`).join("\n")}\nReply with the date or leave type.` };
  }
  return {};
};

/**
 * Handles leave messages. Returns null when the message isn't a leave request
 * (the agent then answers it as a normal chat).
 */
export const answerLeaveMessage = async (req, agent, q) => {
  if (!q || q.topic !== "leave" || q.action === "none") return null;

  // Company-wide pending list (no employee needed).
  if (q.action === "pending" && !q.employee) {
    if (q.target === "revoke") {
      const est = await establishmentFilter(req, q.establishment);
      if (est && !est.found) return { reply: `I couldn't find an establishment or country called "${est.label}".` };
      const rows = inEstablishment((await listRevokes(req)).filter((r) => r.status === "Pending"), est);
      const where = est ? ` in ${est.label}` : "";
      if (!rows.length) return { reply: `There are no pending revoke requests${where}.` };
      return { reply: shortList(`Pending revoke requests${where}`, rows, true) };
    }
    const est = await establishmentFilter(req, q.establishment);
    if (est && !est.found) return { reply: `I couldn't find an establishment or country called "${est.label}".` };
    const rows = inEstablishment((await listLeaves(req)).filter((r) => r.status === "Pending"), est);
    const where = est ? ` in ${est.label}` : "";
    if (!rows.length) return { reply: `There are no pending leave requests${where}.` };
    return { reply: shortList(`Pending leave requests${where}`, rows, true) };
  }

  // History / statistics questions (any period, counts, totals, rankings, filters).
  if (q.action === "report") {
    if (!q.report) return { reply: "Could you rephrase that? For example: “Who took the most leave last month?”" };
    const est = await establishmentFilter(req, q.report.establishment);
    if (est && !est.found) return { reply: `I couldn't find an establishment or country called "${est.label}".` };
    const rows = inEstablishment(q.report.target === "revoke" ? await listRevokes(req) : await listLeaves(req), est);
    const employees = await caEmployeesRepository.list(req.companyId);
    // Working days per employee (their week off + their country's holidays), for leave partly inside the period.
    const [holidays, estList] = await Promise.all([
      caHolidaysRepository.list(req.companyId).catch(() => []),
      caEstablishmentsRepository.listByCreator(req.companyId).catch(() => []),
    ]);
    const empById = new Map(employees.map((e) => [String(e.id), e]));
    const estCountry = new Map(estList.map((e) => [String(e.id), String(e.countryId || "")]));
    const calendars = new Map();
    const calendarOf = (r) => {
      const e = empById.get(String(r.employeeId));
      const country = estCountry.get(String(r.establishmentId || e?.establishmentId)) || e?.details?.countryId || "";
      const key = `${country}|${e?.details?.weekOffDay || "Sunday"}`;
      if (!calendars.has(key)) {
        const map = expandHolidayMap(holidays, country);
        calendars.set(key, { weekOffDay: e?.details?.weekOffDay || "Sunday", holidayDates: [...map.keys()] });
      }
      return calendars.get(key);
    };
    const workDays = (r, from, to) => {
      const cal = calendarOf(r);
      let n = 0;
      for (let t = Date.parse(`${from}T00:00:00Z`), end = Date.parse(`${to}T00:00:00Z`); t <= end; t += 86400000) {
        if (isWorkingDay(new Date(t).toISOString().slice(0, 10), cal)) n += 1;
      }
      return n;
    };
    return { reply: answerReport({ ...q.report, establishment: null, establishmentLabel: est?.label || null, workDays }, rows, employees) };
  }

  // Who is on leave (team leave calendar).
  if (q.action === "on_leave") {
    const today = q.today || new Date().toISOString().slice(0, 10);
    const from = q.startDate || q.date || today;
    const to = q.endDate && q.endDate >= from ? q.endDate : from;
    let rows = (await listLeaves(req)).filter((r) => r.status === "Approved" || r.status === "Pending");
    rows = rows.filter((r) =>
      Array.isArray(r.leaveDates) && r.leaveDates.length
        ? r.leaveDates.some((d) => d.date >= from && d.date <= to)
        : r.startDate <= to && r.endDate >= from
    );
    if (q.employee) {
      const t = norm(q.employee);
      rows = rows.filter((r) => norm(r.employeeCode) === t || norm(r.employeeName).includes(t));
    }
    const est = await establishmentFilter(req, q.establishment);
    if (est && !est.found) return { reply: `I couldn't find an establishment or country called "${est.label}".` };
    rows = inEstablishment(rows, est);
    const when = from === to ? (from === today ? "today" : `on ${fmtDate(from)}`) : `between ${fmtDate(from)} and ${fmtDate(to)}`;
    if (!rows.length) return { reply: `No one${est ? ` in ${est.label}` : ""} is on leave ${when}.` };
    rows.sort((a, b) => String(a.startDate).localeCompare(String(b.startDate)) || a.employeeName.localeCompare(b.employeeName));
    const approved = rows.filter((r) => r.status === "Approved");
    const pending = rows.filter((r) => r.status === "Pending");
    const line = (r) => `• ${r.employeeName} (${r.employeeCode}) · ${r.leaveTypeName} · ${datesText(r)}`;
    return {
      reply: [
        `On leave${est ? ` in ${est.label}` : ""} ${when} (${approved.length}):`,
        ...(approved.length ? approved.slice(0, 30).map(line) : ["• None approved"]),
        ...(pending.length ? [`Pending approval (${pending.length}):`, ...pending.slice(0, 15).map(line)] : []),
      ].join("\n"),
    };
  }

  // Many requests at once: "approve all pending leave in Malaysia", "reject EMP001 and EMP002 leave".
  if (["approve", "reject", "cancel"].includes(q.action) && (q.all || (q.employees || []).length > 1)) {
    return bulkLeaveCard(req, q);
  }

  // Everything else is for one employee.
  if (!q.employee) return { reply: "Which employee? Please give the employee code (e.g. EMP0012)." };
  const employees = await caEmployeesRepository.list(req.companyId);
  const found = findEmployee(employees, q.employee);
  if (found.many) return { reply: `Which employee do you mean: ${found.many.map(who).join(", ")}? Please reply with the employee code.` };
  if (!found.match) return { reply: `I couldn't find an employee with code or name "${q.employee}".` };
  const emp = found.match;
  const empLeaves = (await listLeaves(req)).filter((r) => String(r.employeeId) === String(emp.id));

  switch (q.action) {
    case "status":
    case "pending": {
      const rows = q.action === "pending" ? empLeaves.filter((r) => r.status === "Pending") : empLeaves;
      if (!rows.length) return { reply: `${who(emp)} has no ${q.action === "pending" ? "pending " : ""}leave requests.` };
      const sorted = [...rows].sort((a, b) => String(b.startDate).localeCompare(String(a.startDate)));
      return { reply: shortList(`${q.action === "pending" ? "Pending leave" : "Leave"} requests of ${who(emp)}`, sorted, false) };
    }

    case "revoke_status": {
      const rows = (await listRevokes(req)).filter((r) => String(r.employeeId) === String(emp.id));
      if (!rows.length) return { reply: `${who(emp)} has no revoke requests.` };
      return { reply: shortList(`Revoke requests of ${who(emp)}`, rows, false) };
    }

    case "balance": {
      const types = await leaveTypesFor(req.companyId, emp);
      if (!types.length) return { reply: `No leave types are set up for ${emp.establishmentName}.` };
      const year = q.year || Number(String(q.startDate || "").slice(0, 4)) || new Date().getFullYear();
      const lt = q.leaveType ? matchLeaveType(types, q.leaveType) : {};
      const rows = await balancesFor(req.companyId, emp, lt.match ? [lt.match] : types, year);
      if (lt.match) return { reply: `${who(emp)} has ${dayCount(rows[0].available)} of ${leaveTypeLabel(lt.match)} available in ${year}.` };
      return {
        reply: `Available leave for ${who(emp)} (${year}):\n${rows.map((r) => `• ${leaveTypeLabel(r.type)}: ${dayCount(r.available)}`).join("\n")}`,
      };
    }

    case "apply": {
      const types = await leaveTypesFor(req.companyId, emp);
      if (!types.length) return { reply: `No leave types are set up for ${emp.establishmentName}.` };
      const lt = q.leaveType ? matchLeaveType(types, q.leaveType) : {};
      const missing = [];
      if (!lt.match) {
        // Show the choices with what's left, so the admin can pick one that has balance.
        const year = Number(String(q.startDate || "").slice(0, 4)) || new Date().getFullYear();
        const bal = await balancesFor(req.companyId, emp, lt.many || types, year);
        missing.push(`leave type (${bal.map((b) => `${leaveTypeLabel(b.type)}: ${dayCount(b.available)} left`).join(", ")})`);
      }
      if (!q.startDate && !q.dates.length) missing.push("date(s)");
      if (missing.length) return { reply: `To apply leave for ${who(emp)}, please tell me the ${missing.join(" and ")}.` };
      // Separate days → day lines; one day or a continuous range → start / end.
      const separate = q.dates.length > 1 || (q.dates.length === 1 && !q.startDate);
      const payload = separate
        ? {
            establishmentId: String(emp.establishmentId),
            employeeId: String(emp.id),
            leaveTypeId: String(lt.match.id),
            startDate: q.dates[0].date,
            endDate: q.dates[q.dates.length - 1].date,
            session: "full",
            leaveDates: q.dates.map((d) => ({ date: d.date, session: q.dates.length === 1 && d.session === "full" ? q.session : d.session })),
            reason: q.reason || "",
          }
        : {
            establishmentId: String(emp.establishmentId),
            employeeId: String(emp.id),
            leaveTypeId: String(lt.match.id),
            startDate: q.startDate,
            endDate: q.endDate || q.startDate,
            session: q.startDate === (q.endDate || q.startDate) ? q.session : "full",
            reason: q.reason || "",
          };
      // Same day already taken by a pending / approved leave: say so now, not after Approve.
      const taken = clashesWith(
        empLeaves.filter((r) => r.status === "Pending" || r.status === "Approved"),
        payload,
      );
      if (taken.length) {
        const lines = taken.map((c) => `• ${c.row.leaveTypeName} · ${datesText(c.row)} · ${c.row.status}`);
        const dates = [...new Set(taken.flatMap((c) => c.dates))].map(fmtDate).join(", ");
        const hasPending = taken.some((c) => c.row.status === "Pending");
        return {
          reply: [
            `${who(emp)} already has leave on ${dates}, so it can't be applied again for ${taken.length === 1 && taken[0].dates.length === 1 ? "that date" : "those dates"}:`,
            ...lines,
            hasPending ? "Choose other dates, or cancel the pending request first." : "Choose other dates.",
          ].join("\n"),
        };
      }
      const typeName = leaveTypeLabel(lt.match);
      const pv = await previewApply(req.companyId, emp, lt.match, payload);
      if (pv.error) return { reply: `Can't apply leave for ${who(emp)}: ${pv.error}` };
      const dateText = datesText({ ...payload, leaveDates: payload.leaveDates || [] });
      // The user said a number of days that doesn't match the dates: ask instead of guessing.
      if (q.dayCount && Math.abs(q.dayCount - pv.workingDays) > 0.001) {
        return {
          reply: `You said ${dayCount(q.dayCount)}, but ${dateText} is ${dayCount(pv.workingDays)} of leave. Which dates exactly? (For separate days, say e.g. "2 Dec and 5 Dec".)`,
        };
      }

      const balanceRows = [
        { label: "Balance", value: `${dayCount(pv.remaining)} available (${typeName}, ${pv.year})` },
        {
          label: "This request",
          value: `${dayCount(pv.totalDays)}${pv.sandwichDays ? ` (${dayCount(pv.workingDays)} working + ${dayCount(pv.sandwichDays)} sandwich)` : ""}`,
        },
      ];
      let note = "";
      if (pv.blocked) {
        note = `Only ${dayCount(pv.remaining)} of ${typeName} left, so this ${pv.workingDays}-day request can't be applied. Reduce the days or choose another leave type.`;
      } else if (pv.lopDays > 0) {
        const others = pv.deductions.filter((d) => String(d.leaveTypeId) !== String(lt.match.id) && d.days > 0);
        balanceRows.push({
          label: "Paid / LOP",
          value: `${dayCount(pv.paidDays)} paid · ${dayCount(pv.lopDays)} LOP`,
        });
        note = `${dayCount(pv.lopDays)} will be Loss of Pay (LOP) because the balance isn't enough${others.length ? `; ${others.map((d) => `${dayCount(d.days)} from ${d.leaveTypeName}`).join(", ")} also used` : ""}.`;
      } else {
        balanceRows.push({ label: "After this", value: `${dayCount(Math.max(pv.remaining - pv.paidDays, 0))} left` });
      }

      const intro = pv.blocked
        ? `${who(emp)} doesn't have enough ${typeName}.`
        : pv.lopDays > 0
          ? `Heads up: ${who(emp)} has only ${dayCount(pv.remaining)} of ${typeName}, so ${dayCount(pv.lopDays)} will go as LOP.`
          : `${who(emp)} has ${dayCount(pv.remaining)} of ${typeName}; this uses ${dayCount(pv.paidDays)}.`;
      return {
        reply: `${intro} ${pv.blocked ? "" : `Check the details${q.reason ? "" : ", add a reason"} and approve.`}`.trim(),
        action: {
          type: "leave_apply",
          title: "Apply leave",
          employee: who(emp),
          rows: [
            { label: "Employee", value: who(emp) },
            { label: "Leave type", value: typeName },
            { label: "Dates", value: dateText },
            ...balanceRows,
          ],
          note,
          noteTone: pv.blocked ? "error" : pv.lopDays > 0 ? "warning" : "",
          blocked: pv.blocked,
          reasonLabel: "Reason",
          reasonRequired: true,
          reason: q.reason || "",
          attachment: true,
          confirmLabel: pv.lopDays > 0 ? "Apply with LOP" : "Apply leave",
          payload,
        },
      };
    }

    case "cancel": {
      const open = empLeaves.filter((r) => r.status === "Pending" || r.status === "Approved");
      const chosen = chooseRequest(open, q);
      if (chosen.ask) return { reply: chosen.ask };
      const target = chosen.pick;
      if (!target) return { reply: `${who(emp)} has no pending or approved leave${q.date ? ` on ${fmtDate(q.date)}` : ""} to cancel.` };
      if (target.status === "Approved") {
        // Approved leave goes through the revoke process, like the Leave pages.
        return revokeOrPending(req, emp, target, q, `This leave is already approved, so it has to be revoked. `);
      }
      return cancelCard(emp, target);
    }

    case "revoke_apply": {
      const approved = empLeaves.filter((r) => r.status === "Approved");
      const chosen = chooseRequest(approved, q);
      if (chosen.ask) return { reply: chosen.ask };
      const target = chosen.pick;
      if (!target) {
        // A pending leave doesn't need a revoke: offer to cancel it instead.
        const pend = chooseRequest(empLeaves.filter((r) => r.status === "Pending"), q);
        if (pend.ask) return { reply: `That leave isn't approved yet, so it can be cancelled instead of revoked. ${pend.ask}` };
        if (pend.pick) return cancelCard(emp, pend.pick, "This leave is still pending, so a revoke isn't needed; it can simply be cancelled. ");
        return { reply: `${who(emp)} has no approved leave${q.date ? ` on ${fmtDate(q.date)}` : ""} to revoke.` };
      }
      return revokeOrPending(req, emp, target, q, "");
    }

    case "revoke_cancel": {
      const pending = (await listRevokes(req)).filter((r) => String(r.employeeId) === String(emp.id) && r.status === "Pending");
      const chosen = chooseRequest(pending, q);
      if (chosen.ask) return { reply: chosen.ask };
      const target = chosen.pick;
      if (!target) return { reply: `${who(emp)} has no pending revoke request${q.date ? ` on ${fmtDate(q.date)}` : ""}.` };
      return {
        reply: `Cancel this pending revoke request of ${who(emp)}?`,
        action: {
          type: "revoke_cancel",
          title: "Cancel revoke request",
          employee: who(emp),
          rows: requestRows(emp, target),
          confirmLabel: "Cancel revoke",
          danger: true,
          payload: { id: target.id },
        },
      };
    }

    case "approve":
    case "reject": {
      const rows =
        q.target === "revoke"
          ? (await listRevokes(req)).filter((r) => String(r.employeeId) === String(emp.id) && r.status === "Pending")
          : empLeaves.filter((r) => r.status === "Pending");
      const chosen = chooseRequest(rows, q);
      if (chosen.ask) return { reply: chosen.ask };
      const target = chosen.pick;
      const what = q.target === "revoke" ? "revoke request" : "leave request";
      if (!target) return { reply: `${who(emp)} has no pending ${what}${q.date ? ` on ${fmtDate(q.date)}` : ""}.` };
      const approve = q.action === "approve";
      return {
        reply: `${approve ? "Approve" : "Reject"} this ${what} of ${who(emp)}?`,
        action: {
          type: `${q.target}_${q.action}`,
          title: `${approve ? "Approve" : "Reject"} ${what}`,
          employee: who(emp),
          rows: requestRows(emp, target),
          ...(approve ? {} : { reasonLabel: "Reject reason", reasonRequired: true, reason: q.reason || "" }),
          confirmLabel: approve ? "Approve" : "Reject",
          danger: !approve,
          payload: { id: target.id },
        },
      };
    }
    default:
      return null;
  }
};

/** Approve / reject / cancel several pending leave or revoke requests in one card. */
const bulkLeaveCard = async (req, q) => {
  const revoke = q.target === "revoke";
  const what = revoke ? "revoke request" : "leave request";
  const everyone = await caEmployeesRepository.list(req.companyId);
  const est = await establishmentFilter(req, q.establishment);
  if (est && !est.found) return { reply: `I couldn't find an establishment or country called "${est.label}".` };
  const picked = [];
  const missing = [];
  for (const text of [...new Set([...(q.employees || []), ...(q.employee ? [q.employee] : [])])]) {
    const f = findEmployee(everyone, text);
    if (f.many) return { reply: `Which employee do you mean by "${text}": ${f.many.map(who).join(", ")}? Please use employee codes.` };
    if (f.match) picked.push(f.match);
    else missing.push(text);
  }
  const ids = new Set(picked.map((e) => String(e.id)));
  let rows = (revoke ? await listRevokes(req) : await listLeaves(req)).filter((r) => r.status === "Pending");
  if (ids.size) rows = rows.filter((r) => ids.has(String(r.employeeId)));
  rows = inEstablishment(rows, est);
  if (q.department) {
    const dept = new Map(everyone.map((e) => [String(e.id), norm(e.departmentName)]));
    rows = rows.filter((r) => (dept.get(String(r.employeeId)) || "").includes(norm(q.department)));
  }
  if (q.dates?.length || q.startDate) {
    const from = q.dates?.length ? q.dates[0].date : q.startDate;
    const to = q.dates?.length ? q.dates[q.dates.length - 1].date : q.endDate || q.startDate;
    rows = rows.filter((r) => r.startDate <= to && r.endDate >= from);
  }
  if (q.leaveType) rows = rows.filter((r) => norm(r.leaveTypeName).includes(norm(q.leaveType)));
  const scope = `${ids.size ? ` for ${plural(ids.size, "employee")}` : ""}${est ? ` in ${est.label}` : ""}`;
  const notFound = missing.length ? `\nNot found (skipped): ${missing.join(", ")}.` : "";
  if (!rows.length) return { reply: `There are no pending ${what}s${scope} to ${q.action}.${notFound}` };
  const list = rows.sort((a, b) => String(a.startDate).localeCompare(String(b.startDate))).slice(0, 50);
  const verb = q.action === "approve" ? "Approve" : q.action === "reject" ? "Reject" : "Cancel";
  return {
    reply: `${verb} ${plural(list.length, `pending ${what}`)}${scope}?${rows.length > list.length ? ` (first ${list.length} of ${rows.length})` : ""}${notFound}`,
    action: {
      type: `${revoke ? "revoke" : "leave"}_bulk_${q.action}`,
      title: `${verb} ${what}s`,
      employee: plural(list.length, what),
      rows: groupBy(list, (r) => `${r.employeeName} (${r.employeeCode})`).map(([w, reqs]) => ({
        label: w,
        value:
          reqs.length === 1
            ? `${reqs[0].leaveTypeName} · ${datesText(reqs[0])} · ${reqs[0].days} day${Number(reqs[0].days) === 1 ? "" : "s"}`
            : `${count(reqs.length, "request")} · ${reqs.reduce((n, r) => n + (Number(r.days) || 0), 0)} days`,
      })),
      ...(q.action === "reject" ? { reasonLabel: "Reject reason", reasonRequired: true, reason: q.reason || "" } : {}),
      confirmLabel: `${verb} all (${list.length})`,
      danger: q.action !== "approve",
      payload: { ids: list.map((r) => String(r.id)) },
    },
  };
};

const requestRows = (emp, r) => [
  { label: "Employee", value: who(emp) },
  { label: "Leave type", value: r.leaveTypeName },
  { label: "Dates", value: datesText(r) },
  { label: "Days", value: String(r.days) },
  { label: "Status", value: r.status },
  ...(r.reason ? [{ label: "Reason", value: r.reason }] : []),
];

/** Revoke card: given dates inside the approved leave, otherwise the whole leave. */
/** Every day (and half) a request or payload takes: [{ date, session }]. */
const slotsOf = (r) => {
  if (Array.isArray(r.leaveDates) && r.leaveDates.length) return r.leaveDates.map((d) => ({ date: d.date, session: d.session || "full" }));
  if (!r.startDate) return [];
  const end = r.endDate || r.startDate;
  if (r.startDate === end) return [{ date: r.startDate, session: r.session || "full" }];
  const out = [];
  for (let t = Date.parse(`${r.startDate}T00:00:00Z`), last = Date.parse(`${end}T00:00:00Z`); t <= last && out.length < 400; t += 86400000) {
    out.push({ date: new Date(t).toISOString().slice(0, 10), session: "full" });
  }
  return out;
};
const slotsClash = (a, b) => a.date === b.date && (a.session === "full" || b.session === "full" || a.session === b.session);

/** Requests in `rows` that already take any day / half of `wanted`: [{ row, dates }]. */
const clashesWith = (rows, wanted) => {
  const want = slotsOf(wanted);
  return rows
    .map((row) => {
      const dates = [...new Set(slotsOf(row).filter((x) => want.some((w) => slotsClash(x, w))).map((x) => x.date))].sort();
      return { row, dates };
    })
    .filter((c) => c.dates.length);
};

const revokeAction = (emp, leave, q, prefix) => {
  const dayLines = Array.isArray(leave.leaveDates) ? leave.leaveDates : [];
  let payload;
  if (dayLines.length) {
    const wanted = q.dates?.length ? new Set(q.dates.map((d) => d.date)) : null;
    const picked = wanted
      ? dayLines.filter((d) => wanted.has(d.date))
      : q.startDate
        ? dayLines.filter((d) => d.date >= q.startDate && d.date <= (q.endDate || q.startDate))
        : dayLines;
    payload = { leaveRequestId: leave.id, leaveDates: picked.length ? picked : dayLines };
  } else {
    const inside = q.startDate && q.startDate >= leave.startDate && (q.endDate || q.startDate) <= leave.endDate;
    payload = {
      leaveRequestId: leave.id,
      startDate: inside ? q.startDate : leave.startDate,
      endDate: inside ? q.endDate || q.startDate : leave.endDate,
      session: inside && q.startDate === (q.endDate || q.startDate) ? q.session : leave.session || "full",
    };
  }
  return {
    reply: `${prefix}Revoke this approved leave of ${who(emp)}? A revoke request will be sent for approval.`,
    action: {
      type: "revoke_apply",
      title: "Revoke leave",
      employee: who(emp),
      rows: [
        { label: "Employee", value: who(emp) },
        { label: "Leave type", value: leave.leaveTypeName },
        { label: "Approved leave", value: datesText(leave) },
        { label: "Revoke", value: datesText({ ...payload, leaveDates: payload.leaveDates || [] }) },
      ],
      reasonLabel: "Reason",
      reasonRequired: true,
      reason: q.reason || "",
      attachment: true,
      confirmLabel: "Apply revoke",
      payload,
    },
  };
};

/** Revoke card, unless a revoke request for those dates is already waiting for approval. */
const revokeOrPending = async (req, emp, leave, q, prefix) => {
  const card = revokeAction(emp, leave, q, prefix);
  const pending = (await listRevokes(req)).filter((r) => String(r.employeeId) === String(emp.id) && r.status === "Pending");
  const clash = clashesWith(pending, card.action.payload);
  if (!clash.length) return card;
  const dates = [...new Set(clash.flatMap((c) => c.dates))].map(fmtDate).join(", ");
  return {
    reply: `${prefix}A revoke request for ${who(emp)} is already pending for ${dates}, so another one can't be sent. Wait for it to be approved or rejected, or cancel that revoke request first.`,
  };
};

/** Cancel card for a pending leave. */
const cancelCard = (emp, target, prefix = "") => ({
  reply: `${prefix}Cancel this pending leave of ${who(emp)}?`,
  action: {
    type: "leave_cancel",
    title: "Cancel leave",
    employee: who(emp),
    rows: requestRows(emp, target),
    confirmLabel: "Cancel leave",
    danger: true,
    payload: { id: target.id },
  },
});

/* ───────────── Run an approved action (same services as the Leave pages) ───────────── */

const fail = (message) => {
  throw new AppError(message, 422, "VALIDATION_ERROR");
};

export const runLeaveAction = async (req, type, payload, reason, agentName = "", attachment = null) => {
  const actor = adminActor(req);
  const a = attachment && typeof attachment === "object" ? attachment : {};
  const p = {
    ...(payload && typeof payload === "object" ? payload : {}),
    // Optional document (uploaded through the Leave attachment endpoint).
    attachmentKey: a.key || "",
    attachmentUrl: a.url || "",
    attachmentName: a.name || "",
    attachmentMime: a.mime || "",
  };
  // Audit: who acted, through which agent (shown as "Reviewed by" and in the reason).
  const via = `AI Agent${agentName ? `: ${agentName}` : ""}`;
  const reviewer = `${reviewerName(req)} (${via})`;
  const raw = String(reason || "").trim().slice(0, 450);
  const text = raw ? `${raw} [via ${via}]` : "";

  // Bulk: run the single action for each request, a few at a time; report what worked and what didn't.
  const bulk = /^(leave|revoke)_bulk_(approve|reject|cancel)$/.exec(String(type));
  if (bulk) {
    const single = `${bulk[1]}_${bulk[2]}`;
    if (bulk[2] === "reject" && !raw) throw new AppError("Enter a reject reason", 422, "REASON_REQUIRED");
    const ids = (Array.isArray(p.ids) ? p.ids : []).map(String).slice(0, 50);
    if (!ids.length) throw new AppError("No request selected", 422, "VALIDATION_ERROR");
    const done = [];
    const failed = [];
    for (let i = 0; i < ids.length; i += 4) {
      await Promise.all(
        ids.slice(i, i + 4).map((id) =>
          runLeaveAction(req, single, { id }, reason, agentName)
            .then(() => done.push(id))
            .catch((error) => failed.push(`#${id}: ${error?.message || "failed"}`))
        )
      );
    }
    const verb = bulk[2] === "approve" ? "approved" : bulk[2] === "reject" ? "rejected" : "cancelled";
    if (!done.length) throw new AppError(`Nothing was ${verb}: ${failed.slice(0, 5).join("; ")}`, 422, "LEAVE_BULK_FAILED");
    const head = `✅ ${plural(done.length, bulk[1] === "revoke" ? "revoke request" : "leave request")} ${verb}.${verb === "cancelled" ? "" : " Employees have been notified."}`;
    return failed.length ? `${head}\nNot done (${failed.length}):\n${failed.slice(0, 15).map((f) => `• ${f}`).join("\n")}` : head;
  }

  switch (type) {
    case "leave_apply": {
      const { isValid, errors, value } = validateLeaveRequestBody({ ...p, reason: text });
      if (!isValid) fail(Object.values(errors)[0] || "Validation failed");
      const r = await caLeaveRequestsService.create(req.companyId, value, actor);
      return `✅ Leave applied for ${r.employeeName} (${r.employeeCode}): ${r.leaveTypeName}, ${datesText(r)} (${r.days} day${r.days === 1 ? "" : "s"}). Status: ${r.status}. The reporting manager and admin have been notified.`;
    }
    case "leave_cancel": {
      const r = await caLeaveRequestsService.cancel(String(p.id), req.companyId, { ...actor, name: reviewer });
      return `✅ Leave cancelled for ${r.employeeName} (${r.employeeCode}): ${datesText(r)}.`;
    }
    case "leave_approve": {
      const r = await caLeaveRequestsService.approve(String(p.id), req.companyId, reviewer, actor);
      return `✅ Leave approved for ${r.employeeName} (${r.employeeCode}): ${datesText(r)}. The employee has been notified.`;
    }
    case "leave_reject": {
      if (!raw) fail("Enter reject reason");
      const r = await caLeaveRequestsService.reject(String(p.id), req.companyId, text, reviewer, actor);
      return `✅ Leave rejected for ${r.employeeName} (${r.employeeCode}): ${datesText(r)}. The employee has been notified.`;
    }
    case "revoke_apply": {
      const { isValid, errors, value } = validateRevokeBody({ ...p, reason: text });
      if (!isValid) fail(Object.values(errors)[0] || "Validation failed");
      const r = await caLeaveRevokesService.create(req.companyId, value, actor);
      return `✅ Revoke request sent for ${r.employeeName} (${r.employeeCode}): ${datesText(r)}. Status: ${r.status}.`;
    }
    case "revoke_cancel": {
      await caLeaveRevokesService.cancel(String(p.id), req.companyId, actor);
      return "✅ Revoke request cancelled.";
    }
    case "revoke_approve": {
      const r = await caLeaveRevokesService.approve(String(p.id), req.companyId, reviewer, actor);
      return `✅ Revoke approved for ${r.employeeName} (${r.employeeCode}): ${datesText(r)}. The leave balance has been restored.`;
    }
    case "revoke_reject": {
      if (!raw) fail("Enter reject reason");
      const r = await caLeaveRevokesService.reject(String(p.id), req.companyId, text, reviewer, actor);
      return `✅ Revoke rejected for ${r.employeeName} (${r.employeeCode}): ${datesText(r)}.`;
    }
    default:
      fail("Unknown action");
  }
  return "";
};
