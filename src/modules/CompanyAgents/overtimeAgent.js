import { AppError } from "../../core/errors/AppError.js";
import { caEmployeesRepository } from "../CAEmployees/caEmployees.repository.js";
import { caEstablishmentsRepository } from "../CAEstablishments/caEstablishments.repository.js";
import { caHrMasterRepository } from "../CAHrMaster/caHrMaster.repository.js";
import { caOtRequestsService } from "../CAOvertime/caOtRequests.service.js";
import {
  MONTHS,
  datesBetween,
  dayOf,
  eachLimited,
  establishmentFilter,
  findEmployee,
  fmtDate,
  loadContext,
  norm,
  periodOf,
  periodText,
  plural,
  who,
} from "./attendanceAgent.js";
import { LIST_LIMIT, count, datesSummary, failedLines, groupBy, shared, whoOf } from "./replyFormat.js";

/**
 * Overtime capability for company agents.
 * The agent works as the Company Admin and uses the same OT service as the Overtime pages
 * (apply, approve, reject, cancel), so min / max hours, duplicate checks and notifications stay as they are.
 * Nothing changes without the user approving an action card.
 */

export const hasOvertimeCapability = (agent) => agent.capabilities.includes("Overtime") || agent.capabilities.includes("HRMS");

const otActor = (req, agentName) => ({
  companyId: req.companyId,
  employeeId: req.employeeId || null,
  isOwner: true,
  name: `${req.actorName || "Admin"}${agentName ? ` (AI Agent: ${agentName})` : ""}`,
  allowedModules: ["all"],
});

/* ───────────── Parse keys ───────────── */

export const OVERTIME_PROMPT_KEYS = [
  '"ot_action": for topic "overtime" only: "list" (show OT requests — any period, status, employee, establishment), "report" (OT statistics: total / approved hours, counts, who did the most OT, more than N hours, by employee / establishment / department / month / type / status), "apply" (apply / request / add OT hours for employees), "approve", "reject", "cancel", or "none".',
  '"ot_hours": OT hours the user gave as a number (e.g. "2 hours" → 2, "1.5h" → 1.5, "90 mins" → 1.5), or null.',
  '"ot_type": OT type name as written (e.g. "weekday", "holiday OT", "weekend"), or null.',
  '"ot_report": for "list" / "report": {"status": list of "Pending" | "Approved" | "Rejected" | "Cancelled" ([] = not said), "source": "auto" | "manual" | null, "metric": "count" | "worked_hours" | "approved_hours", "group_by": "none" | "employee" | "establishment" | "department" | "month" | "type" | "status" | "date", "condition": {"op": ">" | ">=" | "<" | "<=" | "=", "value": number} or null, "sort": "desc" | "asc" | null, "limit": number or null}.',
  'For topic "overtime" use the same "employee", "employees", "all", "dates", "start_date" / "end_date", "date", "reason", "establishment" and "department" keys. For apply never assume a date.',
].join("\n");

const OT_ACTIONS = ["list", "report", "apply", "approve", "reject", "cancel"];
const STATUSES = ["Pending", "Approved", "Rejected", "Cancelled"];
const GROUPS = ["none", "employee", "establishment", "department", "month", "type", "status", "date"];
const OPS = [">", ">=", "<", "<=", "="];

export const cleanOvertime = (raw, topic) => {
  const r = raw?.ot_report && typeof raw.ot_report === "object" ? raw.ot_report : {};
  const hours = Number(raw?.ot_hours);
  return {
    otAction: topic === "overtime" && OT_ACTIONS.includes(raw?.ot_action) ? raw.ot_action : "none",
    otHours: Number.isFinite(hours) && hours > 0 && hours <= 24 ? Math.round(hours * 100) / 100 : null,
    otType: typeof raw?.ot_type === "string" && raw.ot_type.trim() ? raw.ot_type.trim().slice(0, 80) : null,
    otReport: {
      status: (Array.isArray(r.status) ? r.status : []).map((x) => STATUSES.find((s) => s.toLowerCase() === String(x).toLowerCase())).filter(Boolean),
      source: r.source === "auto" || r.source === "manual" ? r.source : null,
      metric: ["count", "worked_hours", "approved_hours"].includes(r.metric) ? r.metric : null,
      groupBy: GROUPS.includes(r.group_by) ? r.group_by : "none",
      condition: r.condition && OPS.includes(r.condition.op) && Number.isFinite(Number(r.condition.value)) ? { op: r.condition.op, value: Number(r.condition.value) } : null,
      sort: r.sort === "asc" || r.sort === "desc" ? r.sort : null,
      limit: Number.isFinite(Number(r.limit)) && Number(r.limit) > 0 ? Math.min(Number(r.limit), 100) : null,
    },
  };
};

/* ───────────── Helpers ───────────── */

const h = (n) => `${Math.round(Number(n || 0) * 100) / 100}h`;
const test = (v, c) =>
  !c || (c.op === ">" ? v > c.value : c.op === ">=" ? v >= c.value : c.op === "<" ? v < c.value : c.op === "<=" ? v <= c.value : Math.abs(v - c.value) < 1e-9);
const MAX_ENTRIES = 300;

const otTypesOf = async (companyId) => (await caHrMasterRepository.list(companyId, "ot-type").catch(() => [])).filter((t) => t.values?.name);
const typeByName = (types, name) => types.find((t) => norm(t.values.name) === norm(name));
const matchType = (types, text) => {
  const q = norm(text);
  if (!q) return {};
  const exact = types.filter((t) => norm(t.values.name) === q);
  if (exact.length === 1) return { match: exact[0] };
  const partial = types.filter((t) => norm(t.values.name).includes(q) || q.includes(norm(t.values.name)) || q.split(" ").every((w) => norm(t.values.name).includes(w)));
  if (partial.length === 1) return { match: partial[0] };
  return { many: partial.length ? partial : types };
};
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const HOLIDAY_WORDS = ["holiday", "public", "ph"];
const WEEKOFF_WORDS = ["weekend", "rest", "off", "sunday", "saturday"];
/** First OT type whose name has one of these words (e.g. "Holiday OT", "Rest Day OT"). */
const typeLike = (types, words) => types.find((t) => norm(t.values.name).split(" ").some((w) => words.includes(w))) || null;
const limitsOf = (t) => ({
  min: Number(t?.values?.minHours) > 0 ? Number(t.values.minHours) : null,
  max: Number(t?.values?.maxHours) > 0 ? Number(t.values.maxHours) : null,
});

const allRequests = (req) => caOtRequestsService.list(req.companyId, {}, otActor(req));

/* ───────────── Answers ───────────── */

export const answerOvertimeMessage = async (req, agent, q) => {
  if (!q || q.topic !== "overtime" || q.otAction === "none") return null;

  const everyone = await caEmployeesRepository.list(req.companyId);
  const active = everyone.filter((e) => e.status !== "Inactive");
  const ests = await caEstablishmentsRepository.listByCreator(req.companyId);
  const est = establishmentFilter(ests, q.establishment);
  if (est && !est.found) return { reply: `I couldn't find an establishment or country called "${est.label}".` };

  // History questions may name ex-employees; actions only use active employees.
  const pool = q.otAction === "list" || q.otAction === "report" ? everyone : active;
  const named = [...new Set([...(q.employees || []), ...(q.employee ? [q.employee] : [])])];
  const picked = [];
  const notFound = [];
  for (const text of named) {
    const found = findEmployee(pool, text);
    if (found.many) return { reply: `Which employee do you mean by "${text}": ${found.many.map(who).join(", ")}? Please use employee codes.` };
    if (found.match) {
      if (!picked.some((e) => e.id === found.match.id)) picked.push(found.match);
    } else notFound.push(text);
  }
  if (named.length && !picked.length) return { reply: `I couldn't find employee${notFound.length === 1 ? "" : "s"} ${notFound.map((t) => `"${t}"`).join(", ")}. Please check the code${notFound.length === 1 ? "" : "s"}.` };
  const missing = notFound.length ? `\nNot found (skipped): ${notFound.join(", ")}.` : "";
  const inGroup = (e) => (!est || est.ids.has(String(e.establishmentId))) && (!q.department || norm(e.departmentName).includes(norm(q.department)));
  const groupText = `${est ? ` in ${est.label}` : ""}${q.department ? ` in the ${q.department} department` : ""}`;
  const scopeText = picked.length ? (picked.length === 1 ? ` for ${who(picked[0])}` : ` for ${picked.length} employees`) : groupText;
  const empById = new Map(everyone.map((e) => [String(e.id), e]));

  /** Requests narrowed by the people / group the user named (record's own establishment for history). */
  const inScope = (r) =>
    picked.length
      ? picked.some((e) => String(e.id) === String(r.employeeId))
      : (!est || est.ids.has(String(r.establishmentId || empById.get(String(r.employeeId))?.establishmentId))) &&
        (!q.department || norm(empById.get(String(r.employeeId))?.departmentName).includes(norm(q.department)));

  const out = await (async () => {
    switch (q.otAction) {
      case "list":
      case "report":
        return listOrReport(req, q, inScope, scopeText, empById);
      case "apply": {
        let emps = picked;
        if (!emps.length) {
          if (!q.all) {
            if (est || q.department) {
              const n = active.filter(inGroup).length;
              return { reply: `Everyone${groupText} (${plural(n, "employee")})? Say "all" to confirm, or give the employee codes (e.g. EMP-MY-001, EMP-MY-002).` };
            }
            return { reply: `Which employees? Please give the employee codes (e.g. EMP-MY-001, EMP-MY-002), or say "all" for everyone.` };
          }
          emps = active.filter(inGroup);
          if (!emps.length) return { reply: `No active employees${groupText}.` };
        }
        return applyCard(req, q, emps, picked.length ? "" : groupText);
      }
      case "approve":
      case "reject":
      case "cancel":
        return reviewCard(req, picked.length > 1 ? { ...q, all: true } : q, inScope, scopeText, picked);
      default:
        return null;
    }
  })();
  return out && missing ? { ...out, reply: `${out.reply}${missing}` } : out;
};

const listOrReport = async (req, q, inScope, scopeText, empById) => {
  const r = q.otReport;
  const p = q.startDate || q.dates?.length ? periodOf(q, "Asia/Kolkata") : null;
  const statuses = r.status.length ? r.status : p || q.otAction === "report" ? STATUSES : ["Pending"];
  let rows = (await allRequests(req)).filter(inScope).filter((x) => statuses.includes(x.status));
  if (p) {
    const days = new Set(p.list);
    rows = rows.filter((x) => days.has(String(x.date).slice(0, 10)));
  }
  if (r.source) rows = rows.filter((x) => (x.source || "manual") === r.source);
  if (q.otType) rows = rows.filter((x) => norm(x.type).includes(norm(q.otType)));
  const allStatuses = statuses.length === STATUSES.length;
  const label = (n) =>
    `${allStatuses ? "" : `${statuses.map((s) => s.toLowerCase()).join(" / ")} `}${r.source ? `${r.source} ` : ""}${q.otType ? `${q.otType} ` : ""}OT request${n === 1 ? "" : "s"}${scopeText}${p ? ` ${periodText(p)}` : ""}`;
  if (!rows.length) return { reply: `There are no ${label(2)}.` };

  const worked = (x) => Number(x.workedOtHours ?? x.hours) || 0;
  const approvedH = (x) => (x.status === "Approved" ? Number(x.hours) || 0 : 0);

  if (q.otAction === "report" && r.metric) {
    const val = r.metric === "count" ? () => 1 : r.metric === "worked_hours" ? worked : approvedH;
    const unit = (v) => (r.metric === "count" ? plural(v, "request") : h(v));
    const what = r.metric === "count" ? "OT requests" : r.metric === "worked_hours" ? "OT hours worked" : "approved OT hours";
    const keyOf = (x) => {
      const e = empById.get(String(x.employeeId));
      switch (r.groupBy) {
        case "employee":
          return `${x.employeeName} (${x.employeeCode})`;
        case "establishment":
          return x.establishmentName || "—";
        case "department":
          return e?.departmentName || "—";
        case "month":
          return `${MONTHS[Number(String(x.date).slice(5, 7)) - 1]} ${String(x.date).slice(0, 4)}`;
        case "type":
          return x.type || "—";
        case "status":
          return x.status;
        case "date":
          return fmtDate(x.date);
        default:
          return "All";
      }
    };
    const totals = new Map();
    rows.forEach((x) => totals.set(keyOf(x), (totals.get(keyOf(x)) || 0) + val(x)));
    const scope = `${scopeText}${p ? ` ${periodText(p)}` : ""}`;
    if (r.groupBy === "none") return { reply: `${unit(totals.get("All") || 0)} — ${what}${scope}${allStatuses || r.metric === "approved_hours" ? "" : ` (${statuses.join(" / ").toLowerCase()})`}.` };
    let groups = [...totals.entries()].filter(([, v]) => v > 0 || r.condition).filter(([, v]) => test(v, r.condition));
    if (!groups.length) return { reply: `No ${r.groupBy} matches${r.condition ? ` (${r.condition.op} ${r.condition.value})` : ""} for ${what}${scope}.` };
    groups.sort((a, b) => (r.sort === "asc" ? a[1] - b[1] : b[1] - a[1]));
    if (r.limit === 1 && r.sort) {
      const top = groups[0][1];
      const names = groups.filter(([, v]) => v === top).map(([k]) => k);
      return { reply: `${names.join(", ")} ${names.length > 1 ? "have" : "has"} the ${r.sort === "asc" ? "least" : "most"} ${what}${scope}: ${unit(top)}.` };
    }
    if (r.limit) groups = groups.slice(0, r.limit);
    return { reply: [`${what.charAt(0).toUpperCase()}${what.slice(1)}${scope} by ${r.groupBy}:`, ...groups.slice(0, 50).map(([k, v]) => `• ${k}: ${unit(v)}`)].join("\n") };
  }

  rows.sort((a, b) => String(b.date).localeCompare(String(a.date)));
  const counts = allStatuses ? ` (${STATUSES.map((s) => [s, rows.filter((x) => x.status === s).length]).filter(([, n]) => n).map(([s, n]) => `${n} ${s.toLowerCase()}`).join(", ")})` : "";
  const totalWorked = rows.filter((x) => x.status !== "Rejected" && x.status !== "Cancelled").reduce((n, x) => n + worked(x), 0);
  const totalApproved = rows.reduce((n, x) => n + approvedH(x), 0);
  const hoursLine = `${h(totalWorked)} total${totalApproved ? `, ${h(totalApproved)} approved` : ""}`;
  // What every row shares is said once in the header, not on every line.
  const oneType = shared(rows, (x) => x.type);
  const oneStatus = shared(rows, (x) => x.status);
  const oneSource = shared(rows, (x) => x.source || "manual");
  const people = groupBy(rows, (x) => `${x.employeeName} (${x.employeeCode})`);
  const head = `${people.length === 1 && !scopeText.includes(people[0][0]) ? `${people[0][0]}: ` : ""}${rows.length} ${label(rows.length)}${counts} — ${hoursLine}${oneType ? ` · ${oneType}` : ""}${oneSource === "auto" ? " · from attendance" : ""}`;
  const line = (x, withEmp) => {
    const worked1 = Number(x.workedOtHours ?? x.hours) || 0;
    const pay = Number(x.hours) || 0;
    const hrs = x.status === "Approved" && Math.abs(worked1 - pay) > 0.001 ? `${h(worked1)} → ${h(pay)} approved` : h(x.status === "Approved" ? pay : worked1);
    return [
      withEmp ? `${x.employeeName} (${x.employeeCode})` : "",
      fmtDate(x.date),
      hrs,
      oneType ? "" : x.type,
      oneStatus ? "" : x.status,
      oneSource || x.source !== "auto" ? "" : "auto",
      x.status === "Rejected" && x.rejectReason ? `"${String(x.rejectReason).slice(0, 50)}"` : "",
    ]
      .filter(Boolean)
      .join(" · ");
  };
  if (rows.length <= LIST_LIMIT) return { reply: [`${head}:`, ...rows.map((x) => `• ${line(x, people.length > 1)}`)].join("\n") };
  // Many: one line per employee (or just the dates for one employee).
  if (people.length === 1) return { reply: `${head}.\nDates: ${datesSummary(rows.map((x) => x.date))}.` };
  return {
    reply: [
      `${head}:`,
      ...people.slice(0, 25).map(([who1, list]) => `• ${who1}: ${count(list.length, "request")} · ${h(list.reduce((n, x) => n + worked(x), 0))} · ${datesSummary(list.map((x) => x.date))}`),
      ...(people.length > 25 ? [`…and ${people.length - 25} more employees`] : []),
    ].join("\n"),
  };
};

/* ───────────── Apply ───────────── */

const applyCard = async (req, q, emps, groupText) => {
  const one = emps.length === 1 ? emps[0] : null;
  const forWho = one ? who(one) : `${plural(emps.length, "employee")}${groupText}`;
  if (!q.dates?.length && !q.startDate && !q.date) return { reply: `Which date${one ? "" : "s"} is the OT for ${forWho}? You can give one date, a range or separate dates.` };
  if (!q.otHours) return { reply: `How many OT hours for ${forWho}? (e.g. 2 or 1.5)` };

  const types = await otTypesOf(req.companyId);
  let chosen = null;
  if (q.otType) {
    const m = matchType(types, q.otType);
    if (!m.match) {
      return { reply: types.length ? `Which OT type do you mean? Available: ${types.map((t) => t.values.name).join(", ")}.` : `No OT types are set up in the HR master, so "${q.otType}" can't be used.` };
    }
    chosen = m.match;
  }

  const p = periodOf(q, "Asia/Kolkata");
  if (p.list.length > 31) return { reply: "Please give up to 31 days at a time." };
  const ctx = await loadContext(req, p.from, p.to);
  const existing = await allRequests(req);
  const taken = new Map(existing.filter((r) => r.status === "Pending" || r.status === "Approved").map((r) => [`${r.employeeId}|${String(r.date).slice(0, 10)}`, r]));

  const entries = [];
  const rows = [];
  const skipLines = [];
  let skipped = 0;
  let warned = 0;
  for (const emp of emps) {
    const baseRow = chosen || typeByName(types, emp.otTypeName) || typeByName(types, "Weekday Ot") || null;
    const cal = ctx.calendarOf(emp);
    const mine = [];
    const skips = [];
    for (const date of p.list) {
      let why = "";
      const d = dayOf(ctx, emp, date);
      const prior = taken.get(`${emp.id}|${date}`);
      if (emp.otApplicable === false) why = "OT not applicable for this employee";
      else if (d.kind === "future") why = "future date";
      else if (d.kind === "before_join") why = "before joining";
      else if (prior) why = `already has ${h(prior.workedOtHours ?? prior.hours)} ${prior.status.toLowerCase()} OT${prior.source === "auto" ? " (auto)" : ""}`;
      if (why) {
        skips.push({ date, why });
        if (one) rows.push({ label: fmtDate(date), value: `Skipped — ${why}` });
        continue;
      }
      // Holiday / week-off work → the matching OT type from the master (unless the user named a type).
      const holidayName = cal.holidayMap.get(date);
      const weekOff = WEEKDAYS[new Date(`${date}T00:00:00Z`).getUTCDay()] === String(cal.weekOffDay || "Sunday");
      const typeRow = chosen || (holidayName && typeLike(types, HOLIDAY_WORDS)) || (weekOff && typeLike(types, WEEKOFF_WORDS)) || baseRow;
      const typeName = typeRow?.values?.name || emp.otTypeName || "Weekday Ot";
      const { min, max } = limitsOf(typeRow);
      const notes = [];
      if (d.kind === "absent" || d.kind === "not_yet") notes.push("⚠ no attendance that day");
      if (d.kind === "leave") notes.push("⚠ on leave that day");
      if (holidayName) notes.push(`holiday (${holidayName})`);
      else if (weekOff) notes.push("week off");
      if (max && q.otHours > max) notes.push(`approval caps at ${h(max)}`);
      if (min && q.otHours < min) notes.push(`⚠ below ${typeName} minimum ${h(min)} — approval will fail`);
      if (notes.some((n) => n.startsWith("⚠"))) warned += 1;
      mine.push({ employeeId: emp.id, date, hours: q.otHours, type: typeName });
      if (one) rows.push({ label: fmtDate(date), value: `${h(q.otHours)} · ${typeName}${notes.length ? ` · ${notes.join(" · ")}` : ""}` });
      else if (notes.length) skipLines.push(`${who(emp)} · ${fmtDate(date)}: ${notes.join(", ")}`);
    }
    skipped += skips.length;
    skips.forEach((x) => skipLines.push(`${one ? "" : `${who(emp)} · `}${fmtDate(x.date)}: ${x.why}`));
    entries.push(...mine);
    if (!one) {
      const why = [...new Set(skips.map((x) => x.why.replace(/ \(.*\)$/, "")))].join(", ");
      const dates = mine.map((m) => m.date);
      rows.push({
        label: who(emp),
        value: mine.length
          ? `${dates.length <= 4 ? dates.map(fmtDate).join(", ") : `${fmtDate(dates[0])} – ${fmtDate(dates[dates.length - 1])} (${dates.length} days)`} · ${h(q.otHours)}${dates.length > 1 ? " each" : ""} · ${[...new Set(mine.map((m) => m.type))].join(" / ")}${skips.length ? ` · ${skips.length} skipped (${why})` : ""}`
          : `Skipped — ${why}`,
      });
    }
  }
  if (entries.length > MAX_ENTRIES) return { reply: `That's ${entries.length} OT entries — the limit is ${MAX_ENTRIES} at a time. Please use a shorter range or fewer employees.` };
  if (!entries.length) return { reply: [`Nothing to apply for ${forWho}:`, ...skipLines.slice(0, 30).map((x) => `• ${x}`)].join("\n") };

  const empCount = new Set(entries.map((e) => e.employeeId)).size;
  const size = one ? `${plural(entries.length, "day")}, ${h(entries.length * q.otHours)}` : `${plural(empCount, "employee")}, ${entries.length} entries, ${h(entries.length * q.otHours)}`;
  if (one) rows.unshift({ label: "Employee", value: who(one) });
  else rows.unshift({ label: "Total", value: `${size}${skipped ? ` · ${skipped} skipped` : ""}` });
  const shown = rows.slice(0, 70).concat(rows.length > 70 ? [{ label: "…", value: `and ${rows.length - 70} more` }] : []);
  const warnNote = !one && skipLines.some((l) => l.includes("⚠")) ? `Check: ${skipLines.filter((l) => l.includes("⚠")).slice(0, 5).join("; ")}` : "";
  return {
    reply: `Apply OT for ${forWho} (${size})? It goes to the reporting manager / admin for approval. Add a reason and confirm.${skipped ? ` ${skipped} skipped.` : ""}${warned ? ` ${warned} need a check (see ⚠).` : ""}`,
    action: {
      type: "overtime_apply",
      title: "Apply overtime",
      employee: forWho,
      rows: shown,
      note: warnNote || "Approvers are notified. Payable hours are capped by the OT type's maximum when approved.",
      noteTone: warned ? "warning" : "",
      reasonLabel: "Reason",
      reasonRequired: true,
      reason: q.reason || "",
      confirmLabel: `Apply OT (${entries.length})`,
      payload: { entries },
    },
  };
};

/* ───────────── Approve / reject / cancel ───────────── */

const reviewCard = async (req, q, inScope, scopeText, picked) => {
  const verb = q.otAction;
  let pending = (await allRequests(req)).filter((r) => r.status === "Pending" && inScope(r));
  const wanted = q.dates?.length ? new Set(q.dates.map((d) => d.date)) : q.startDate ? new Set(datesBetween(q.startDate, q.endDate || q.startDate)) : null;
  if (wanted) pending = pending.filter((r) => wanted.has(String(r.date).slice(0, 10)));
  if (!pending.length) return { reply: `There are no pending OT requests${scopeText}${wanted ? " for that date" : ""} to ${verb}.` };
  if (pending.length > 1 && !q.all) {
    const people = groupBy(pending, (r) => `${r.employeeName} (${r.employeeCode})`);
    const lines =
      pending.length <= 6
        ? pending.sort((a, b) => String(b.date).localeCompare(String(a.date))).map((r) => `• ${people.length > 1 ? `${r.employeeName} (${r.employeeCode}) · ` : ""}${fmtDate(r.date)} · ${h(r.workedOtHours ?? r.hours)}`)
        : people.slice(0, 10).map(([who1, list]) => `• ${who1}: ${count(list.length, "request")} · ${datesSummary(list.map((r) => r.date))}`);
    return { reply: [`${pending.length} pending OT requests${scopeText}. Which one should I ${verb}? Give the ${picked.length ? "" : "employee code and "}date, or say "all".`, ...lines].join("\n") };
  }

  const types = await otTypesOf(req.companyId);
  let override = null;
  if (verb === "approve" && q.otType) {
    const m = matchType(types, q.otType);
    if (!m.match) return { reply: types.length ? `Which OT type do you mean? Available: ${types.map((t) => t.values.name).join(", ")}.` : `No OT types are set up in the HR master.` };
    override = m.match;
  }

  const ids = [];
  const skipped = [];
  const ok = [];
  for (const r of pending.slice(0, 100)) {
    const who2 = `${r.employeeName} (${r.employeeCode})`;
    const worked = Number(r.workedOtHours ?? r.hours) || 0;
    if (verb !== "approve") {
      ids.push(String(r.id));
      ok.push({ r, worked, pay: worked, capped: false });
      continue;
    }
    const typeRow = override || typeByName(types, r.type);
    const typeName = typeRow?.values?.name || r.type;
    const { min, max } = limitsOf(typeRow);
    if (min && worked < min) {
      skipped.push(`${who2} · ${fmtDate(r.date)}: ${h(worked)} is below the ${typeName} minimum (${h(min)})`);
      continue;
    }
    let pay = q.otHours || worked;
    const capped = Boolean(max && pay > max);
    if (capped) pay = max;
    ids.push(String(r.id));
    ok.push({ r, worked, pay, capped, max, typeName });
  }
  if (!ids.length) return { reply: [`None of these can be approved:`, ...skipped.slice(0, 5).map((x) => `• ${x}`)].join("\n") };
  // One row per employee: how many, which dates, hours (payable when approving).
  const rows = groupBy(ok, (x) => `${x.r.employeeName} (${x.r.employeeCode})`).map(([who2, list]) => {
    const worked = list.reduce((n, x) => n + x.worked, 0);
    const pay = list.reduce((n, x) => n + x.pay, 0);
    const capped = list.filter((x) => x.capped);
    const hours = verb === "approve" ? (Math.abs(worked - pay) > 0.001 ? `${h(worked)} worked → ${h(pay)} payable` : `${h(pay)} payable`) : h(worked);
    return {
      label: who2,
      value: `${list.length === 1 ? fmtDate(list[0].r.date) : `${count(list.length, "request")} · ${datesSummary(list.map((x) => x.r.date))}`} · ${hours}${capped.length ? ` (${count(capped.length, "day")} capped at the OT type max)` : ""}`,
    };
  });
  if (skipped.length) rows.push({ label: "Skipped", value: `${count(skipped.length, "request")} below the OT type minimum` });

  const n = plural(ids.length, "request");
  const Verb = `${verb.charAt(0).toUpperCase()}${verb.slice(1)}`;
  return {
    reply: `${Verb} ${ids.length === 1 ? "this OT request" : `these ${n}`}?${skipped.length ? ` ${skipped.length} skipped.` : ""}`,
    action: {
      type: `overtime_${verb}`,
      title: `${Verb} overtime`,
      employee: whoOf(ok.map((x) => x.r)),
      rows,
      note:
        verb === "approve"
          ? "The employee is notified. Payable hours follow the OT type's maximum."
          : verb === "cancel" && pending.some((r) => r.source === "auto")
            ? "Cancelled auto OT won't be created again for that date, even if the attendance changes."
            : "",
      noteTone: verb === "cancel" && pending.some((r) => r.source === "auto") ? "warning" : "",
      reasonLabel: verb === "reject" ? "Reason for rejecting" : "",
      reasonRequired: verb === "reject",
      reason: q.reason || "",
      danger: verb !== "approve",
      confirmLabel: `${Verb}${ids.length > 1 ? ` all (${ids.length})` : ""}`,
      payload: { ids, hours: verb === "approve" ? q.otHours || null : null, type: override?.values?.name || null },
    },
  };
};

/* ───────────── Running an approved card ───────────── */

export const isOvertimeAction = (type) => String(type || "").startsWith("overtime_");

export const runOvertimeAction = async (req, type, payload, reason, agentName) => {
  const actor = otActor(req, agentName);
  const p = payload && typeof payload === "object" ? payload : {};
  const note = String(reason || "").trim();
  const tag = agentName ? ` [via AI Agent: ${agentName}]` : "";
  const done = [];
  const failed = [];

  if (type === "overtime_apply") {
    if (!note) throw new AppError("Reason is required", 422, "REASON_REQUIRED");
    const entries = (Array.isArray(p.entries) ? p.entries : []).slice(0, MAX_ENTRIES);
    if (!entries.length) throw new AppError("Nothing to apply", 422, "VALIDATION_ERROR");
    const names = new Map();
    await eachLimited(entries, 4, async (it) => {
      if (!names.has(String(it.employeeId))) {
        const e = await caEmployeesRepository.findById(it.employeeId, req.companyId).catch(() => null);
        names.set(String(it.employeeId), e ? who(e) : `#${it.employeeId}`);
      }
      try {
        const r = await caOtRequestsService.create(req.companyId, { employeeId: it.employeeId, date: it.date, hours: it.hours, type: it.type, reason: `${note}${tag}` }, actor);
        done.push(r);
      } catch (error) {
        failed.push(`${names.get(String(it.employeeId))} · ${fmtDate(it.date)}: ${error?.message || "failed"}`);
      }
    });
    if (!done.length) throw new AppError(`Nothing was applied: ${failed.slice(0, 10).join("; ")}`, 422, "OT_FAILED");
    const total = done.reduce((n, r) => n + (Number(r.workedOtHours ?? r.hours) || 0), 0);
    const who1 = whoOf(done);
    const one = !/^\d+ employees$/.test(who1);
    const head = `✅ OT applied for ${who1}: ${count(done.length, "request")}, ${h(total)}${one ? ` · ${datesSummary(done.map((r) => r.date))}` : ""}. Pending approval — ${one ? "the approver has" : "approvers have"} been notified.`;
    return head + failedLines(failed);
  }

  const ids = (Array.isArray(p.ids) ? p.ids : []).map(String).slice(0, 50);
  if (!ids.length) throw new AppError("No request selected", 422, "VALIDATION_ERROR");
  if (type === "overtime_reject" && !note) throw new AppError("Enter a reason for rejecting", 422, "REASON_REQUIRED");
  await eachLimited(ids, 4, async (id) => {
    try {
      const r =
        type === "overtime_approve"
          ? await caOtRequestsService.approve(id, req.companyId, { ...(p.hours ? { hours: Number(p.hours) } : {}), ...(p.type ? { otTypeName: p.type } : {}) }, actor)
          : type === "overtime_reject"
            ? await caOtRequestsService.reject(id, req.companyId, { rejectReason: `${note}${tag}` }, actor)
            : type === "overtime_cancel"
              ? await caOtRequestsService.cancel(id, req.companyId, actor)
              : null;
      if (!r) throw new AppError("Unknown action", 400, "BAD_REQUEST");
      done.push(r);
    } catch (error) {
      failed.push(`#${id}: ${error?.message || "failed"}`);
    }
  });
  const verb = type === "overtime_approve" ? "approved" : type === "overtime_reject" ? "rejected" : "cancelled";
  if (!done.length) throw new AppError(`Nothing was ${verb}: ${failed.slice(0, 10).join("; ")}`, 422, "OT_FAILED");
  const who1 = whoOf(done);
  const one = !/^\d+ employees$/.test(who1);
  const payable = done.reduce((n, r) => n + (Number(r.hours) || 0), 0);
  const head = `✅ ${verb.charAt(0).toUpperCase()}${verb.slice(1)} ${count(done.length, "OT request")} for ${who1}${verb === "approved" ? ` — ${h(payable)} payable` : ""}.${verb === "cancelled" ? "" : ` ${one ? "The employee has" : "Employees have"} been notified.`}`;
  return head + failedLines(failed);
};
