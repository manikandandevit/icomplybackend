import { db } from "../../core/db/pool.js";
import { caPayrollRunsTableSql, caPayslipsTableSql, isoDate, mapPayrollRun, mapPayslip } from "./caPayrollRuns.constants.js";

const mapEmployeePayslip = (row) => ({
  ...mapPayslip(row),
  runMonth: row.run_month,
  runYear: row.run_year,
  establishmentName: row.establishment_name || "",
  runCreatedAt: row.run_created_at,
  payFrequency: row.pay_frequency || "Monthly",
  periodLabel: row.period_label || "",
  periodStart: isoDate(row.period_start),
  periodEnd: isoDate(row.period_end),
});

let ready = null;

const ensureTable = () => {
  if (!ready) {
    ready = (async () => {
      await db.query(caPayrollRunsTableSql);
      await db.query(caPayslipsTableSql);
    })();
  }
  return ready;
};

export const caPayrollRunsRepository = {
  /** One run: Monthly = one per month; Bi-Weekly = one per period (its start date). */
  async getRun(companyId, establishmentId, month, year, payFrequency = "Monthly", periodStart = null) {
    await ensureTable();
    const { rows } = await db.query(
      `SELECT * FROM public.ca_payroll_runs
       WHERE created_by_company_id = $1 AND establishment_id = $2 AND run_month = $3 AND run_year = $4
         AND COALESCE(pay_frequency, 'Monthly') = $5
         AND ($6::date IS NULL OR period_start = $6::date)
       ORDER BY id DESC LIMIT 1`,
      [companyId, establishmentId, month, year, payFrequency, periodStart || null]
    );
    return rows[0] ? mapPayrollRun(rows[0]) : null;
  },

  async getRunsByYear(companyId, establishmentId, year) {
    await ensureTable();
    await db.query(`ALTER TABLE public.ca_payroll_runs ADD COLUMN IF NOT EXISTS challan_url TEXT`); // ensure column exists
    const { rows } = await db.query(
      `SELECT * FROM public.ca_payroll_runs
       WHERE created_by_company_id = $1 AND establishment_id = $2 AND run_year = $3 ORDER BY id DESC`,
      [companyId, establishmentId, year]
    );
    return rows.map(mapPayrollRun);
  },

  async getRunById(companyId, runId) {
    await ensureTable();
    const { rows } = await db.query(
      `SELECT * FROM public.ca_payroll_runs
       WHERE created_by_company_id = $1 AND id = $2 LIMIT 1`,
      [companyId, runId]
    );
    return rows[0] ? mapPayrollRun(rows[0]) : null;
  },

  async upsertRun(companyId, establishmentId, establishmentName, month, year, runBy = "Company Admin", period = {}) {
    await ensureTable();
    await db.query(`ALTER TABLE public.ca_payroll_runs ADD COLUMN IF NOT EXISTS run_by TEXT`);
    const payFrequency = period.payFrequency === "Bi-Weekly" ? "Bi-Weekly" : "Monthly";
    const periodStart = period.periodStart || null;
    // Delete the existing run for the same establishment + month + year (+ Bi-Weekly period) and recreate
    const existing = await this.getRun(companyId, establishmentId, month, year, payFrequency, payFrequency === "Bi-Weekly" ? periodStart : null);
    if (existing) {
      await db.query(`DELETE FROM public.ca_payslips WHERE run_id = $1`, [existing.id]);
      await db.query(`DELETE FROM public.ca_payroll_runs WHERE id = $1`, [existing.id]);
    }
    const { rows } = await db.query(
      `INSERT INTO public.ca_payroll_runs
         (establishment_id, establishment_name, run_month, run_year, created_by_company_id, run_by, pay_frequency, period_start, period_end, period_label)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::date, $9::date, $10) RETURNING *`,
      [establishmentId, establishmentName, month, year, companyId, runBy, payFrequency, periodStart, period.periodEnd || null, period.periodLabel || null]
    );
    return mapPayrollRun(rows[0]);
  },

  async updateChallanUrl(companyId, runId, challanUrl, complianceType = "EPF") {
    await ensureTable();
    await db.query(`ALTER TABLE public.ca_payroll_runs ADD COLUMN IF NOT EXISTS challan_url TEXT`);
    await db.query(`ALTER TABLE public.ca_payroll_runs ADD COLUMN IF NOT EXISTS epf_challan_url TEXT`);
    await db.query(`ALTER TABLE public.ca_payroll_runs ADD COLUMN IF NOT EXISTS esic_challan_url TEXT`);
    await db.query(`ALTER TABLE public.ca_payroll_runs ADD COLUMN IF NOT EXISTS pt_challan_url TEXT`);
    await db.query(`ALTER TABLE public.ca_payroll_runs ADD COLUMN IF NOT EXISTS lwf_challan_url TEXT`);

    let col = "epf_challan_url";
    if (complianceType === "ESIC") col = "esic_challan_url";
    else if (complianceType === "PT" || complianceType === "Professional Tax") col = "pt_challan_url";
    else if (complianceType === "LWF") col = "lwf_challan_url";

    const { rows } = await db.query(
      `UPDATE public.ca_payroll_runs SET challan_url = $1, ${col} = $1 WHERE id = $2 AND created_by_company_id = $3 RETURNING *`,
      [challanUrl, runId, companyId]
    );
    return rows[0] ? mapPayrollRun(rows[0]) : null;
  },

  async createPayslip(companyId, runId, employeeId, employeeName, employeeCode, grossPay, netPay, deductions, ctc, breakdown) {
    await ensureTable();
    const { rows } = await db.query(
      `INSERT INTO public.ca_payslips (run_id, employee_id, employee_name, employee_code, gross_pay, net_pay, deductions, ctc, breakdown, created_by_company_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10) RETURNING *`,
      [runId, employeeId, employeeName, employeeCode, grossPay, netPay, deductions, ctc, JSON.stringify(breakdown || {}), companyId]
    );
    return mapPayslip(rows[0]);
  },

  async getPayslipsByRun(companyId, runId) {
    await ensureTable();
    const { rows } = await db.query(
      `SELECT * FROM public.ca_payslips
       WHERE created_by_company_id = $1 AND run_id = $2 ORDER BY id DESC`,
      [companyId, runId]
    );
    return rows.map(mapPayslip);
  },

  /** All payslips of one employee, with their run's month / year. */
  async getEmployeePayslips(companyId, employeeId) {
    await ensureTable();
    const { rows } = await db.query(
      `SELECT p.*, r.run_month, r.run_year, r.establishment_name, r.created_at AS run_created_at, r.pay_frequency, r.period_label, r.period_start, r.period_end
       FROM public.ca_payslips p
       JOIN public.ca_payroll_runs r ON r.id = p.run_id
       WHERE p.created_by_company_id = $1 AND p.employee_id = $2
       ORDER BY p.id DESC`,
      [companyId, employeeId]
    );
    return rows.map(mapEmployeePayslip);
  },

  /** One payslip, only if it belongs to this employee. */
  async getEmployeePayslipById(companyId, employeeId, payslipId) {
    await ensureTable();
    const id = Number.parseInt(String(payslipId ?? ""), 10);
    if (!Number.isInteger(id) || id <= 0) return null;
    const { rows } = await db.query(
      `SELECT p.*, r.run_month, r.run_year, r.establishment_name, r.created_at AS run_created_at, r.pay_frequency, r.period_label, r.period_start, r.period_end
       FROM public.ca_payslips p
       JOIN public.ca_payroll_runs r ON r.id = p.run_id
       WHERE p.created_by_company_id = $1 AND p.employee_id = $2 AND p.id = $3
       LIMIT 1`,
      [companyId, employeeId, id]
    );
    return rows[0] ? mapEmployeePayslip(rows[0]) : null;
  },
};
