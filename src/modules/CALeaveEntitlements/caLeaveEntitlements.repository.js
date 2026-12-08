import { db } from "../../core/db/pool.js";

/**
 * Leave Entitlement per establishment:
 *  - Common: leave types every "Common" employee gets.
 *  - Level: levels (Level 1, Level 2 ...) and the leave types of each level.
 * Tables are created on first use.
 */
let ready = null;
const ensureTables = () => {
  if (!ready) {
    ready = db
      .query(`
        CREATE TABLE IF NOT EXISTS public.ca_leave_levels (
          id               SERIAL PRIMARY KEY,
          company_id       INTEGER NOT NULL,
          establishment_id INTEGER NOT NULL,
          name             TEXT NOT NULL,
          created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE UNIQUE INDEX IF NOT EXISTS ca_leave_levels_name_uq
          ON public.ca_leave_levels (company_id, establishment_id, lower(name));

        CREATE TABLE IF NOT EXISTS public.ca_leave_entitlements (
          id               SERIAL PRIMARY KEY,
          company_id       INTEGER NOT NULL,
          establishment_id INTEGER NOT NULL,
          level_id         INTEGER REFERENCES public.ca_leave_levels(id) ON DELETE CASCADE,
          leave_type_id    INTEGER NOT NULL,
          created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE UNIQUE INDEX IF NOT EXISTS ca_leave_entitlements_uq
          ON public.ca_leave_entitlements (company_id, establishment_id, COALESCE(level_id, 0), leave_type_id);

        -- Employee Extra Leaves live in ca_hr_masters (owner_employee_id + extra_year).
        DO $$ BEGIN
          IF to_regclass('public.ca_hr_masters') IS NOT NULL THEN
            ALTER TABLE public.ca_hr_masters ADD COLUMN IF NOT EXISTS owner_employee_id INTEGER;
            ALTER TABLE public.ca_hr_masters ADD COLUMN IF NOT EXISTS extra_year INTEGER;
          END IF;
        END $$;
      `)
      .catch((error) => {
        ready = null;
        throw error;
      });
  }
  return ready;
};

/** "est:level" key (level 0 = Common). */
const keyOf = (establishmentId, levelId) => `${Number(establishmentId) || 0}:${Number(levelId) || 0}`;

export const caLeaveEntitlementsRepository = {
  /** Every Common / Level leave of the company: [{ establishmentId, levelId, leaveTypeId }]. */
  async listAll(companyId) {
    await ensureTables();
    const { rows } = await db.query(
      `SELECT establishment_id, level_id, leave_type_id FROM public.ca_leave_entitlements WHERE company_id = $1`,
      [companyId],
    );
    return rows.map((r) => ({
      establishmentId: String(r.establishment_id),
      levelId: r.level_id == null ? null : String(r.level_id),
      leaveTypeId: String(r.leave_type_id),
    }));
  },

  /**
   * Leave type checker for employees, from Employee Master → Leave Management:
   *  - "Common": only the establishment's Common leaves.
   *  - "Level" + a level: only that level's leaves.
   *  - Not set (or Level without a level): every leave type, as before.
   * Returns (employee, leaveTypeId) => boolean.
   */
  async allowedChecker(companyId) {
    const [rows, owners] = await Promise.all([this.listAll(companyId).catch(() => []), this.extraOwners(companyId).catch(() => new Map())]);
    const byKey = new Map();
    rows.forEach((r) => {
      const key = keyOf(r.establishmentId, r.levelId);
      if (!byKey.has(key)) byKey.set(key, new Set());
      byKey.get(key).add(r.leaveTypeId);
    });
    return (employee, leaveTypeId) => {
      // Employee Extra Leave: only its own employee, whatever the entitlement.
      const owner = owners.get(String(leaveTypeId));
      if (owner) return String(owner) === String(employee?.id ?? "");
      const d = employee?.details || {};
      const mode = String(d.leaveEntitlement || "").trim();
      const est = employee?.establishmentId ?? employee?.establishment_id;
      if (mode === "Common") return Boolean(byKey.get(keyOf(est, 0))?.has(String(leaveTypeId)));
      if ((mode === "Level" || mode === "Level Based") && String(d.leaveLevel || "").trim()) {
        return Boolean(byKey.get(keyOf(est, d.leaveLevel))?.has(String(leaveTypeId)));
      }
      return true;
    };
  },

  /** Extra Leave id → owner employee id, for the company. */
  async extraOwners(companyId) {
    await ensureTables();
    const { rows } = await db.query(
      `SELECT id, owner_employee_id FROM public.ca_hr_masters
        WHERE created_by_company_id = $1 AND master_type = 'leave-types' AND owner_employee_id IS NOT NULL`,
      [companyId],
    );
    return new Map(rows.map((r) => [String(r.id), String(r.owner_employee_id)]));
  },

  /** Employee Extra Leaves (newest year first). */
  async listExtra(companyId, employeeId) {
    await ensureTables();
    const { rows } = await db.query(
      `SELECT id, name, code, days, extra_year FROM public.ca_hr_masters
        WHERE created_by_company_id = $1 AND master_type = 'leave-types' AND owner_employee_id = $2
        ORDER BY extra_year DESC, lower(name)`,
      [companyId, employeeId],
    );
    return rows.map((r) => ({
      id: String(r.id),
      name: r.name || "",
      code: r.code || "",
      days: Number(r.days) || 0,
      year: Number(r.extra_year) || null,
    }));
  },

  async extraExists(companyId, employeeId, { name, code }) {
    await ensureTables();
    const { rows } = await db.query(
      `SELECT lower(name) = lower($3) AS same_name, lower(code) = lower($4) AS same_code
         FROM public.ca_hr_masters
        WHERE created_by_company_id = $1 AND master_type = 'leave-types' AND owner_employee_id = $2
          AND (lower(name) = lower($3) OR lower(code) = lower($4))
        LIMIT 1`,
      [companyId, employeeId, name, code],
    );
    if (!rows[0]) return null;
    return rows[0].same_name ? "name" : "code";
  },

  /**
   * Creates an Extra Leave as a leave type owned by the employee: paid, no carry forward,
   * no sandwich, no prorate, valid for `year` only.
   */
  async addExtra(companyId, employee, { name, code, days, year }) {
    await ensureTables();
    const paid = await db
      .query(
        `SELECT id FROM public.ca_hr_masters
          WHERE created_by_company_id = $1 AND master_type = 'leave-category' AND lower(name) LIKE 'paid%'
          ORDER BY id LIMIT 1`,
        [companyId],
      )
      .catch(() => ({ rows: [] }));
    const { rows } = await db.query(
      `INSERT INTO public.ca_hr_masters
         (master_type, name, code, days, related_id, country_id, country_name, establishment_id, establishment_name,
          carry_forward, sandwich, prorate, owner_employee_id, extra_year, created_by_company_id)
       VALUES ('leave-types', $1, $2, $3, $4, 'all', 'All', $5, $6, 'no', 'no', 'no', $7, $8, $9)
       RETURNING id`,
      [
        name,
        code,
        String(days),
        paid.rows[0]?.id ?? null,
        Number(employee.establishmentId) || null,
        employee.establishmentName || null,
        Number(employee.id),
        year,
        companyId,
      ],
    );
    return rows[0] ? String(rows[0].id) : null;
  },

  /** True when the Extra Leave has pending / approved leave requests. */
  async extraInUse(companyId, leaveTypeId) {
    const { rows } = await db
      .query(
        `SELECT 1 FROM public.ca_leave_requests
          WHERE created_by_company_id = $1 AND leave_type_id = $2 AND status IN ('Pending', 'Approved') LIMIT 1`,
        [companyId, leaveTypeId],
      )
      .catch(() => ({ rows: [] }));
    return rows.length > 0;
  },

  async removeExtra(companyId, employeeId, leaveTypeId) {
    await ensureTables();
    const { rowCount } = await db.query(
      `DELETE FROM public.ca_hr_masters
        WHERE id = $3 AND created_by_company_id = $1 AND master_type = 'leave-types' AND owner_employee_id = $2`,
      [companyId, employeeId, leaveTypeId],
    );
    return rowCount > 0;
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

  /**
   * Leave types for this establishment from Master → Leave Type:
   * the ones made for it, plus the ones made for "All" establishments (establishment_id NULL).
   */
  async leaveTypes(companyId, establishmentId) {
    await ensureTables();
    const { rows } = await db.query(
      `SELECT id, name, code, days
         FROM public.ca_hr_masters
        WHERE created_by_company_id = $1 AND master_type = 'leave-types'
          AND (establishment_id = $2 OR establishment_id IS NULL)
          AND owner_employee_id IS NULL
        ORDER BY lower(name)`,
      [companyId, establishmentId],
    );
    return rows.map((r) => ({ id: String(r.id), name: r.name || "", code: r.code || "", days: r.days ?? "" }));
  },

  /** Common leave type ids + levels with their leave type ids. */
  async get(companyId, establishmentId) {
    await ensureTables();
    const [levels, items] = await Promise.all([
      db.query(
        `SELECT id, name FROM public.ca_leave_levels
          WHERE company_id = $1 AND establishment_id = $2 ORDER BY id`,
        [companyId, establishmentId],
      ),
      db.query(
        `SELECT level_id, leave_type_id FROM public.ca_leave_entitlements
          WHERE company_id = $1 AND establishment_id = $2 ORDER BY id`,
        [companyId, establishmentId],
      ),
    ]);
    const idsFor = (levelId) =>
      items.rows
        .filter((r) => (levelId == null ? r.level_id == null : Number(r.level_id) === Number(levelId)))
        .map((r) => String(r.leave_type_id));
    return {
      common: idsFor(null),
      levels: levels.rows.map((l) => ({ id: String(l.id), name: l.name, leaveTypeIds: idsFor(l.id) })),
    };
  },

  async levelBelongs(companyId, establishmentId, levelId) {
    await ensureTables();
    const { rows } = await db.query(
      `SELECT 1 FROM public.ca_leave_levels WHERE id = $3 AND company_id = $1 AND establishment_id = $2 LIMIT 1`,
      [companyId, establishmentId, levelId],
    );
    return rows.length > 0;
  },

  async addLevel(companyId, establishmentId, name) {
    await ensureTables();
    const { rows } = await db.query(
      `INSERT INTO public.ca_leave_levels (company_id, establishment_id, name)
       VALUES ($1, $2, $3)
       ON CONFLICT DO NOTHING
       RETURNING id, name`,
      [companyId, establishmentId, name],
    );
    return rows[0] ? { id: String(rows[0].id), name: rows[0].name, leaveTypeIds: [] } : null;
  },

  /** Removes the level and (cascade) its leaves. */
  async removeLevel(companyId, establishmentId, levelId) {
    await ensureTables();
    const { rowCount } = await db.query(
      `DELETE FROM public.ca_leave_levels WHERE id = $3 AND company_id = $1 AND establishment_id = $2`,
      [companyId, establishmentId, levelId],
    );
    return rowCount > 0;
  },

  /** levelId null = Common. */
  async addLeave(companyId, establishmentId, levelId, leaveTypeId) {
    await ensureTables();
    await db.query(
      `INSERT INTO public.ca_leave_entitlements (company_id, establishment_id, level_id, leave_type_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT DO NOTHING`,
      [companyId, establishmentId, levelId, leaveTypeId],
    );
  },

  async removeLeave(companyId, establishmentId, levelId, leaveTypeId) {
    await ensureTables();
    await db.query(
      `DELETE FROM public.ca_leave_entitlements
        WHERE company_id = $1 AND establishment_id = $2 AND COALESCE(level_id, 0) = COALESCE($3::int, 0) AND leave_type_id = $4`,
      [companyId, establishmentId, levelId, leaveTypeId],
    );
  },
};
