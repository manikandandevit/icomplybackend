import { caEmployeesRepository } from "../CAEmployees/caEmployees.repository.js";
import { caEstablishmentsRepository } from "../CAEstablishments/caEstablishments.repository.js";

/**
 * Questions every agent can answer (whatever its capabilities):
 * establishments, headcount, employee lists and one employee's details — straight from the DB.
 */

const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const fmtDate = (iso) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso || ""));
  return m ? `${Number(m[3])} ${MONTHS[Number(m[2]) - 1]} ${m[1]}` : "—";
};

const establishmentsOf = async (companyId) => {
  const list = await caEstablishmentsRepository.listByCreator(companyId).catch(() => []);
  return list
    .filter((e) => String(e.status || "").toLowerCase() !== "inactive")
    .map((e) => ({ id: String(e.id), name: e.name, country: e.countryName || "" }))
    .sort((a, b) => a.name.localeCompare(b.name));
};

/** Establishment the user named: { match } | { many } | {}. */
const findEstablishment = (list, text) => {
  const q = norm(text);
  if (!q) return {};
  const exact = list.filter((e) => norm(e.name) === q);
  if (exact.length === 1) return { match: exact[0] };
  const partial = list.filter((e) => norm(e.name).includes(q) || q.includes(norm(e.name)));
  if (partial.length === 1) return { match: partial[0] };
  if (partial.length > 1) return { many: partial };
  return {};
};

const findEmployee = (list, query) => {
  const q = String(query || "").trim().toLowerCase();
  if (!q) return {};
  const byCode = list.filter((e) => String(e.employeeCode).toLowerCase() === q);
  if (byCode.length === 1) return { match: byCode[0] };
  const n = norm(query);
  const exact = list.filter((e) => norm(e.name) === n);
  if (exact.length === 1) return { match: exact[0] };
  const partial = list.filter((e) => n && norm(e.name).includes(n));
  if (partial.length === 1) return { match: partial[0] };
  if (exact.length > 1 || partial.length > 1) return { many: (exact.length > 1 ? exact : partial).slice(0, 6) };
  return {};
};
const who = (e) => `${e.name} (${e.employeeCode})`;
/** Name without a trailing dot, for use inside sentences ("Sdn. Bhd." + "."). */
const bare = (name) => String(name || "").replace(/\.+$/, "");

/** Answers an "employee" topic message; null when it needs a normal chat reply. */
export const answerCommonQuestion = async (req, q) => {
  if (!q || q.topic !== "employee" || !q.employeeQuery) return null;
  const companyId = req.companyId;
  const ests = await establishmentsOf(companyId);
  const employees = await caEmployeesRepository.list(companyId).catch(() => []);
  const activeIn = (estId) => employees.filter((e) => String(e.establishmentId) === estId && e.status === "Active").length;

  // Optional establishment filter.
  let est = null;
  if (q.establishment) {
    const found = findEstablishment(ests, q.establishment);
    if (found.many) return { reply: `Which establishment do you mean: ${found.many.map((e) => e.name).join(" or ")}?` };
    if (!found.match) return { reply: `I couldn't find an establishment named "${q.establishment}".` };
    est = found.match;
  }

  switch (q.employeeQuery) {
    case "establishments": {
      if (!ests.length) return { reply: "No establishments are set up yet." };
      return { reply: `Establishments (${ests.length}):\n${ests.map((e) => `• ${e.name}`).join("\n")}` };
    }

    case "headcount": {
      if (est) {
        const active = employees.filter((e) => String(e.establishmentId) === est.id && e.status === "Active").length;
        return { reply: `${bare(est.name)} has ${active} active employee${active === 1 ? "" : "s"}.` };
      }
      const total = employees.filter((e) => e.status === "Active").length;
      return {
        reply: `${total} active employee${total === 1 ? "" : "s"}:\n${ests.map((e) => `• ${e.name}: ${activeIn(e.id)}`).join("\n")}`,
      };
    }

    case "employee_list": {
      let rows = employees.filter((e) => e.status === "Active");
      if (est) rows = rows.filter((e) => String(e.establishmentId) === est.id);
      if (q.department) {
        const d = norm(q.department);
        rows = rows.filter((e) => norm(e.departmentName).includes(d));
      }
      if (!rows.length) return { reply: `No active employees found${est ? ` in ${bare(est.name)}` : ""}${q.department ? ` in ${q.department}` : ""}.` };
      rows.sort((a, b) => String(a.employeeCode).localeCompare(String(b.employeeCode)));
      const shown = rows.slice(0, 50);
      return {
        reply: `Employees${est ? ` in ${bare(est.name)}` : ""}${q.department ? ` (${q.department})` : ""} (${rows.length}):\n${shown
          .map((e) => `• ${e.employeeCode} – ${e.name}`)
          .join("\n")}${rows.length > 50 ? `\n…and ${rows.length - 50} more` : ""}`,
      };
    }

    case "employee_details": {
      if (!q.employee) return { reply: "Which employee? Please give the employee code (e.g. EMP0012)." };
      const found = findEmployee(employees, q.employee);
      if (found.many) return { reply: `Which employee do you mean: ${found.many.map(who).join(", ")}? Please reply with the employee code.` };
      if (!found.match) return { reply: `I couldn't find an employee with code or name "${q.employee}".` };
      const e = found.match;
      const d = e.details || {};
      const lines = [
        ["Status", e.status],
        ["Establishment", e.establishmentName],
        ["Designation", e.designationName],
        ["Department", e.departmentName],
        ["Employment type", e.employmentTypeName],
        ["Date of joining", e.joinDate ? fmtDate(e.joinDate) : ""],
        ["Reporting to", d.reportingToName],
        ["Official email", d.officialEmail || e.email],
        ["Mobile", d.contactNumber || e.mobile],
        ["Shift", e.shiftTypeName],
      ]
        .filter(([, v]) => v)
        .map(([k, v]) => `• ${k}: ${v}`);
      return { reply: `${who(e)}:\n${lines.join("\n")}` };
    }
    default:
      return null;
  }
};
