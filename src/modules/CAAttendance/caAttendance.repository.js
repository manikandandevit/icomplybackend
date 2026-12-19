import { caEmployeesRepository } from "../CAEmployees/caEmployees.repository.js";
import { db } from "../../core/db/pool.js";
import { caAttendanceIndexSql, caAttendanceTableSql, mapCAAttendance } from "./caAttendance.constants.js";

let ready = null;

const ensureTable = () => {
  if (!ready) {
    ready = (async () => {
      await db.query(caAttendanceTableSql);
      for (const statement of caAttendanceIndexSql
        .split(";")
        .map((sql) => sql.trim())
        .filter(Boolean)) {
        await db.query(statement);
      }
    })();
  }
  return ready;
};

const selectColumns = `
  a.id,
  COALESCE(e.establishment_id, a.establishment_id) AS establishment_id,
  COALESCE(NULLIF(TRIM(e.establishment_name), ''), a.establishment_name) AS establishment_name,
  a.employee_id,
  COALESCE(NULLIF(TRIM(e.name), ''), a.employee_name) AS employee_name,
  COALESCE(NULLIF(TRIM(e.employee_code), ''), a.employee_code) AS employee_code,
  a.date, a.check_in, a.check_out, a.status, a.requested_check_in, a.requested_check_out,
  a.original_check_in, a.original_check_out,
  a.regularization_status, a.regularization_reason, a.regularization_reviewed_by, a.admin_reply,
  a.created_by_company_id, a.created_at, a.updated_at,
  COALESCE(NULLIF(TRIM(e.details->>'shiftStartTime'), ''), sm.start_time, '09:30') AS shift_start_time,
  COALESCE(NULLIF(TRIM(e.details->>'shiftEndTime'), ''), sm.end_time, '18:30') AS shift_end_time,
  COALESCE(e.ot_applicable, (e.details->>'otApplicable')::boolean, true) AS ot_applicable,
  NULLIF(TRIM(COALESCE(e.details->>'reportingToId', e.details->>'reporting_to_id', '')), '') AS reporting_to_id,
  COALESCE(NULLIF(TRIM(est.timezone), ''), NULLIF(TRIM(est.country_name), ''), est.country_id::text) AS est_timezone
`;

const fromJoined = `
  FROM public.ca_attendance a
  LEFT JOIN public.ca_employees e
    ON e.id = a.employee_id AND e.created_by_company_id = a.created_by_company_id
  LEFT JOIN public.ca_hr_masters sm
    ON sm.id = e.shift_type_id AND sm.master_type = 'shift-type'
  LEFT JOIN public.ca_establishments est
    ON est.id = COALESCE(e.establishment_id, a.establishment_id)
`;

const parseRowId = (id) => {
  const n = Number.parseInt(String(id ?? ""), 10);
  return Number.isInteger(n) && n > 0 ? n : null;
};

export const caAttendanceRepository = {
  /** Shift timings of one employee (employee details first, then the shift master).
   *  No default: null times mean "no shift assigned". */
  /** True when the employee has an approved leave (full or half day) on this date. */
  async hasApprovedLeaveOn(companyId, employeeId, date) {
    const cid = parseRowId(companyId);
    const eid = parseRowId(employeeId);
    if (!cid || !eid || !/^\d{4}-\d{2}-\d{2}$/.test(String(date || ""))) return false;
    try {
      const { rows } = await db.query(
        `SELECT 1 FROM public.ca_leave_requests
         WHERE created_by_company_id = $1 AND employee_id = $2 AND status = 'Approved'
           AND (
             (jsonb_typeof(leave_dates) = 'array' AND jsonb_array_length(leave_dates) > 0
               AND EXISTS (SELECT 1 FROM jsonb_array_elements(leave_dates) x WHERE x->>'date' = $3))
             OR ((leave_dates IS NULL OR jsonb_typeof(leave_dates) <> 'array' OR jsonb_array_length(leave_dates) = 0)
               AND $3::date BETWEEN start_date AND end_date)
           )
         LIMIT 1`,
        [cid, eid, date]
      );
      return rows.length > 0;
    } catch {
      return false;
    }
  },

  async shiftForEmployee(companyId, employeeId) {
    await ensureTable();
    const cid = parseRowId(companyId);
    const eid = parseRowId(employeeId);
    if (!cid || !eid) return null;
    const { rows } = await db.query(
      `
      SELECT
        COALESCE(NULLIF(TRIM(e.details->>'shiftStartTime'), ''), NULLIF(TRIM(sm.start_time::text), '')) AS shift_start_time,
        COALESCE(NULLIF(TRIM(e.details->>'shiftEndTime'), ''), NULLIF(TRIM(sm.end_time::text), '')) AS shift_end_time,
        COALESCE(NULLIF(TRIM(est.timezone), ''), NULLIF(TRIM(est.country_name), ''), est.country_id::text) AS est_timezone
      FROM public.ca_employees e
      LEFT JOIN public.ca_hr_masters sm
        ON sm.id = e.shift_type_id AND sm.master_type = 'shift-type'
      LEFT JOIN public.ca_establishments est
        ON est.id = e.establishment_id
      WHERE e.id = $1 AND e.created_by_company_id = $2
      LIMIT 1
      `,
      [eid, cid]
    );
    return rows[0] || null;
  },

  async list(companyId, filterOrEmployeeId = null) {
    await ensureTable();
    const cid = parseRowId(companyId);
    if (!cid) return [];

    let employeeId = null;
    let departmentId = null;
    let scope = "all";
    let date = null;
    let from = null;
    let to = null;

    if (filterOrEmployeeId && typeof filterOrEmployeeId === "object") {
      scope = filterOrEmployeeId.scope || "all";
      const isoOrNull = (v) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || "")) ? String(v) : null);
      date = isoOrNull(filterOrEmployeeId.date);
      from = isoOrNull(filterOrEmployeeId.from);
      to = isoOrNull(filterOrEmployeeId.to);
      employeeId = filterOrEmployeeId.employeeId;
      departmentId = filterOrEmployeeId.departmentId;
    } else if (filterOrEmployeeId != null) {
      employeeId = filterOrEmployeeId;
      scope = "self";
    }

    const empId = parseRowId(employeeId);
    const deptId = parseRowId(departmentId);

    let sql = `
      SELECT ${selectColumns}
      ${fromJoined}
      WHERE a.created_by_company_id = $1
    `;
    const params = [cid];

    if (scope === "self" && empId) {
      sql += " AND (a.employee_id = $2 OR NULLIF(TRIM(COALESCE(e.details->>'reportingToId', e.details->>'reporting_to_id', '')), '') = $2::text)";
      params.push(empId);
    } else if (empId) {
      params.push(empId);
      sql += ` AND a.employee_id = $${params.length}`;
    } else if (scope === "department" && deptId) {
      params.push(deptId);
      sql += ` AND e.department_id = $${params.length}`;
    }

    if (date) {
      params.push(date);
      sql += ` AND a.date = $${params.length}::date`;
    }
    if (from) {
      params.push(from);
      sql += ` AND a.date >= $${params.length}::date`;
    }
    if (to) {
      params.push(to);
      sql += ` AND a.date <= $${params.length}::date`;
    }

    sql += " ORDER BY a.date DESC, a.id DESC";
    const result = await db.query(sql, params);
    return result.rows.map(mapCAAttendance);
  },

  async getById(id, companyId) {
    await ensureTable();
    const rowId = parseRowId(id);
    const cid = parseRowId(companyId);
    if (!rowId || !cid) return null;
    const result = await db.query(
      `SELECT ${selectColumns} ${fromJoined} WHERE a.id = $1 AND a.created_by_company_id = $2`,
      [rowId, cid]
    );
    return mapCAAttendance(result.rows[0]);
  },

  async findByEmployeeDate(companyId, employeeId, date) {
    await ensureTable();
    const cid = parseRowId(companyId);
    const empId = parseRowId(employeeId);
    if (!cid || !empId || !date) return null;
    const result = await db.query(
      `SELECT ${selectColumns}
       ${fromJoined}
       WHERE a.created_by_company_id = $1 AND a.employee_id = $2 AND a.date = $3::date
       LIMIT 1`,
      [cid, empId, date]
    );
    return mapCAAttendance(result.rows[0]);
  },

  async insert(data) {
    await ensureTable();
    const result = await db.query(
      `INSERT INTO public.ca_attendance (
        establishment_id, establishment_name, employee_id, employee_name, employee_code,
        date, check_in, check_out, status, requested_check_in, requested_check_out,
        original_check_in, original_check_out,
        regularization_status, regularization_reason, regularization_reviewed_by, created_by_company_id
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
      RETURNING id`,
      [
        parseRowId(data.establishmentId),
        data.establishmentName,
        parseRowId(data.employeeId),
        data.employeeName,
        data.employeeCode,
        data.date,
        data.checkIn || null,
        data.checkOut || null,
        data.status || "Present",
        data.requestedCheckIn || null,
        data.requestedCheckOut || null,
        data.originalCheckIn || null,
        data.originalCheckOut || null,
        data.regularizationStatus || null,
        data.regularizationReason || null,
        data.regularizationReviewedBy || null,
        parseRowId(data.createdByCompanyId),
      ]
    );
    return this.getById(result.rows[0]?.id, data.createdByCompanyId);
  },

  async update(id, companyId, data) {
    await ensureTable();
    const updates = [];
    const values = [id, companyId];
    let idx = 3;

    if (data.checkIn !== undefined) {
      updates.push(`check_in = $${idx++}`);
      values.push(data.checkIn);
    }
    if (data.checkOut !== undefined) {
      updates.push(`check_out = $${idx++}`);
      values.push(data.checkOut);
    }
    if (data.requestedCheckIn !== undefined) {
      updates.push(`requested_check_in = $${idx++}`);
      values.push(data.requestedCheckIn);
    }
    if (data.requestedCheckOut !== undefined) {
      updates.push(`requested_check_out = $${idx++}`);
      values.push(data.requestedCheckOut);
    }
    if (data.originalCheckIn !== undefined) {
      updates.push(`original_check_in = $${idx++}`);
      values.push(data.originalCheckIn);
    }
    if (data.originalCheckOut !== undefined) {
      updates.push(`original_check_out = $${idx++}`);
      values.push(data.originalCheckOut);
    }
    if (data.status !== undefined) {
      updates.push(`status = $${idx++}`);
      values.push(data.status);
    }
    if (data.regularizationStatus !== undefined) {
      updates.push(`regularization_status = $${idx++}`);
      values.push(data.regularizationStatus);
    }
    if (data.regularizationReason !== undefined) {
      updates.push(`regularization_reason = $${idx++}`);
      values.push(data.regularizationReason);
    }
    if (data.regularizationReviewedBy !== undefined) {
      updates.push(`regularization_reviewed_by = $${idx++}`);
      values.push(data.regularizationReviewedBy);
    }
    if (data.adminReply !== undefined) {
      updates.push(`admin_reply = $${idx++}`);
      values.push(data.adminReply);
    }

    if (updates.length === 0) return this.getById(id, companyId);

    updates.push(`updated_at = NOW()`);

    const result = await db.query(
      `UPDATE public.ca_attendance 
       SET ${updates.join(', ')} 
       WHERE id = $1 AND created_by_company_id = $2
       RETURNING id`,
      values
    );
    return this.getById(result.rows[0]?.id, companyId);
  },

};
