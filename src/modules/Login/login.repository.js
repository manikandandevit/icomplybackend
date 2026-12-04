import { db } from "../../core/db/pool.js";

let photoColumnReady = null;

/** Account tables that carry two_factor_secret / two_factor_enabled / two_factor_enabled_at. */
const TWO_FACTOR_TABLES = {
  superadmin: { name: 'public."super_Admin"', email: '"Email"' },
  company: { name: "public.companies", email: "email" },
  ca_user: { name: "public.ca_users", email: "email" },
  employee: { name: "public.ca_employees", email: "email" },
};

/**
 * Columns that newer features read during sign-in (free-trial expiry, 2FA).
 * Added here too, so sign-in works on any database even if the manual SQL was not run there.
 */
let loginColumnsReady = null;
const ensureLoginColumns = () => {
  if (!loginColumnsReady) {
    const twoFactor = Object.values(TWO_FACTOR_TABLES).map(
      ({ name }) => `
      ALTER TABLE ${name} ADD COLUMN IF NOT EXISTS two_factor_secret TEXT;
      ALTER TABLE ${name} ADD COLUMN IF NOT EXISTS two_factor_enabled BOOLEAN NOT NULL DEFAULT FALSE;
      ALTER TABLE ${name} ADD COLUMN IF NOT EXISTS two_factor_enabled_at TIMESTAMPTZ;`,
    );
    loginColumnsReady = db
      .query(`ALTER TABLE public.companies ADD COLUMN IF NOT EXISTS expiry_date TIMESTAMPTZ;${twoFactor.join("")}`)
      .catch((error) => {
        console.error("[login] could not add sign-in columns:", error?.message || error);
        loginColumnsReady = null;
      });
  }
  return loginColumnsReady;
};

/** Employee photo version column (also created by CAEmployees). */
const ensurePhotoColumn = () => {
  if (!photoColumnReady) {
    photoColumnReady = db
      .query(`ALTER TABLE public.ca_employees ADD COLUMN IF NOT EXISTS photo_version TEXT`)
      .catch(() => {
        photoColumnReady = null;
      });
  }
  return photoColumnReady;
};

export const loginRepository = {
  async findSuperAdminByEmail(email) {
    const { rows } = await db.query(
      `
      SELECT id, "User_Name", "Email", "Password", "Image_Url", "Role"
      FROM public."super_Admin"
      WHERE lower("Email") = lower($1)
      LIMIT 1
      `,
      [email],
    );

    return rows[0] ?? null;
  },

  async findSuperAdminById(id) {
    const { rows } = await db.query(
      `
      SELECT id, "User_Name", "Email", "Image_Url", "Role"
      FROM public."super_Admin"
      WHERE id = $1
      LIMIT 1
      `,
      [id],
    );

    return rows[0] ?? null;
  },

  async updateSuperAdminImage(id, imageUrl) {
    const { rows } = await db.query(
      `
      UPDATE public."super_Admin"
      SET "Image_Url" = $1
      WHERE id = $2
      RETURNING id, "User_Name", "Email", "Image_Url", "Role"
      `,
      [imageUrl, id],
    );

    return rows[0] ?? null;
  },

  async findCompanyByEmail(email) {
    await ensureLoginColumns();
    const { rows } = await db.query(
      `
      SELECT
        id, legal_name, trade_name, email, password_hash, status, logo_url,
        plan, trial_days_left, trial_started_at, expiry_date, created_at
      FROM public.companies
      WHERE lower(email) = lower($1)
      LIMIT 1
      `,
      [email],
    );

    return rows[0] ?? null;
  },

  async findCompanyById(id) {
    await ensureLoginColumns();
    const { rows } = await db.query(
      `
      SELECT
        id, legal_name, trade_name, email, status, logo_url,
        plan, trial_days_left, trial_started_at, expiry_date, created_at
      FROM public.companies
      WHERE id = $1
      LIMIT 1
      `,
      [id],
    );

    return rows[0] ?? null;
  },

  async markCompanyInactive(id) {
    await db.query(
      `
      UPDATE public.companies
      SET status = 'Inactive', trial_days_left = 0
      WHERE id = $1
      `,
      [id],
    );
  },

  async updateCompanyPassword(id, passwordHash) {
    await db.query(
      `
      UPDATE public.companies
      SET password_hash = $1, updated_at = NOW()
      WHERE id = $2
      `,
      [passwordHash, id],
    );
  },

  /** 2FA state of one account. Table names come from this fixed map only. */
  async getTwoFactor(kind, id) {
    await ensureLoginColumns();
    const table = TWO_FACTOR_TABLES[kind];
    if (!table) return null;
    const { rows } = await db.query(
      `SELECT two_factor_secret AS secret, two_factor_enabled AS enabled, ${table.email} AS email
       FROM ${table.name} WHERE id = $1 LIMIT 1`,
      [id],
    );
    return rows[0] ?? null;
  },

  async saveTwoFactor(kind, id, { secret, enabled }) {
    await ensureLoginColumns();
    const table = TWO_FACTOR_TABLES[kind];
    if (!table) return;
    await db.query(
      `UPDATE ${table.name}
       SET two_factor_secret = $2,
           two_factor_enabled = $3,
           two_factor_enabled_at = CASE WHEN $3 THEN NOW() ELSE NULL END
       WHERE id = $1`,
      [id, secret, Boolean(enabled)],
    );
  },

  /** Stored bcrypt hash for the signed-in account (change password). */
  async findPasswordHash(kind, id) {
    const sql = {
      superadmin: `SELECT "Password" AS hash FROM public."super_Admin" WHERE id = $1 LIMIT 1`,
      company: `SELECT password_hash AS hash FROM public.companies WHERE id = $1 LIMIT 1`,
      ca_user: `SELECT password_hash AS hash FROM public.ca_users WHERE id = $1 LIMIT 1`,
      employee: `SELECT password_hash AS hash FROM public.ca_employees WHERE id = $1 LIMIT 1`,
    }[kind];
    if (!sql) return null;
    const { rows } = await db.query(sql, [id]);
    return rows[0] ? { hash: rows[0].hash || "" } : null;
  },

  async updateSuperAdminPassword(id, passwordHash) {
    await db.query(
      `
      UPDATE public."super_Admin"
      SET "Password" = $1
      WHERE id = $2
      `,
      [passwordHash, id],
    );
  },

  async findCAUserByEmail(email) {
    const { rows } = await db.query(
      `
      SELECT
        id, name, email, role, designation_id, company_access, status, password_hash, created_by_company_id, must_reset_password
      FROM public.ca_users
      WHERE lower(email) = lower($1)
      ORDER BY id DESC
      LIMIT 1
      `,
      [email],
    );

    const row = rows[0];
    if (!row) {
      return null;
    }

    return {
      id: String(row.id),
      name: row.name,
      email: row.email,
      role: row.role,
      designationId: row.designation_id != null ? String(row.designation_id) : "",
      companyAccess: row.company_access || "All Companies",
      status: row.status === "Inactive" ? "Inactive" : "Active",
      passwordHash: row.password_hash,
      createdByCompanyId: row.created_by_company_id != null ? String(row.created_by_company_id) : "",
      mustResetPassword: row.must_reset_password !== false,
    };
  },

  async findCAUserById(id) {
    const { rows } = await db.query(
      `
      SELECT
        id, name, email, role, designation_id, company_access, status, created_by_company_id, must_reset_password
      FROM public.ca_users
      WHERE id = $1
      LIMIT 1
      `,
      [id],
    );

    const row = rows[0];
    if (!row) {
      return null;
    }

    return {
      id: String(row.id),
      name: row.name,
      email: row.email,
      role: row.role,
      designationId: row.designation_id != null ? String(row.designation_id) : "",
      companyAccess: row.company_access || "All Companies",
      status: row.status === "Inactive" ? "Inactive" : "Active",
      createdByCompanyId: row.created_by_company_id != null ? String(row.created_by_company_id) : "",
      mustResetPassword: row.must_reset_password !== false,
    };
  },

  async updateCAUserPassword(id, passwordHash) {
    const { rows } = await db.query(
      `
      UPDATE public.ca_users
      SET password_hash = $1, must_reset_password = FALSE, updated_at = NOW()
      WHERE id = $2
      RETURNING id, name, email, role, designation_id, company_access, status, created_by_company_id, must_reset_password
      `,
      [passwordHash, id],
    );

    const row = rows[0];
    if (!row) return null;
    return {
      id: String(row.id),
      name: row.name,
      email: row.email,
      role: row.role,
      designationId: row.designation_id != null ? String(row.designation_id) : "",
      companyAccess: row.company_access || "All Companies",
      status: row.status === "Inactive" ? "Inactive" : "Active",
      createdByCompanyId: row.created_by_company_id != null ? String(row.created_by_company_id) : "",
      mustResetPassword: false,
    };
  },

  async findEmployeeByEmail(email) {
    await ensurePhotoColumn();
    const { rows } = await db.query(
      `
      SELECT
        e.id, e.name, e.email, e.status, e.password_hash, e.must_reset_password,
        e.created_by_company_id, e.company_id, e.company_name, e.company_source,
        e.department_id, e.department_name, e.designation_id, e.designation_name,
        e.establishment_id, e.establishment_name,
        e.photo_version,
        COALESCE(NULLIF(TRIM(e.details->>'countryId'), ''), est.country_id::text) AS country_id,
        COALESCE(NULLIF(TRIM(est.country_name), ''), '') AS country_name
      FROM public.ca_employees e
      LEFT JOIN public.ca_establishments est ON est.id = e.establishment_id
      WHERE lower(e.email) = lower($1)
      ORDER BY e.id DESC
      LIMIT 1
      `,
      [email],
    );

    return rows[0] ?? null;
  },

  async findEmployeeById(id) {
    await ensurePhotoColumn();
    const { rows } = await db.query(
      `
      SELECT
        e.id, e.name, e.email, e.status, e.password_hash, e.must_reset_password,
        e.created_by_company_id, e.company_id, e.company_name, e.company_source,
        e.department_name, e.designation_id, e.designation_name,
        e.establishment_id, e.establishment_name,
        e.photo_version,
        COALESCE(NULLIF(TRIM(e.details->>'countryId'), ''), est.country_id::text) AS country_id,
        COALESCE(NULLIF(TRIM(est.country_name), ''), '') AS country_name
      FROM public.ca_employees e
      LEFT JOIN public.ca_establishments est ON est.id = e.establishment_id
      WHERE e.id = $1
      LIMIT 1
      `,
      [id],
    );

    return rows[0] ?? null;
  },

  async updateEmployeePassword(id, passwordHash) {
    const { rows } = await db.query(
      `
      UPDATE public.ca_employees
      SET
        password_hash = $2,
        must_reset_password = FALSE,
        updated_at = NOW()
      WHERE id = $1
      RETURNING id, name, email, status, must_reset_password,
        created_by_company_id, company_id, company_name, company_source,
        department_name, designation_id, designation_name,
        establishment_id, establishment_name
      `,
      [id, passwordHash],
    );

    return rows[0] ?? null;
  },
};
