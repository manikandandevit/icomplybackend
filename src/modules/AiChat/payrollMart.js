import { db } from "../../core/db/pool.js";
import { withBreakdownNames } from "../CAPayrollRuns/caPayrollRuns.service.js";
import { currencyForCountryName } from "../Pricing/pricing.constants.js";

/**
 * Payroll data mart for the AI Assistant.
 *  analytics.payroll_monthly           1 row = company x establishment x month (totals)
 *  analytics.payroll_component_monthly 1 row = ... x component (earning / deduction / employer)
 * Rows are rebuilt from ca_payroll_runs + ca_payslips whenever a run is new or re-run.
 */

export const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

let ready = null;
const ensureTables = () => {
  if (!ready) {
    ready = db
      .query(`
        CREATE SCHEMA IF NOT EXISTS analytics;
        CREATE TABLE IF NOT EXISTS analytics.payroll_monthly (
          company_id INTEGER NOT NULL,
          establishment_id INTEGER NOT NULL,
          establishment_name TEXT,
          country TEXT,
          currency_code TEXT,
          currency_symbol TEXT,
          period DATE NOT NULL,
          run_id BIGINT NOT NULL,
          run_by TEXT,
          run_at TIMESTAMPTZ,
          employees INTEGER NOT NULL DEFAULT 0,
          gross_total NUMERIC(16, 2) NOT NULL DEFAULT 0,
          deductions_total NUMERIC(16, 2) NOT NULL DEFAULT 0,
          net_total NUMERIC(16, 2) NOT NULL DEFAULT 0,
          ctc_total NUMERIC(16, 2) NOT NULL DEFAULT 0,
          employer_total NUMERIC(16, 2) NOT NULL DEFAULT 0,
          ot_total NUMERIC(16, 2) NOT NULL DEFAULT 0,
          lop_total NUMERIC(16, 2) NOT NULL DEFAULT 0,
          has_breakdown BOOLEAN NOT NULL DEFAULT FALSE,
          refreshed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (company_id, establishment_id, period)
        );
        CREATE INDEX IF NOT EXISTS idx_payroll_monthly_period ON analytics.payroll_monthly (company_id, period);
        CREATE TABLE IF NOT EXISTS analytics.payroll_component_monthly (
          company_id INTEGER NOT NULL,
          establishment_id INTEGER NOT NULL,
          period DATE NOT NULL,
          component_type TEXT NOT NULL,
          component_name TEXT NOT NULL,
          amount NUMERIC(16, 2) NOT NULL DEFAULT 0,
          employee_count INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (company_id, establishment_id, period, component_type, component_name)
        );
        CREATE TABLE IF NOT EXISTS analytics.payroll_run_log (
          run_id BIGINT PRIMARY KEY,
          company_id INTEGER NOT NULL,
          establishment_id INTEGER NOT NULL,
          period DATE NOT NULL,
          run_at TIMESTAMPTZ,
          run_by TEXT,
          employees INTEGER NOT NULL DEFAULT 0,
          net_total NUMERIC(16, 2) NOT NULL DEFAULT 0,
          logged_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_payroll_run_log ON analytics.payroll_run_log (company_id, establishment_id, period);
      `)
      .then(() =>
        db
          .query(`ALTER TABLE public.ca_payroll_runs ADD COLUMN IF NOT EXISTS run_by TEXT`)
          .catch(() => {}),
      )
      .catch((error) => {
        ready = null;
        throw error;
      });
  }
  return ready;
};

const monthIndex = (name) => MONTHS.findIndex((m) => m.toLowerCase() === String(name || "").trim().toLowerCase());
export const periodOf = (month, year) => {
  const i = monthIndex(month);
  return i < 0 || !/^\d{4}$/.test(String(year || "").trim()) ? null : `${String(year).trim()}-${String(i + 1).padStart(2, "0")}-01`;
};
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const round2 = (v) => Math.round(v * 100) / 100;

/** The run each establishment + month uses: latest run that has breakdowns, else the latest run. */
const chosenRuns = async (companyId) => {
  const { rows } = await db
    .query(
    `SELECT * FROM (
       SELECT DISTINCT ON (r.establishment_id, r.run_year, LOWER(r.run_month))
              r.id, r.establishment_id, r.establishment_name, r.run_month, r.run_year, r.created_at,
              COALESCE(r.run_by, '') AS run_by
         FROM public.ca_payroll_runs r
        WHERE r.created_by_company_id = $1
        ORDER BY r.establishment_id, r.run_year, LOWER(r.run_month),
                 EXISTS (SELECT 1 FROM public.ca_payslips p WHERE p.run_id = r.id AND p.breakdown IS NOT NULL) DESC,
                 r.created_at DESC, r.id DESC
     ) t`,
    [Number(companyId)],
    )
    .catch(() => ({ rows: [] }));
  return rows;
};

const establishmentInfo = async (establishmentIds) => {
  if (!establishmentIds.length) return {};
  const { rows } = await db.query(
    `SELECT id, name, country_name FROM public.ca_establishments WHERE id = ANY($1::int[])`,
    [establishmentIds.map(Number)],
  );
  return Object.fromEntries(rows.map((r) => [String(r.id), r]));
};

/** Rebuilds one establishment-month from its payroll run. */
const refreshRun = async (companyId, run, est) => {
  const period = periodOf(run.run_month, run.run_year);
  if (!period) return;
  const { rows: slips } = await db.query(
    `SELECT gross_pay, net_pay, deductions, ctc, breakdown FROM public.ca_payslips WHERE run_id = $1`,
    [run.id],
  );

  // Resolve component names once for every key used in this run.
  const allEarnings = {};
  const allDeductions = {};
  slips.forEach((s) => {
    const bd = s.breakdown || {};
    Object.keys(bd.earnings || {}).forEach((k) => (allEarnings[k] = {}));
    Object.keys(bd.deductions || {}).forEach((k) => (allDeductions[k] = {}));
  });
  const named = await withBreakdownNames(companyId, { earnings: allEarnings, deductions: allDeductions }).catch(() => ({}));
  const nameOf = (group, key, fallback) => named?.[group]?.[key]?.name || fallback;

  const components = new Map();
  const add = (type, name, amount) => {
    if (!amount) return;
    const key = `${type}|${name}`;
    const cur = components.get(key) || { type, name, amount: 0, employees: 0 };
    cur.amount += amount;
    cur.employees += 1;
    components.set(key, cur);
  };

  let gross = 0, deductions = 0, net = 0, ctc = 0, employer = 0, ot = 0, lop = 0, withBreakdown = 0;
  slips.forEach((s) => {
    gross += num(s.gross_pay);
    deductions += num(s.deductions);
    net += num(s.net_pay);
    ctc += num(s.ctc);
    const bd = s.breakdown;
    if (!bd || typeof bd !== "object") return;
    withBreakdown += 1;
    Object.entries(bd.earnings || {}).forEach(([key, info]) => {
      const amount = num(info?.earnedAmount ?? info?.amount);
      if (key.startsWith("stat_er_")) {
        employer += amount;
        add("employer", nameOf("earnings", key, "Employer contribution"), amount);
      } else {
        add("earning", nameOf("earnings", key, "Earning"), amount);
      }
    });
    Object.entries(bd.deductions || {}).forEach(([key, info]) => {
      add("deduction", nameOf("deductions", key, "Deduction"), num(info?.amount));
    });
    const otPay = num(bd.otPayAmount);
    if (otPay) {
      ot += otPay;
      add("earning", "Overtime", otPay);
    }
    lop += num(bd.lopDeductionAmount);
  });

  const country = est?.country_name || "";
  const currency = currencyForCountryName(country) || { code: "", symbol: "" };
  const client = await db.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      `INSERT INTO analytics.payroll_monthly
         (company_id, establishment_id, establishment_name, country, currency_code, currency_symbol, period,
          run_id, run_by, run_at, employees, gross_total, deductions_total, net_total, ctc_total,
          employer_total, ot_total, lop_total, has_breakdown, refreshed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,NOW())
       ON CONFLICT (company_id, establishment_id, period) DO UPDATE SET
         establishment_name = EXCLUDED.establishment_name, country = EXCLUDED.country,
         currency_code = EXCLUDED.currency_code, currency_symbol = EXCLUDED.currency_symbol,
         run_id = EXCLUDED.run_id, run_by = EXCLUDED.run_by, run_at = EXCLUDED.run_at,
         employees = EXCLUDED.employees, gross_total = EXCLUDED.gross_total,
         deductions_total = EXCLUDED.deductions_total, net_total = EXCLUDED.net_total,
         ctc_total = EXCLUDED.ctc_total, employer_total = EXCLUDED.employer_total,
         ot_total = EXCLUDED.ot_total, lop_total = EXCLUDED.lop_total,
         has_breakdown = EXCLUDED.has_breakdown, refreshed_at = NOW()`,
      [
        Number(companyId), Number(run.establishment_id), est?.name || run.establishment_name || "", country,
        currency.code, currency.symbol, period, run.id, run.run_by || null, run.created_at,
        slips.length, round2(gross), round2(deductions), round2(net), round2(ctc),
        round2(employer), round2(ot), round2(lop), withBreakdown > 0,
      ],
    );
    await client.query(
      `DELETE FROM analytics.payroll_component_monthly WHERE company_id = $1 AND establishment_id = $2 AND period = $3`,
      [Number(companyId), Number(run.establishment_id), period],
    );
    for (const c of components.values()) {
      await client.query(
        `INSERT INTO analytics.payroll_component_monthly
           (company_id, establishment_id, period, component_type, component_name, amount, employee_count)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (company_id, establishment_id, period, component_type, component_name)
         DO UPDATE SET amount = analytics.payroll_component_monthly.amount + EXCLUDED.amount,
                       employee_count = analytics.payroll_component_monthly.employee_count + EXCLUDED.employee_count`,
        [Number(companyId), Number(run.establishment_id), period, c.type, c.name, round2(c.amount), c.employees],
      );
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
};

/**
 * Brings the company's mart up to date: new or re-run payrolls are rebuilt,
 * months whose run was removed are dropped. Cheap when nothing changed.
 */
export const syncPayrollMart = async (companyId) => {
  await ensureTables();
  // Every run is logged once (re-runs delete the old run row, so this keeps run history).
  await db
    .query(
      `INSERT INTO analytics.payroll_run_log (run_id, company_id, establishment_id, period, run_at, run_by, employees, net_total)
       SELECT r.id, r.created_by_company_id, r.establishment_id,
              TO_DATE(r.run_month || ' ' || r.run_year, 'FMMonth YYYY'),
              r.created_at, r.run_by,
              (SELECT COUNT(*) FROM public.ca_payslips p WHERE p.run_id = r.id),
              (SELECT COALESCE(SUM(p.net_pay), 0) FROM public.ca_payslips p WHERE p.run_id = r.id)
         FROM public.ca_payroll_runs r
        WHERE r.created_by_company_id = $1
          AND r.run_month ~* '^(january|february|march|april|may|june|july|august|september|october|november|december)$'
          AND r.run_year ~ '^[0-9]{4}$'
       ON CONFLICT (run_id) DO NOTHING`,
      [Number(companyId)],
    )
    .catch((error) => console.error("[AI mart] run log failed", error?.message || error));
  const runs = await chosenRuns(companyId);
  const { rows: existing } = await db.query(
    `SELECT establishment_id, period, run_id FROM analytics.payroll_monthly WHERE company_id = $1`,
    [Number(companyId)],
  );
  const have = new Map(existing.map((r) => [`${r.establishment_id}|${String(r.period instanceof Date ? ymd(r.period) : r.period).slice(0, 10)}`, String(r.run_id)]));
  const wanted = new Set();
  const stale = [];
  runs.forEach((run) => {
    const period = periodOf(run.run_month, run.run_year);
    if (!period) return;
    const key = `${run.establishment_id}|${period}`;
    wanted.add(key);
    if (have.get(key) !== String(run.id)) stale.push(run);
  });

  if (stale.length) {
    const ests = await establishmentInfo([...new Set(stale.map((r) => String(r.establishment_id)))]);
    for (const run of stale) {
      try {
        await refreshRun(companyId, run, ests[String(run.establishment_id)]);
      } catch (error) {
        console.error("[AI mart] refresh failed", run.id, error?.message || error);
      }
    }
  }

  const removed = [...have.keys()].filter((k) => !wanted.has(k));
  for (const key of removed) {
    const [establishmentId, period] = key.split("|");
    await db.query(
      `DELETE FROM analytics.payroll_monthly WHERE company_id = $1 AND establishment_id = $2 AND period = $3`,
      [Number(companyId), Number(establishmentId), period],
    );
    await db.query(
      `DELETE FROM analytics.payroll_component_monthly WHERE company_id = $1 AND establishment_id = $2 AND period = $3`,
      [Number(companyId), Number(establishmentId), period],
    );
  }
};

export const ymd = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** Mart rows for the given establishments and period range (inclusive, YYYY-MM-01). */
export const martRows = async (companyId, establishmentIds, from, to) => {
  const { rows } = await db.query(
    `SELECT * FROM analytics.payroll_monthly
      WHERE company_id = $1 AND establishment_id = ANY($2::int[]) AND period BETWEEN $3 AND $4
      ORDER BY period, establishment_name`,
    [Number(companyId), establishmentIds.map(Number), from, to],
  );
  return rows;
};

export const martComponents = async (companyId, establishmentIds, from, to, type) => {
  const { rows } = await db.query(
    `SELECT component_name, SUM(amount)::numeric AS amount
       FROM analytics.payroll_component_monthly
      WHERE company_id = $1 AND establishment_id = ANY($2::int[]) AND period BETWEEN $3 AND $4
        AND component_type = $5
      GROUP BY component_name
      ORDER BY SUM(amount) DESC`,
    [Number(companyId), establishmentIds.map(Number), from, to, type],
  );
  return rows;
};

/** Latest run before a period for one establishment (for "not run yet" answers). */
export const lastRunBefore = async (companyId, establishmentId, period) => {
  const { rows } = await db.query(
    `SELECT * FROM analytics.payroll_monthly
      WHERE company_id = $1 AND establishment_id = $2 AND period < $3
      ORDER BY period DESC LIMIT 1`,
    [Number(companyId), Number(establishmentId), period],
  );
  return rows[0] || null;
};

/** Logged payroll runs (oldest first) for establishments in a period range. */
export const runLog = async (companyId, establishmentIds, from, to) => {
  await ensureTables();
  const { rows } = await db.query(
    // Company owner runs (old rows saved the company name / "Company Admin") show as "Admin".
    `SELECT l.run_id, l.company_id, l.establishment_id, l.period, l.run_at, l.employees, l.net_total,
            CASE
              WHEN COALESCE(TRIM(l.run_by), '') = '' THEN 'Admin'
              WHEN LOWER(TRIM(l.run_by)) IN ('company admin', LOWER(TRIM(COALESCE(c.legal_name, ''))), LOWER(TRIM(COALESCE(c.trade_name, '')))) THEN 'Admin'
              ELSE l.run_by
            END AS run_by,
            NULLIF(TRIM(l.run_by), '') AS run_by_raw,
            e.name AS establishment_name
       FROM analytics.payroll_run_log l
       LEFT JOIN public.ca_establishments e ON e.id = l.establishment_id
       LEFT JOIN public.companies c ON c.id = l.company_id
      WHERE l.company_id = $1 AND l.establishment_id = ANY($2::int[]) AND l.period BETWEEN $3 AND $4
      ORDER BY l.establishment_id, l.period, l.run_at, l.run_id`,
    [Number(companyId), establishmentIds.map(Number), from, to],
  );
  return rows;
};
