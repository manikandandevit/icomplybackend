import { db } from "../../core/db/pool.js";

/** One row per establishment (table is created on first use). */
let ready = null;
const ensureTable = () => {
  if (!ready) {
    ready = db
      .query(`
        CREATE TABLE IF NOT EXISTS public.ca_payroll_settings (
          id                       SERIAL PRIMARY KEY,
          company_id               INTEGER NOT NULL,
          establishment_id         INTEGER NOT NULL,
          monthly_start_day        INTEGER NOT NULL,
          monthly_run_day          INTEGER NOT NULL,
          bi_weekly_periods        JSONB NOT NULL DEFAULT '[]'::jsonb,
          updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          UNIQUE (company_id, establishment_id)
        );
        ALTER TABLE public.ca_payroll_settings ADD COLUMN IF NOT EXISTS bi_weekly_periods JSONB NOT NULL DEFAULT '[]'::jsonb;
        ALTER TABLE public.ca_payroll_settings DROP COLUMN IF EXISTS bi_weekly_start_day;
        ALTER TABLE public.ca_payroll_settings DROP COLUMN IF EXISTS bi_weekly_end_day;
        ALTER TABLE public.ca_payroll_settings DROP COLUMN IF EXISTS bi_weekly_run_day;
        ALTER TABLE public.ca_payroll_settings DROP COLUMN IF EXISTS bi_weekly_start_date;
        ALTER TABLE public.ca_payroll_settings DROP COLUMN IF EXISTS bi_weekly_end_date;
        ALTER TABLE public.ca_payroll_settings DROP COLUMN IF EXISTS bi_weekly_run_after_days;
      `)
      .catch((error) => {
        ready = null;
        throw error;
      });
  }
  return ready;
};

const map = (r) => ({
  establishmentId: String(r.establishment_id),
  monthlyStartDay: Number(r.monthly_start_day),
  monthlyRunDay: Number(r.monthly_run_day),
  biWeeklyPeriods: Array.isArray(r.bi_weekly_periods) ? r.bi_weekly_periods : [],
});

export const caPayrollSettingsRepository = {
  async get(companyId, establishmentId) {
    await ensureTable();
    const { rows } = await db.query(
      `SELECT establishment_id, monthly_start_day, monthly_run_day, bi_weekly_periods
       FROM public.ca_payroll_settings WHERE company_id = $1 AND establishment_id = $2 LIMIT 1`,
      [companyId, establishmentId],
    );
    return rows[0] ? map(rows[0]) : null;
  },

  async save(companyId, establishmentId, v) {
    await ensureTable();
    const { rows } = await db.query(
      `INSERT INTO public.ca_payroll_settings
         (company_id, establishment_id, monthly_start_day, monthly_run_day, bi_weekly_periods)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       ON CONFLICT (company_id, establishment_id) DO UPDATE SET
         monthly_start_day = EXCLUDED.monthly_start_day,
         monthly_run_day = EXCLUDED.monthly_run_day,
         bi_weekly_periods = EXCLUDED.bi_weekly_periods,
         updated_at = NOW()
       RETURNING establishment_id, monthly_start_day, monthly_run_day, bi_weekly_periods`,
      [companyId, establishmentId, v.monthlyStartDay, v.monthlyRunDay, JSON.stringify(v.biWeeklyPeriods)],
    );
    return map(rows[0]);
  },

  /** The establishment must belong to this company. */
  async establishmentBelongs(companyId, establishmentId) {
    const { rows } = await db.query(
      `SELECT 1 FROM public.ca_establishments
       WHERE id = $2 AND (created_by_company_id = $1
          OR created_by_company_id IN (SELECT id FROM public.ca_companies WHERE created_by_company_id = $1))
       LIMIT 1`,
      [companyId, establishmentId],
    );
    return rows.length > 0;
  },
};
