import { db } from "../../core/db/pool.js";

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

/** "December", "2026" → ["2026-12-01", "2026-12-31"]. */
const monthRange = (month, year) => {
  const name = String(month || "").trim().toLowerCase();
  // "December" or "Dec"
  const index = name.length >= 3 ? MONTHS.findIndex((m) => m.startsWith(name.slice(0, 3))) : -1;
  const y = Number(year);
  if (index < 0 || !y) return null;
  const mm = String(index + 1).padStart(2, "0");
  const last = new Date(y, index + 1, 0).getDate();
  return [`${y}-${mm}-01`, `${y}-${mm}-${String(last).padStart(2, "0")}`];
};

const ymd = (v) => {
  if (!v) return "";
  if (v instanceof Date) {
    return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, "0")}-${String(v.getDate()).padStart(2, "0")}`;
  }
  return String(v).slice(0, 10);
};

/**
 * Pending requests that hold up one month's payroll for an establishment:
 * leave, OT, attendance regularization and leave revoke requests.
 * (Moved here from the removed Payroll Autopilot module; used by the AI chat.)
 */
export const pendingDetails = async (companyId, establishmentId, month, year) => {
  const range = monthRange(month, year);
  if (!range) return [];
  const params = [Number(companyId), Number(establishmentId), range[0], range[1]];
  const query = (table, type, dateCols, where) =>
    db
      .query(
        `SELECT r.id, r.employee_name, r.employee_code, ${dateCols},
                m.id AS manager_id, m.name AS manager_name
           FROM public.${table} r
           LEFT JOIN public.ca_employees e ON e.id = r.employee_id
           LEFT JOIN public.ca_employees m
             ON (e.details->>'reportingToId') ~ '^[0-9]+$' AND m.id = CAST(e.details->>'reportingToId' AS INTEGER)
          WHERE r.created_by_company_id = $1 AND r.establishment_id = $2 AND ${where}
          ORDER BY 4, r.employee_name`,
        params,
      )
      .catch((error) => {
        console.error(`Payroll pending ${type} query failed`, error?.message || error);
        return { rows: [] };
      });
  const fmt = (rows) =>
    rows.map((r) => ({
      id: String(r.id),
      employeeName: r.employee_name,
      employeeCode: r.employee_code || "",
      date: ymd(r.from_date),
      toDate: ymd(r.to_date),
      managerId: r.manager_id ? String(r.manager_id) : null,
      managerName: r.manager_name || "",
    }));
  const [leave, ot, reg, revoke] = await Promise.all([
    query("ca_leave_requests", "leave", "r.start_date AS from_date, r.end_date AS to_date",
      "r.status = 'Pending' AND r.start_date <= $4 AND r.end_date >= $3"),
    query("ca_ot_requests", "ot", "r.date AS from_date, NULL::date AS to_date",
      "r.status = 'Pending' AND r.date >= $3 AND r.date <= $4"),
    query("ca_attendance", "regularization", "r.date AS from_date, NULL::date AS to_date",
      "r.regularization_status = 'Pending' AND r.date >= $3 AND r.date <= $4"),
    query("ca_leave_revokes", "revoke", "r.start_date AS from_date, r.end_date AS to_date",
      "r.status = 'Pending' AND r.start_date <= $4 AND r.end_date >= $3"),
  ]);
  return [
    { type: "leave", label: "Leave Requests", items: fmt(leave.rows) },
    { type: "ot", label: "OT Requests", items: fmt(ot.rows) },
    { type: "regularization", label: "Attendance Regularization", items: fmt(reg.rows) },
    { type: "revoke", label: "Leave Revoke Requests", items: fmt(revoke.rows) },
  ];
};
