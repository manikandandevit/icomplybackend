export const caPayrollRunsTableSql = `
  CREATE TABLE IF NOT EXISTS public.ca_payroll_runs (
    id BIGSERIAL PRIMARY KEY,
    establishment_id BIGINT NOT NULL,
    establishment_name TEXT,
    run_month TEXT NOT NULL,
    run_year TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'Processed',
    created_by_company_id BIGINT NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
  );

  -- Pay frequency + pay period (old rows stay Monthly, whole month).
  ALTER TABLE public.ca_payroll_runs ADD COLUMN IF NOT EXISTS pay_frequency TEXT NOT NULL DEFAULT 'Monthly';
  ALTER TABLE public.ca_payroll_runs ADD COLUMN IF NOT EXISTS period_start DATE;
  ALTER TABLE public.ca_payroll_runs ADD COLUMN IF NOT EXISTS period_end DATE;
  ALTER TABLE public.ca_payroll_runs ADD COLUMN IF NOT EXISTS period_label TEXT;
`;

/** "2026-12-01" from a DATE column (pg Date) or string. */
export const isoDate = (v) => {
  if (!v) return null;
  if (v instanceof Date) {
    return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, "0")}-${String(v.getDate()).padStart(2, "0")}`;
  }
  return String(v).slice(0, 10);
};

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** "2026-12-01" → "01 Dec". */
const shortDay = (iso) => {
  const [, m, d] = String(iso || "").split("-").map(Number);
  return m && d ? `${String(d).padStart(2, "0")} ${SHORT_MONTHS[m - 1]}` : "";
};

/**
 * "December 2026", or for a Bi-Weekly run "December 2026 · Period 1 (01 Dec – 14 Dec)".
 */
export const runPeriodTitle = (month, year, payFrequency, periodLabel, periodStart, periodEnd) => {
  if (payFrequency !== "Bi-Weekly") return `${month} ${year}`;
  const range = periodStart && periodEnd ? ` (${shortDay(periodStart)} – ${shortDay(periodEnd)})` : "";
  return `${month} ${year}${periodLabel ? ` · ${periodLabel}` : ""}${range}`;
};

export const caPayslipsTableSql = `
  CREATE TABLE IF NOT EXISTS public.ca_payslips (
    id BIGSERIAL PRIMARY KEY,
    run_id BIGINT NOT NULL,
    employee_id BIGINT NOT NULL,
    employee_name TEXT,
    employee_code TEXT,
    gross_pay NUMERIC NOT NULL DEFAULT 0,
    net_pay NUMERIC NOT NULL DEFAULT 0,
    deductions NUMERIC NOT NULL DEFAULT 0,
    ctc NUMERIC NOT NULL DEFAULT 0,
    breakdown JSONB,
    status TEXT NOT NULL DEFAULT 'Generated',
    created_by_company_id BIGINT NOT NULL,
    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
  );

  ALTER TABLE public.ca_payslips ADD COLUMN IF NOT EXISTS employee_code TEXT;
  ALTER TABLE public.ca_payslips ADD COLUMN IF NOT EXISTS ctc NUMERIC DEFAULT 0;
  ALTER TABLE public.ca_payslips ADD COLUMN IF NOT EXISTS breakdown JSONB;
`;

export const mapPayrollRun = (row) => ({
  id: String(row.id),
  establishmentId: row.establishment_id ? String(row.establishment_id) : null,
  establishmentName: row.establishment_name,
  month: row.run_month,
  year: row.run_year,
  status: row.status,
  challanUrl: row.challan_url || null,
  epfChallanUrl: row.epf_challan_url || row.challan_url || null,
  esicChallanUrl: row.esic_challan_url || null,
  ptChallanUrl: row.pt_challan_url || null,
  lwfChallanUrl: row.lwf_challan_url || null,
  runBy: row.run_by || "Company Admin",
  payFrequency: row.pay_frequency || "Monthly",
  periodStart: isoDate(row.period_start),
  periodEnd: isoDate(row.period_end),
  periodLabel: row.period_label || "",
  createdAt: row.created_at,
});

export const mapPayslip = (row) => ({
  id: String(row.id),
  runId: String(row.run_id),
  employeeId: String(row.employee_id),
  employeeName: row.employee_name,
  employeeCode: row.employee_code || "",
  grossPay: Number(row.gross_pay) || 0,
  netPay: Number(row.net_pay) || 0,
  deductions: Number(row.deductions) || 0,
  ctc: Number(row.ctc) || 0,
  breakdown: row.breakdown || {},
  status: row.status,
  createdAt: row.created_at,
});
