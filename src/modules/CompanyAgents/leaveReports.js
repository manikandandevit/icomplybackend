/**
 * Flexible leave / revoke questions ("who took the most leave last month", "more than 3 days",
 * "rejected leaves in October", "how many sick leaves", "revoke requests last month").
 * The AI only turns the question into a query; the numbers are worked out here from the real requests.
 */

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const fmtDate = (iso) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ""));
  return m ? `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}` : String(iso || "");
};
const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const SESSION_LABEL = { "first-half": "First half", "second-half": "Second half" };
const datesText = (r) => {
  if (Array.isArray(r.leaveDates) && r.leaveDates.length) {
    return r.leaveDates.map((d) => `${fmtDate(d.date)}${SESSION_LABEL[d.session] ? ` (${SESSION_LABEL[d.session]})` : ""}`).join(", ");
  }
  const range = r.startDate === r.endDate ? fmtDate(r.startDate) : `${fmtDate(r.startDate)} – ${fmtDate(r.endDate)}`;
  return SESSION_LABEL[r.session] ? `${range} (${SESSION_LABEL[r.session]})` : range;
};
const days = (n) => `${Number(n.toFixed(1))} day${Number(n) === 1 ? "" : "s"}`;
const dayMs = 86400000;
const toTime = (iso) => Date.parse(`${iso}T00:00:00Z`);

export const REPORT_PROMPT_KEYS = [
  '"report": for action "report" only, an object describing the question:',
  '  "target": "leave" or "revoke";',
  '  "date_basis": "leave" (the leave dates fall in the period — default) or "applied" (when the request was submitted / applied);',
  '  "from", "to": the period as "YYYY-MM-DD" (e.g. last month = first and last day of the previous month), or null for all time;',
  '  "status": list of statuses to include from "Pending", "Approved", "Rejected", "Cancelled" ([] = all; "taken" or "took" leave means ["Approved"]);',
  '  "leave_type", "employee", "establishment", "department": filters as written, or null;',
  '  "group_by": "none", "employee", "leave_type", "establishment", "department", "status" or "month";',
  '  "metric": "list" (show the requests), "count" (number of requests) or "days" (number of leave days);',
  '  "condition": {"op": ">" | ">=" | "<" | "<=" | "=", "value": number} to keep only groups matching it (e.g. "more than 3 days" → {"op": ">", "value": 3}), or null;',
  '  "sort": "desc", "asc" or null; "limit": a number (e.g. "who took the most" → sort desc, limit 1), or null.',
].join("\n");

/** Cleans the AI's report object. */
export const cleanReport = (raw) => {
  if (!raw || typeof raw !== "object") return null;
  const isIso = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ""));
  const str = (v) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 120) : null);
  const STATUSES = ["Pending", "Approved", "Rejected", "Cancelled"];
  const GROUPS = ["none", "employee", "leave_type", "establishment", "department", "status", "month"];
  const OPS = [">", ">=", "<", "<=", "="];
  const cond = raw.condition && OPS.includes(raw.condition.op) && Number.isFinite(Number(raw.condition.value)) ? { op: raw.condition.op, value: Number(raw.condition.value) } : null;
  return {
    target: raw.target === "revoke" ? "revoke" : "leave",
    basis: raw.date_basis === "applied" ? "applied" : "leave",
    from: isIso(raw.from) ? raw.from : null,
    to: isIso(raw.to) ? raw.to : isIso(raw.from) ? raw.from : null,
    status: (Array.isArray(raw.status) ? raw.status : [])
      .map((x) => STATUSES.find((st) => st.toLowerCase() === String(x).toLowerCase()))
      .filter(Boolean),
    leaveType: str(raw.leave_type),
    employee: str(raw.employee),
    establishment: str(raw.establishment),
    department: str(raw.department),
    groupBy: GROUPS.includes(raw.group_by) ? raw.group_by : "none",
    metric: ["list", "count", "days"].includes(raw.metric) ? raw.metric : "list",
    condition: cond,
    sort: raw.sort === "asc" || raw.sort === "desc" ? raw.sort : null,
    limit: Number.isFinite(Number(raw.limit)) && Number(raw.limit) > 0 ? Math.min(Number(raw.limit), 100) : null,
  };
};

/** Leave days of a request that fall inside [from, to] (all its days when there's no period). */
const daysIn = (r, from, to, workDays) => {
  const total = Number(r.days) || 0;
  if (!from) return total;
  if (Array.isArray(r.leaveDates) && r.leaveDates.length) {
    return r.leaveDates.filter((d) => d.date >= from && d.date <= to).reduce((n, d) => n + (d.session === "full" || !d.session ? 1 : 0.5), 0);
  }
  if (r.startDate >= from && r.endDate <= to) return total;
  const lo = r.startDate > from ? r.startDate : from;
  const hi = r.endDate < to ? r.endDate : to;
  // Partly inside: share of its working days (employee's week off + holidays) when known.
  if (typeof workDays === "function") {
    const all = workDays(r, r.startDate, r.endDate);
    const part = workDays(r, lo, hi);
    if (all > 0) return Math.round(((total * part) / all) * 2) / 2;
  }
  // Fallback: share of its calendar days.
  const span = (toTime(r.endDate) - toTime(r.startDate)) / dayMs + 1;
  const overlap = Math.max((toTime(hi) - toTime(lo)) / dayMs + 1, 0);
  return span > 0 ? Math.round(((total * overlap) / span) * 2) / 2 : 0;
};

/** Applied date in local time (Singapore / Malaysia, UTC+8), not UTC. */
const localDate = (iso) => {
  const t = Date.parse(String(iso || ""));
  return Number.isFinite(t) ? new Date(t + 8 * 3600000).toISOString().slice(0, 10) : "";
};

const inPeriod = (r, q) => {
  if (!q.from) return true;
  if (q.basis === "applied") {
    const d = localDate(r.createdAt);
    return d >= q.from && d <= q.to;
  }
  if (Array.isArray(r.leaveDates) && r.leaveDates.length) return r.leaveDates.some((d) => d.date >= q.from && d.date <= q.to);
  return r.startDate <= q.to && r.endDate >= q.from;
};

const periodText = (q) => {
  if (!q.from) return "";
  const word = q.basis === "applied" ? "applied" : "";
  return q.from === q.to ? ` ${word ? `${word} ` : ""}on ${fmtDate(q.from)}` : ` ${word ? `${word} ` : ""}from ${fmtDate(q.from)} to ${fmtDate(q.to)}`;
};

const test = (v, c) =>
  !c ||
  (c.op === ">" ? v > c.value : c.op === ">=" ? v >= c.value : c.op === "<" ? v < c.value : c.op === "<=" ? v <= c.value : Math.abs(v - c.value) < 1e-9);

/** Requests matching the question's period, status, leave type, employee and department. */
const filterRows = (q, rows, empById) => {
  let list = rows.filter((r) => inPeriod(r, q));
  if (q.status.length) list = list.filter((r) => q.status.includes(r.status));
  if (q.leaveType) {
    const t = norm(q.leaveType);
    list = list.filter((r) => norm(r.leaveTypeName).includes(t));
  }
  if (q.employee) {
    const t = norm(q.employee);
    list = list.filter((r) => norm(r.employeeCode) === t || norm(r.employeeName).includes(t));
  }
  if (q.establishment) {
    const t = norm(q.establishment);
    list = list.filter((r) => norm(r.establishmentName).includes(t));
  }
  if (q.department) {
    const t = norm(q.department);
    list = list.filter((r) => norm(empById.get(String(r.employeeId))?.departmentName).includes(t));
  }

  return list;
};

/**
 * Answers a report question from the request lists (already loaded for the company, and already
 * narrowed to the establishment / country the user named). employees: for department filter / grouping.
 * If nothing matches by leave date (or applied date), the other date is tried and the user is told.
 */
export const answerReport = (q, rows, employees) => {
  const empById = new Map(employees.map((e) => [String(e.id), e]));
  const list = filterRows(q, rows, empById);
  if (!list.length && q.from) {
    const alt = { ...q, basis: q.basis === "applied" ? "leave" : "applied" };
    const altList = filterRows(alt, rows, empById);
    if (altList.length) {
      return `${build(q, [], empById)}\nBut by ${alt.basis === "applied" ? "the date they were applied" : "the leave dates"}:\n${build(alt, altList, empById)}`;
    }
  }
  return build(q, list, empById);
};

const build = (q, list, empById) => {
  const what = q.target === "revoke" ? "revoke request" : "leave request";
  const statusText = q.status.length ? `${q.status.map((s) => s.toLowerCase()).join(" / ")} ` : "";
  const filters = `${q.employee ? ` for ${q.employee}` : ""}${q.establishmentLabel ? ` in ${q.establishmentLabel}` : ""}${q.department ? ` in the ${q.department} department` : ""}`;
  const scopeN = (n) => `${statusText}${q.leaveType ? `${q.leaveType} ` : ""}${what}${n === 1 ? "" : "s"}${filters}${periodText(q)}`;
  const scope = scopeN(2);
  if (!list.length) return `No ${scope}.`;

  const value = (r) => (q.metric === "days" ? daysIn(r, q.basis === "leave" ? q.from : null, q.to, q.workDays) : 1);

  // No grouping.
  if (q.groupBy === "none") {
    if (q.metric === "count") {
      const byStatus = ["Approved", "Pending", "Rejected", "Cancelled"]
        .map((st) => [st, list.filter((r) => r.status === st).length])
        .filter(([, n]) => n);
      return `${list.length} ${scopeN(list.length)}${!q.status.length && byStatus.length > 1 ? ` (${byStatus.map(([st, n]) => `${n} ${st}`).join(", ")})` : ""}.`;
    }
    if (q.metric === "days") {
      const total = list.reduce((n, r) => n + value(r), 0);
      return `${days(total)} of ${scope.replace(/ requests?/, "")}.`;
    }
    let sorted = [...list].sort((a, b) => String(a.startDate).localeCompare(String(b.startDate)));
    if (q.sort === "desc") sorted = sorted.sort((a, b) => (Number(b.days) || 0) - (Number(a.days) || 0));
    if (q.sort === "asc") sorted = sorted.sort((a, b) => (Number(a.days) || 0) - (Number(b.days) || 0));
    const shown = sorted.slice(0, q.limit || 10);
    // Said once in the header when every request shares it.
    const oneEmp = new Set(list.map((r) => r.employeeCode)).size === 1;
    const oneStatus = q.status.length === 1 || new Set(list.map((r) => r.status)).size === 1;
    const oneType = new Set(list.map((r) => r.leaveTypeName)).size === 1;
    const extra = [oneEmp && !q.employee ? `${list[0].employeeName} (${list[0].employeeCode})` : "", oneType && !q.leaveType ? list[0].leaveTypeName : "", oneStatus && !q.status.length ? list[0].status : ""].filter(Boolean);
    return [
      `${list.length} ${scopeN(list.length)}${extra.length ? ` · ${extra.join(" · ")}` : ""}:`,
      ...shown.map(
        (r) =>
          `• ${[oneEmp ? "" : `${r.employeeName} (${r.employeeCode})`, oneType ? "" : r.leaveTypeName, datesText(r), days(Number(r.days) || 0), oneStatus ? "" : r.status].filter(Boolean).join(" · ")}`
      ),
      ...(list.length > shown.length && !q.limit ? [`…and ${list.length - shown.length} more`] : []),
    ].join("\n");
  }

  // Grouped totals.
  const keyOf = (r) => {
    switch (q.groupBy) {
      case "employee":
        return `${r.employeeName} (${r.employeeCode})`;
      case "leave_type":
        return r.leaveTypeName || "—";
      case "establishment":
        return r.establishmentName || "—";
      case "department":
        return empById.get(String(r.employeeId))?.departmentName || "—";
      case "status":
        return r.status;
      case "month": {
        const d = q.basis === "applied" ? localDate(r.createdAt) : r.startDate;
        return d ? `${MONTHS[Number(d.slice(5, 7)) - 1]} ${d.slice(0, 4)}` : "—";
      }
      default:
        return "—";
    }
  };
  const totals = new Map();
  list.forEach((r) => totals.set(keyOf(r), (totals.get(keyOf(r)) || 0) + value(r)));
  let groups = [...totals.entries()].filter(([, v]) => test(v, q.condition));
  const unit = q.metric === "days" ? (v) => days(v) : (v) => `${v} request${v === 1 ? "" : "s"}`;
  if (!groups.length) {
    return `No ${q.groupBy.replace("_", " ")} matches${q.condition ? ` (${q.condition.op} ${q.condition.value}${q.metric === "days" ? " days" : ""})` : ""} for ${scope}.`;
  }
  groups.sort((a, b) => (q.sort === "asc" ? a[1] - b[1] : b[1] - a[1]));
  if (q.limit) groups = groups.slice(0, q.limit);

  // "Who took the most leave" → one line.
  if (q.limit === 1 && q.sort) {
    const [name, v] = groups[0];
    const ties = [...totals.entries()].filter(([n, x]) => n !== name && x === v && test(x, q.condition)).map(([n]) => n);
    const period = periodText(q).trim();
    const noun = q.metric === "days" ? "leave" : `${what}s`;
    return `${[name, ...ties].join(", ")} ${ties.length ? "have" : "has"} the ${q.sort === "asc" ? "least" : "most"} ${noun}${period ? ` ${period}` : ""}: ${unit(v)}.`;
  }
  return [`${scope.charAt(0).toUpperCase()}${scope.slice(1)} by ${q.groupBy.replace("_", " ")}:`, ...groups.slice(0, 50).map(([n, v]) => `• ${n}: ${unit(v)}`)].join("\n");
};
