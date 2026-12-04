/**
 * One-time setup for the new features (Extend trial, 2FA, Additional Field, Audit Log).
 * Uses the same DATABASE_URL as the backend, so the tables land in the DB the server really uses.
 * Safe to run again: everything is IF NOT EXISTS.
 *
 *   node scripts/createNewTables.js
 */
import { db } from "../src/core/db/pool.js";

const SQL = `
-- 1. Free Trial "Extend trial"
ALTER TABLE public.companies ADD COLUMN IF NOT EXISTS expiry_date TIMESTAMPTZ;

-- 2. Two-Factor Authentication
ALTER TABLE public."super_Admin" ADD COLUMN IF NOT EXISTS two_factor_secret TEXT;
ALTER TABLE public."super_Admin" ADD COLUMN IF NOT EXISTS two_factor_enabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public."super_Admin" ADD COLUMN IF NOT EXISTS two_factor_enabled_at TIMESTAMPTZ;
ALTER TABLE public.companies ADD COLUMN IF NOT EXISTS two_factor_secret TEXT;
ALTER TABLE public.companies ADD COLUMN IF NOT EXISTS two_factor_enabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.companies ADD COLUMN IF NOT EXISTS two_factor_enabled_at TIMESTAMPTZ;
ALTER TABLE public.ca_users ADD COLUMN IF NOT EXISTS two_factor_secret TEXT;
ALTER TABLE public.ca_users ADD COLUMN IF NOT EXISTS two_factor_enabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.ca_users ADD COLUMN IF NOT EXISTS two_factor_enabled_at TIMESTAMPTZ;
ALTER TABLE public.ca_employees ADD COLUMN IF NOT EXISTS two_factor_secret TEXT;
ALTER TABLE public.ca_employees ADD COLUMN IF NOT EXISTS two_factor_enabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE public.ca_employees ADD COLUMN IF NOT EXISTS two_factor_enabled_at TIMESTAMPTZ;

-- 3. Additional Field + employee answers
CREATE TABLE IF NOT EXISTS public.ca_additional_fields (
  id               SERIAL PRIMARY KEY,
  company_id       INTEGER NOT NULL,
  establishment_id INTEGER,
  label            TEXT NOT NULL,
  help_text        TEXT,
  field_type       TEXT NOT NULL CHECK (field_type IN
                     ('text','textarea','number','date','yes_no','checkbox','single_choice','multi_choice')),
  options          JSONB NOT NULL DEFAULT '[]'::jsonb,
  is_required      BOOLEAN NOT NULL DEFAULT FALSE,
  sort_order       INTEGER NOT NULL DEFAULT 0,
  status           TEXT NOT NULL DEFAULT 'Active' CHECK (status IN ('Active','Inactive')),
  created_by       TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ca_additional_fields_company_est
  ON public.ca_additional_fields (company_id, establishment_id, status);
CREATE TABLE IF NOT EXISTS public.ca_additional_field_answers (
  id          SERIAL PRIMARY KEY,
  field_id    INTEGER NOT NULL REFERENCES public.ca_additional_fields(id) ON DELETE CASCADE,
  employee_id INTEGER NOT NULL,
  company_id  INTEGER NOT NULL,
  value       JSONB,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (field_id, employee_id)
);
CREATE INDEX IF NOT EXISTS idx_ca_additional_answers_employee
  ON public.ca_additional_field_answers (employee_id);

-- 4. Audit Log
CREATE TABLE IF NOT EXISTS public.ca_audit_logs (
  id                 BIGSERIAL PRIMARY KEY,
  company_id         INTEGER NOT NULL,
  establishment_id   INTEGER,
  establishment_name TEXT,
  actor_type         TEXT NOT NULL,
  actor_id           TEXT,
  actor_name         TEXT,
  actor_email        TEXT,
  action             TEXT NOT NULL,
  module             TEXT,
  description        TEXT,
  method             TEXT,
  path               TEXT,
  status_code        INTEGER,
  ip_address         TEXT,
  user_agent         TEXT,
  device             TEXT,
  browser            TEXT,
  os                 TEXT,
  location           TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ca_audit_logs_company_time
  ON public.ca_audit_logs (company_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ca_audit_logs_company_est_time
  ON public.ca_audit_logs (company_id, establishment_id, created_at DESC);
`;

try {
  const host = (() => {
    try {
      return new URL(process.env.DATABASE_URL || "").host || "(DATABASE_URL not set)";
    } catch {
      return "(DATABASE_URL not readable)";
    }
  })();
  console.log(`Database: ${host}`);
  await db.query(SQL);
  const { rows } = await db.query(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name IN ('ca_additional_fields','ca_additional_field_answers','ca_audit_logs')
     ORDER BY table_name`,
  );
  console.log("Done. Tables present:", rows.map((r) => r.table_name).join(", "));
} catch (error) {
  console.error("Failed:", error.message);
  process.exitCode = 1;
} finally {
  await db.end();
}
