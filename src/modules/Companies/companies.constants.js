export const FREE_TRIAL_DAYS = 15;
export const STANDARD_PRICE_PER_USER = 99;

export const companiesAlterSql = `
ALTER TABLE public.companies ADD COLUMN IF NOT EXISTS password_hash TEXT;
ALTER TABLE public.companies ADD COLUMN IF NOT EXISTS billing_country_id INTEGER;
ALTER TABLE public.companies ADD COLUMN IF NOT EXISTS billing_currency_code TEXT;
ALTER TABLE public.companies ADD COLUMN IF NOT EXISTS billing_currency_symbol TEXT;
ALTER TABLE public.companies ADD COLUMN IF NOT EXISTS country_users JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE public.companies ADD COLUMN IF NOT EXISTS onboard_amount NUMERIC(14, 2);
ALTER TABLE public.companies ALTER COLUMN monthly_value TYPE NUMERIC(14, 2);
ALTER TABLE public.companies ADD COLUMN IF NOT EXISTS address_country_id INTEGER;
ALTER TABLE public.companies ADD COLUMN IF NOT EXISTS trial_started_at TIMESTAMPTZ;
ALTER TABLE public.companies ADD COLUMN IF NOT EXISTS expiry_date TIMESTAMPTZ;
`;

export const companiesTableSql = `
CREATE TABLE IF NOT EXISTS public.companies (
  id SERIAL PRIMARY KEY,
  legal_name TEXT NOT NULL,
  trade_name TEXT,
  pan TEXT NOT NULL,
  gstin TEXT,
  countries JSONB NOT NULL DEFAULT '[]'::jsonb,
  uen TEXT,
  ssm TEXT,
  dbd TEXT,
  street TEXT,
  city TEXT,
  state TEXT,
  pin TEXT,
  contact_name TEXT,
  email TEXT NOT NULL,
  mobile TEXT,
  password_hash TEXT,
  logo_url TEXT,
  initials TEXT,
  accent TEXT NOT NULL DEFAULT '#0c2340',
  status TEXT NOT NULL DEFAULT 'Inactive',
  plan TEXT NOT NULL DEFAULT 'Free Trial',
  users INTEGER NOT NULL DEFAULT 0,
  establishments INTEGER NOT NULL DEFAULT 1,
  monthly_value INTEGER,
  trial_days_left INTEGER,
  trial_started_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
`;

export const initialsFrom = (legalName, tradeName) => {
  const source = String(tradeName || legalName || "").trim();

  if (!source) {
    return "CO";
  }

  const parts = source.split(/\s+/).filter(Boolean);

  if (parts.length === 1) {
    return parts[0].slice(0, 2).toUpperCase();
  }

  return `${parts[0][0]}${parts[1][0]}`.toUpperCase();
};

export const STANDARD_PLAN_DAYS = 30;

/** Most days Super Admin can extend a free trial by, in one go. */
export const MAX_TRIAL_EXTENSION_DAYS = 365;

export const companyExpiryDate = (row) => {
  // A free trial extended by Super Admin keeps its own expiry date.
  if (row.plan !== "Standard" && row.expiry_date) {
    const fixed = new Date(row.expiry_date);
    if (!Number.isNaN(fixed.getTime())) return fixed;
  }
  const start = row.trial_started_at || row.created_at;
  if (!start) return null;
  const startMs = new Date(start).getTime();
  if (Number.isNaN(startMs)) return null;
  const durationDays = row.plan === "Standard" ? STANDARD_PLAN_DAYS : FREE_TRIAL_DAYS;
  return new Date(startMs + durationDays * 24 * 60 * 60 * 1000);
};

export const isCompanyExpired = (row) => {
  const expiry = companyExpiryDate(row);
  if (!expiry) return false;
  return Date.now() > expiry.getTime();
};

export const trialDaysRemaining = (row) => {
  const expiry = companyExpiryDate(row);
  if (!expiry) return null;
  const elapsedMs = expiry.getTime() - Date.now();
  return Math.max(0, Math.ceil(elapsedMs / (24 * 60 * 60 * 1000)));
};

export const isFreeTrialExpired = (row) => {
  return isCompanyExpired(row);
};

export const mapCompany = (row) => {
  const expired = isCompanyExpired(row);
  const status = row.status === "Active" && expired ? "Inactive" : row.status;
  const expiry = companyExpiryDate(row);

  return {
    id: String(row.id),
    name: row.trade_name || row.legal_name,
    legalName: row.legal_name,
    tradeName: row.trade_name,
    users: row.users,
    plan: row.plan === "Standard" ? "Standard" : "Free Trial",
    initials: row.initials || "CO",
    accent: row.accent || "#0c2340",
    city: row.city || "",
    state: row.state || "",
    establishments: row.establishments,
    monthlyValue: row.monthly_value == null ? null : Number(row.monthly_value),
    status,
    createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
    expiryDate: expiry ? expiry.toISOString() : null,
    isExpired: expired,
    trialDaysLeft: trialDaysRemaining(row),
    trialStartedAt: row.trial_started_at ? new Date(row.trial_started_at).toISOString() : null,
    pan: row.pan,
    gstin: row.gstin || "",
    email: row.email,
    mobile: row.mobile || "",
    contactName: row.contact_name || "",
    street: row.street || "",
    pin: row.pin || "",
    addressCountryId: row.address_country_id ? String(row.address_country_id) : "",
    countries: Array.isArray(row.countries) ? row.countries.map((item) => String(item)) : [],
    countryUsers:
      row.country_users && typeof row.country_users === "object" && !Array.isArray(row.country_users)
        ? Object.fromEntries(
            Object.entries(row.country_users).map(([id, count]) => [String(id), Number(count) || 0]),
          )
        : {},
    billingCountryId: row.billing_country_id ? String(row.billing_country_id) : "",
    billingCurrencyCode: row.billing_currency_code || "",
    billingCurrencySymbol: row.billing_currency_symbol || "",
    onboardAmount: row.onboard_amount == null ? null : Number(row.onboard_amount),
    uen: row.uen || "",
    ssm: row.ssm || "",
    dbd: row.dbd || "",
    logoUrl: row.logo_url
      ? `/companies/${row.id}/logo?v=${encodeURIComponent(String(row.logo_url).split("/").pop().split(".")[0])}`
      : null,
  };
};
