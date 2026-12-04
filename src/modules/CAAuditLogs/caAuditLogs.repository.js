import { db } from "../../core/db/pool.js";
import { ensureAuditTable } from "../../core/audit/auditLog.js";

const ACTOR_TYPES = new Set(["company_admin", "ca_user", "employee"]);

const toInt = (v) => {
  const n = Number.parseInt(String(v ?? ""), 10);
  return Number.isInteger(n) && n > 0 ? n : null;
};

/**
 * Rows + the acting employee (for older rows saved without an establishment, and for designation).
 * EST_ID / EST_NAME = establishment of the log, else the acting employee's current establishment.
 */
const FROM = `
  FROM public.ca_audit_logs l
  LEFT JOIN public.ca_employees ae
         ON l.actor_type = 'employee' AND ae.id::text = l.actor_id AND ae.created_by_company_id = l.company_id
  LEFT JOIN public.companies c
         ON c.id = l.company_id`;
const EST_ID = "COALESCE(l.establishment_id, ae.establishment_id)";
const EST_NAME = "COALESCE(NULLIF(l.establishment_name, ''), NULLIF(ae.establishment_name, ''))";

/** WHERE clause + params from the page filters (always scoped to one company). */
const buildWhere = (companyId, f = {}) => {
  const params = [companyId];
  const where = ["l.company_id = $1"];
  const add = (sql, value) => {
    params.push(value);
    where.push(sql.replace("?", `$${params.length}`));
  };
  if (f.establishmentId === "none") where.push(`${EST_ID} IS NULL`);
  else if (toInt(f.establishmentId)) {
    // Match by id, or by name for rows that only saved the name.
    params.push(toInt(f.establishmentId));
    const p = `$${params.length}`;
    where.push(
      `(${EST_ID} = ${p} OR (${EST_ID} IS NULL AND lower(${EST_NAME}) = (SELECT lower(name) FROM public.ca_establishments WHERE id = ${p})))`,
    );
  }
  if (ACTOR_TYPES.has(f.actorType)) add("l.actor_type = ?", f.actorType);
  // Designation of the employee who did the action.
  if (toInt(f.designationId)) {
    add(
      `ae.designation_id::text = ?::text`,
      String(toInt(f.designationId)),
    );
  }
  if (f.module) add("l.module = ?", String(f.module));
  if (f.action) add("l.action = ?", String(f.action));
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(f.from || ""))) add("l.created_at >= ?::date", f.from);
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(f.to || ""))) add("l.created_at < (?::date + INTERVAL '1 day')", f.to);
  const q = String(f.search || "").trim();
  if (q) {
    params.push(`%${q.replace(/[%_\\]/g, (m) => `\\${m}`)}%`);
    const p = `$${params.length}`;
    where.push(
      `(l.actor_name ILIKE ${p} OR l.actor_email ILIKE ${p} OR ae.name ILIKE ${p}
        OR (l.actor_type = 'company_admin' AND (c.contact_name ILIKE ${p} OR c.trade_name ILIKE ${p} OR c.legal_name ILIKE ${p}))
        OR l.description ILIKE ${p} OR l.details->>'summary' ILIKE ${p}
        OR l.ip_address ILIKE ${p} OR l.location ILIKE ${p} OR l.establishment_name ILIKE ${p})`,
    );
  }
  return { sql: where.join(" AND "), params };
};

const mapRow = (r) => ({
  id: String(r.id),
  createdAt: r.created_at,
  establishmentId: r.establishment_id != null ? String(r.establishment_id) : null,
  establishmentName: r.establishment_name || "",
  actorType: r.actor_type,
  actorName: r.actor_name || "",
  actorEmail: r.actor_email || "",
  action: r.action,
  module: r.module || "",
  description: r.description || "",
  ipAddress: r.ip_address || "",
  device: r.device || "",
  browser: r.browser || "",
  os: r.os || "",
  location: r.location || "",
  method: r.method || "",
  path: r.path || "",
  statusCode: r.status_code ?? null,
  userAgent: r.user_agent || "",
  details: r.details ?? null,
  latitude: r.latitude != null ? Number(r.latitude) : null,
  longitude: r.longitude != null ? Number(r.longitude) : null,
  locationAccuracy: r.location_accuracy != null ? Number(r.location_accuracy) : null,
  locationSource: r.location_source || "",
});

export const caAuditLogsRepository = {
  async list(companyId, filters, { page, pageSize }) {
    await ensureAuditTable();
    const { sql, params } = buildWhere(companyId, filters);
    const offset = (page - 1) * pageSize;
    const [rows, count] = await Promise.all([
      db.query(
        `SELECT l.id, l.created_at, ${EST_ID} AS establishment_id,
                -- Company admin always shows 'All Establishment'; users/employees show their establishment.
                CASE WHEN l.actor_type = 'company_admin'
                     THEN 'All Establishment'
                     ELSE COALESCE(${EST_NAME}, one_est.name) END AS establishment_name,
                l.actor_type,
                -- Company admin: show the person's name (company contact), not the email
                CASE WHEN l.actor_type = 'company_admin'
                     THEN COALESCE(NULLIF(c.contact_name, ''), NULLIF(l.actor_name, 'Company Admin'), c.trade_name, c.legal_name, l.actor_name)
                     ELSE l.actor_name END AS actor_name,
                l.actor_email,
                l.action, l.module, l.description, l.ip_address, l.device, l.browser, l.os, l.location,
                l.method, l.path, l.status_code, l.user_agent, l.details,
                l.latitude, l.longitude, l.location_accuracy, l.location_source
         ${FROM}
         LEFT JOIN LATERAL (
           -- The company's establishments (owned directly or through its CA companies),
           -- shown for company-level rows: one name, or "A, B +N".
           SELECT CASE
                    WHEN COUNT(*) = 0 THEN NULL
                    WHEN COUNT(*) <= 2 THEN string_agg(e.name, ', ' ORDER BY e.name)
                    ELSE (array_agg(e.name ORDER BY e.name))[1] || ', ' || (array_agg(e.name ORDER BY e.name))[2]
                         || ' +' || (COUNT(*) - 2)
                  END AS name
           FROM public.ca_establishments e
           WHERE e.created_by_company_id = l.company_id
              OR e.created_by_company_id IN (SELECT id FROM public.ca_companies WHERE created_by_company_id = l.company_id)
         ) one_est ON TRUE
         WHERE ${sql}
         ORDER BY l.created_at DESC, l.id DESC
         LIMIT ${pageSize} OFFSET ${offset}`,
        params,
      ),
      db.query(`SELECT COUNT(*)::int AS total ${FROM} WHERE ${sql}`, params),
    ]);
    return { items: rows.rows.map(mapRow), total: count.rows[0]?.total ?? 0 };
  },

  /** Filter dropdown values that actually exist for this company. */
  async options(companyId) {
    await ensureAuditTable();
    const [modules, actions] = await Promise.all([
      db.query(`SELECT DISTINCT module FROM public.ca_audit_logs WHERE company_id = $1 AND module IS NOT NULL ORDER BY module`, [companyId]),
      db.query(`SELECT DISTINCT action FROM public.ca_audit_logs WHERE company_id = $1 ORDER BY action`, [companyId]),
    ]);
    return { modules: modules.rows.map((r) => r.module), actions: actions.rows.map((r) => r.action) };
  },
};
