import { db } from "../../core/db/pool.js";
import { mapField } from "./caAdditionalFields.constants.js";

const FIELD_COLUMNS = `id, company_id, establishment_id, label, help_text, field_type, options,
  is_required, sort_order, status, created_at, updated_at`;

/** Tables are created on first use, so every database has them. */
let tablesReady = null;
const ensureTables = () => {
  if (!tablesReady) {
    tablesReady = db
      .query(`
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
      `)
      .catch((error) => {
        tablesReady = null;
        throw error;
      });
  }
  return tablesReady;
};

export const parseRowId = (id) => {
  const n = Number.parseInt(String(id ?? ""), 10);
  return Number.isInteger(n) && n > 0 ? n : null;
};

export const caAdditionalFieldsRepository = {
  /** Admin list. establishmentId: undefined = all rows, "all" = company-wide rows only, id = that establishment. */
  async list(companyId, { establishmentId } = {}) {
    await ensureTables();
    const params = [companyId];
    let where = "f.company_id = $1";
    if (establishmentId === "all") {
      where += " AND f.establishment_id IS NULL";
    } else if (establishmentId) {
      params.push(parseRowId(establishmentId));
      where += ` AND f.establishment_id = $${params.length}`;
    }
    const { rows } = await db.query(
      `SELECT ${FIELD_COLUMNS.split(",").map((c) => `f.${c.trim()}`).join(", ")},
              (SELECT COUNT(*) FROM public.ca_additional_field_answers a WHERE a.field_id = f.id) AS answer_count
       FROM public.ca_additional_fields f
       WHERE ${where}
       ORDER BY f.sort_order ASC, f.id ASC`,
      params,
    );
    return rows.map(mapField);
  },

  /** Field count per establishment (null key = company-wide). */
  async countsByEstablishment(companyId) {
    await ensureTables();
    const { rows } = await db.query(
      `SELECT establishment_id, COUNT(*)::int AS total
       FROM public.ca_additional_fields WHERE company_id = $1 GROUP BY establishment_id`,
      [companyId],
    );
    return Object.fromEntries(rows.map((r) => [r.establishment_id == null ? "all" : String(r.establishment_id), r.total]));
  },

  async findById(id, companyId) {
    await ensureTables();
    const { rows } = await db.query(
      `SELECT ${FIELD_COLUMNS} FROM public.ca_additional_fields WHERE id = $1 AND company_id = $2 LIMIT 1`,
      [parseRowId(id), companyId],
    );
    return rows[0] ? mapField(rows[0]) : null;
  },

  async create(companyId, value, actorName) {
    await ensureTables();
    const { rows } = await db.query(
      `INSERT INTO public.ca_additional_fields
         (company_id, establishment_id, label, help_text, field_type, options, is_required, sort_order, status, created_by)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10)
       RETURNING ${FIELD_COLUMNS}`,
      [
        companyId,
        value.establishmentId ? parseRowId(value.establishmentId) : null,
        value.label,
        value.helpText || null,
        value.fieldType,
        JSON.stringify(value.options || []),
        value.isRequired,
        value.sortOrder,
        value.status,
        actorName || null,
      ],
    );
    return mapField(rows[0]);
  },

  async update(id, companyId, value) {
    await ensureTables();
    const { rows } = await db.query(
      `UPDATE public.ca_additional_fields
       SET establishment_id = $3, label = $4, help_text = $5, field_type = $6, options = $7::jsonb,
           is_required = $8, sort_order = $9, status = $10, updated_at = NOW()
       WHERE id = $1 AND company_id = $2
       RETURNING ${FIELD_COLUMNS}`,
      [
        parseRowId(id),
        companyId,
        value.establishmentId ? parseRowId(value.establishmentId) : null,
        value.label,
        value.helpText || null,
        value.fieldType,
        JSON.stringify(value.options || []),
        value.isRequired,
        value.sortOrder,
        value.status,
      ],
    );
    return rows[0] ? mapField(rows[0]) : null;
  },

  async setStatus(id, companyId, status) {
    await ensureTables();
    const { rows } = await db.query(
      `UPDATE public.ca_additional_fields SET status = $3, updated_at = NOW()
       WHERE id = $1 AND company_id = $2 RETURNING ${FIELD_COLUMNS}`,
      [parseRowId(id), companyId, status],
    );
    return rows[0] ? mapField(rows[0]) : null;
  },

  /** Deleting a field also deletes its answers (ON DELETE CASCADE). */
  async remove(id, companyId) {
    await ensureTables();
    const { rowCount } = await db.query(
      `DELETE FROM public.ca_additional_fields WHERE id = $1 AND company_id = $2`,
      [parseRowId(id), companyId],
    );
    return rowCount > 0;
  },

  /** The employee's establishment, only if the employee belongs to this company. */
  async employeeScope(employeeId, companyId) {
    await ensureTables();
    const { rows } = await db.query(
      `SELECT id, establishment_id FROM public.ca_employees WHERE id = $1 AND created_by_company_id = $2 LIMIT 1`,
      [parseRowId(employeeId), companyId],
    );
    return rows[0] ? { id: String(rows[0].id), establishmentId: rows[0].establishment_id != null ? String(rows[0].establishment_id) : null } : null;
  },

  /** Active fields an employee should answer: company-wide + their establishment. */
  async listForEmployee(companyId, establishmentId) {
    await ensureTables();
    const { rows } = await db.query(
      `SELECT ${FIELD_COLUMNS} FROM public.ca_additional_fields
       WHERE company_id = $1 AND status = 'Active'
         AND (establishment_id IS NULL OR establishment_id = $2)
       ORDER BY sort_order ASC, id ASC`,
      [companyId, parseRowId(establishmentId)],
    );
    return rows.map(mapField);
  },

  async answersForEmployee(employeeId) {
    await ensureTables();
    const { rows } = await db.query(
      `SELECT field_id, value, updated_at FROM public.ca_additional_field_answers WHERE employee_id = $1`,
      [parseRowId(employeeId)],
    );
    return Object.fromEntries(rows.map((r) => [String(r.field_id), { value: r.value, updatedAt: r.updated_at }]));
  },

  /** Save all answers in one transaction. value null = remove the answer. */
  async saveAnswers(companyId, employeeId, answers) {
    await ensureTables();
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      for (const { fieldId, value } of answers) {
        if (value === null) {
          await client.query(
            `DELETE FROM public.ca_additional_field_answers WHERE field_id = $1 AND employee_id = $2`,
            [parseRowId(fieldId), parseRowId(employeeId)],
          );
        } else {
          await client.query(
            `INSERT INTO public.ca_additional_field_answers (field_id, employee_id, company_id, value)
             VALUES ($1, $2, $3, $4::jsonb)
             ON CONFLICT (field_id, employee_id)
             DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
            [parseRowId(fieldId), parseRowId(employeeId), companyId, JSON.stringify(value)],
          );
        }
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  },

  /** Admin: who answered what for one field. */
  async responses(fieldId, companyId) {
    await ensureTables();
    const { rows } = await db.query(
      `SELECT a.value, a.updated_at, e.id AS employee_id, e.name, e.employee_code, e.establishment_name
       FROM public.ca_additional_field_answers a
       JOIN public.ca_additional_fields f ON f.id = a.field_id AND f.company_id = $2
       LEFT JOIN public.ca_employees e ON e.id = a.employee_id
       WHERE a.field_id = $1
       ORDER BY e.name ASC NULLS LAST`,
      [parseRowId(fieldId), companyId],
    );
    return rows.map((r) => ({
      employeeId: r.employee_id != null ? String(r.employee_id) : "",
      employeeName: r.name || "",
      employeeCode: r.employee_code || "",
      establishmentName: r.establishment_name || "",
      value: r.value,
      updatedAt: r.updated_at,
    }));
  },
};
