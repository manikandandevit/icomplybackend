import { db } from "../../core/db/pool.js";

let ready = null;

const ensureTables = () => {
  if (!ready) {
    ready = db
      .query(`
        CREATE TABLE IF NOT EXISTS public.ca_payroll_autopilot (
          id SERIAL PRIMARY KEY,
          company_id INTEGER NOT NULL,
          establishment_id INTEGER NOT NULL,
          enabled BOOLEAN NOT NULL DEFAULT FALSE,
          run_day INTEGER NOT NULL DEFAULT 26,
          payroll_period TEXT NOT NULL DEFAULT 'current',
          check_days_before INTEGER NOT NULL DEFAULT 3,
          block_on_ot BOOLEAN NOT NULL DEFAULT TRUE,
          block_on_regularization BOOLEAN NOT NULL DEFAULT TRUE,
          block_on_leave BOOLEAN NOT NULL DEFAULT TRUE,
          updated_by TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          UNIQUE (company_id, establishment_id)
        );
        CREATE TABLE IF NOT EXISTS public.ca_payroll_autopilot_jobs (
          id SERIAL PRIMARY KEY,
          company_id INTEGER NOT NULL,
          establishment_id INTEGER NOT NULL,
          establishment_name TEXT,
          run_month TEXT NOT NULL,
          run_year TEXT NOT NULL,
          scheduled_for DATE NOT NULL,
          status TEXT NOT NULL DEFAULT 'waiting',
          blockers JSONB NOT NULL DEFAULT '[]'::jsonb,
          message TEXT,
          employees INTEGER,
          started_at TIMESTAMPTZ,
          completed_at TIMESTAMPTZ,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          UNIQUE (company_id, establishment_id, run_month, run_year)
        );
      `)
      .catch((error) => {
        ready = null;
        throw error;
      });
  }
  return ready;
};

let intimationsReady = null;

/** Reminders sent to reporting managers from Payroll AI. */
const ensureIntimations = () => {
  if (!intimationsReady) {
    intimationsReady = db
      .query(`
        CREATE TABLE IF NOT EXISTS public.ca_payroll_intimations (
          company_id INTEGER NOT NULL,
          request_type TEXT NOT NULL,
          request_id INTEGER NOT NULL,
          manager_id INTEGER,
          sent_by TEXT,
          sent_count INTEGER NOT NULL DEFAULT 1,
          last_sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          PRIMARY KEY (company_id, request_type, request_id)
        )
      `)
      .catch((error) => {
        intimationsReady = null;
        throw error;
      });
  }
  return intimationsReady;
};

const REQUEST_SOURCES = {
  leave: { table: "ca_leave_requests", dates: "r.start_date AS from_date, r.end_date AS to_date", pending: "r.status = 'Pending'" },
  ot: { table: "ca_ot_requests", dates: "r.date AS from_date, NULL::date AS to_date", pending: "r.status = 'Pending'" },
  regularization: { table: "ca_attendance", dates: "r.date AS from_date, NULL::date AS to_date", pending: "r.regularization_status = 'Pending'" },
  revoke: { table: "ca_leave_revokes", dates: "r.start_date AS from_date, r.end_date AS to_date", pending: "r.status = 'Pending'" },
};

const toSettings = (row) => ({
  establishmentId: String(row.establishment_id),
  enabled: Boolean(row.enabled),
  runDay: Number(row.run_day),
  payrollPeriod: row.payroll_period === "previous" ? "previous" : "current",
  checkDaysBefore: Number(row.check_days_before),
  blockOnOt: Boolean(row.block_on_ot),
  blockOnRegularization: Boolean(row.block_on_regularization),
  blockOnLeave: Boolean(row.block_on_leave),
  updatedAt: row.updated_at,
});

const toJob = (row) => ({
  id: String(row.id),
  establishmentId: String(row.establishment_id),
  establishmentName: row.establishment_name || "",
  month: row.run_month,
  year: row.run_year,
  scheduledFor: row.scheduled_for instanceof Date ? row.scheduled_for.toISOString().slice(0, 10) : String(row.scheduled_for),
  status: row.status,
  blockers: Array.isArray(row.blockers) ? row.blockers : [],
  message: row.message || "",
  employees: row.employees ?? null,
  startedAt: row.started_at,
  completedAt: row.completed_at,
  updatedAt: row.updated_at,
});

const range = (month, year) => {
  const monthNum = new Date(Date.parse(`${month} 1, ${year}`)).getMonth() + 1;
  const mm = String(monthNum).padStart(2, "0");
  const last = new Date(Number(year), monthNum, 0).getDate();
  return [`${year}-${mm}-01`, `${year}-${mm}-${String(last).padStart(2, "0")}`];
};

const ymdLocal = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

const names = (rows) => rows.map((r) => r.name).filter(Boolean);

export const payrollAutopilotRepository = {
  ensureTables,
  toSettings,

  async getSettings(companyId, establishmentId) {
    await ensureTables();
    const { rows } = await db.query(
      `SELECT * FROM public.ca_payroll_autopilot WHERE company_id = $1 AND establishment_id = $2 LIMIT 1`,
      [Number(companyId), Number(establishmentId)],
    );
    return rows[0] ? toSettings(rows[0]) : null;
  },

  async saveSettings(companyId, establishmentId, s, updatedBy) {
    await ensureTables();
    const { rows } = await db.query(
      `
      INSERT INTO public.ca_payroll_autopilot
        (company_id, establishment_id, enabled, run_day, payroll_period, check_days_before,
         block_on_ot, block_on_regularization, block_on_leave, updated_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      ON CONFLICT (company_id, establishment_id) DO UPDATE SET
        enabled = EXCLUDED.enabled, run_day = EXCLUDED.run_day, payroll_period = EXCLUDED.payroll_period,
        check_days_before = EXCLUDED.check_days_before, block_on_ot = EXCLUDED.block_on_ot,
        block_on_regularization = EXCLUDED.block_on_regularization, block_on_leave = EXCLUDED.block_on_leave,
        updated_by = EXCLUDED.updated_by, updated_at = NOW()
      RETURNING *
      `,
      [
        Number(companyId), Number(establishmentId), s.enabled, s.runDay, s.payrollPeriod, s.checkDaysBefore,
        s.blockOnOt, s.blockOnRegularization, s.blockOnLeave, updatedBy || null,
      ],
    );
    return toSettings(rows[0]);
  },

  /** Every enabled autopilot (all companies) — used by the scheduler. */
  async listEnabled(companyId = null) {
    await ensureTables();
    const { rows } = await db.query(
      `SELECT * FROM public.ca_payroll_autopilot WHERE enabled = TRUE ${companyId ? "AND company_id = $1" : ""}`,
      companyId ? [Number(companyId)] : [],
    );
    return rows.map((row) => ({ companyId: String(row.company_id), ...toSettings(row) }));
  },

  async establishment(companyId, establishmentId) {
    const { rows } = await db.query(
      `SELECT id, name FROM public.ca_establishments WHERE id = $1 LIMIT 1`,
      [Number(establishmentId)],
    );
    return rows[0] ? { id: String(rows[0].id), name: rows[0].name } : null;
  },

  /** Pending OT / regularization / leave for the payroll month (with up to 5 names each). */
  async pendingItems(companyId, establishmentId, month, year) {
    const [start, end] = range(month, year);
    const params = [Number(companyId), Number(establishmentId), start, end];
    const [ot, reg, leave] = await Promise.all([
      db.query(
        `SELECT COUNT(*) OVER()::int AS total, employee_name AS name FROM public.ca_ot_requests
          WHERE created_by_company_id = $1 AND establishment_id = $2 AND status = 'Pending'
            AND date >= $3 AND date <= $4 ORDER BY date LIMIT 5`,
        params,
      ).catch(() => ({ rows: [] })),
      db.query(
        `SELECT COUNT(*) OVER()::int AS total, employee_name AS name FROM public.ca_attendance
          WHERE created_by_company_id = $1 AND establishment_id = $2 AND regularization_status = 'Pending'
            AND date >= $3 AND date <= $4 ORDER BY date LIMIT 5`,
        params,
      ).catch(() => ({ rows: [] })),
      db.query(
        `SELECT COUNT(*) OVER()::int AS total, employee_name AS name FROM public.ca_leave_requests
          WHERE created_by_company_id = $1 AND establishment_id = $2 AND status = 'Pending'
            AND start_date <= $4 AND end_date >= $3 ORDER BY start_date LIMIT 5`,
        params,
      ).catch(() => ({ rows: [] })),
    ]);
    return {
      ot: { count: ot.rows[0]?.total || 0, employees: names(ot.rows) },
      regularization: { count: reg.rows[0]?.total || 0, employees: names(reg.rows) },
      leave: { count: leave.rows[0]?.total || 0, employees: names(leave.rows) },
    };
  },

  /** Full pending lists for one month: leave, OT, attendance regularization and leave revoke requests. */
  async pendingDetails(companyId, establishmentId, month, year) {
    await ensureIntimations();
    const [start, end] = range(month, year);
    const params = [Number(companyId), Number(establishmentId), start, end];
    const day = (v) => (v instanceof Date ? ymdLocal(v) : v ? String(v).slice(0, 10) : "");
    const fmt = (rows) =>
      rows.map((r) => ({
        id: String(r.id),
        employeeName: r.employee_name,
        employeeCode: r.employee_code || "",
        date: day(r.from_date),
        toDate: day(r.to_date),
        managerId: r.manager_id ? String(r.manager_id) : null,
        managerName: r.manager_name || "",
        lastIntimatedAt: r.last_sent_at || null,
        intimatedCount: Number(r.sent_count || 0),
      }));
    // Reporting manager = the employee's current reportingToId; plus the last reminder sent.
    const query = (table, type, dateCols, where) =>
      db
        .query(
          `SELECT r.id, r.employee_name, r.employee_code, ${dateCols},
                  m.id AS manager_id, m.name AS manager_name, i.last_sent_at, i.sent_count
             FROM public.${table} r
             LEFT JOIN public.ca_employees e ON e.id = r.employee_id
             LEFT JOIN public.ca_employees m
               ON (e.details->>'reportingToId') ~ '^[0-9]+$' AND m.id = CAST(e.details->>'reportingToId' AS INTEGER)
             LEFT JOIN public.ca_payroll_intimations i
               ON i.company_id = r.created_by_company_id AND i.request_type = '${type}' AND i.request_id = r.id
            WHERE r.created_by_company_id = $1 AND r.establishment_id = $2 AND ${where}
            ORDER BY 4, r.employee_name`,
          params,
        )
        .catch((error) => {
          console.error(`Payroll AI pending ${type} query failed`, error?.message || error);
          return { rows: [] };
        });
    const [leave, ot, reg, revoke] = await Promise.all([
      query("ca_leave_requests", "leave", "r.start_date AS from_date, r.end_date AS to_date",
        "r.status = 'Pending' AND r.start_date <= $4 AND r.end_date >= $3"),
      query("ca_ot_requests", "ot", "r.date AS from_date, NULL::date AS to_date",
        "r.status = 'Pending' AND r.date >= $3 AND r.date <= $4"),
      query("ca_attendance", "regularization", "r.date AS from_date, NULL::date AS to_date",
        "r.regularization_status = 'Pending' AND r.date >= $3 AND r.date <= $4"),
      query("ca_leave_revokes", "revoke", "r.start_date AS from_date, r.end_date AS to_date",
        "r.status = 'Pending' AND r.start_date <= $4 AND r.end_date >= $3"),
    ]);
    return [
      { type: "leave", label: "Leave Requests", items: fmt(leave.rows) },
      { type: "ot", label: "OT Requests", items: fmt(ot.rows) },
      { type: "regularization", label: "Attendance Regularization", items: fmt(reg.rows) },
      { type: "revoke", label: "Leave Revoke Requests", items: fmt(revoke.rows) },
    ];
  },

  /** One pending request with its employee's reporting manager (null when not pending). */
  async pendingRequest(companyId, type, requestId) {
    const source = REQUEST_SOURCES[type];
    if (!source) return null;
    const { rows } = await db.query(
      `SELECT r.id, r.employee_id, r.employee_name, r.employee_code, ${source.dates},
              m.id AS manager_id, m.name AS manager_name
         FROM public.${source.table} r
         LEFT JOIN public.ca_employees e ON e.id = r.employee_id
         LEFT JOIN public.ca_employees m
           ON (e.details->>'reportingToId') ~ '^[0-9]+$' AND m.id = CAST(e.details->>'reportingToId' AS INTEGER)
        WHERE r.id = $1 AND r.created_by_company_id = $2 AND ${source.pending}
        LIMIT 1`,
      [Number(requestId), Number(companyId)],
    );
    const r = rows[0];
    if (!r) return null;
    const day = (v) => (v instanceof Date ? ymdLocal(v) : v ? String(v).slice(0, 10) : "");
    return {
      id: String(r.id),
      employeeId: String(r.employee_id),
      employeeName: r.employee_name,
      employeeCode: r.employee_code || "",
      date: day(r.from_date),
      toDate: day(r.to_date),
      managerId: r.manager_id ? String(r.manager_id) : null,
      managerName: r.manager_name || "",
    };
  },

  async lastIntimation(companyId, type, requestId) {
    await ensureIntimations();
    const { rows } = await db.query(
      `SELECT last_sent_at, sent_count FROM public.ca_payroll_intimations
        WHERE company_id = $1 AND request_type = $2 AND request_id = $3`,
      [Number(companyId), type, Number(requestId)],
    );
    return rows[0] || null;
  },

  async recordIntimation(companyId, type, requestId, managerId, sentBy) {
    await ensureIntimations();
    const { rows } = await db.query(
      `INSERT INTO public.ca_payroll_intimations (company_id, request_type, request_id, manager_id, sent_by)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (company_id, request_type, request_id) DO UPDATE SET
         manager_id = EXCLUDED.manager_id, sent_by = EXCLUDED.sent_by,
         sent_count = public.ca_payroll_intimations.sent_count + 1, last_sent_at = NOW()
       RETURNING last_sent_at, sent_count`,
      [Number(companyId), type, Number(requestId), Number(managerId), sentBy || null],
    );
    return rows[0];
  },

  /** The bought agent (name + image) of this type, used as the floating icon. */
  async purchasedAgent(companyId, agentType) {
    const { rows } = await db
      .query(
        `SELECT a.id, a.name, a.image_key FROM public.company_agent_purchases p
           JOIN public.sa_agents a ON a.id = p.agent_id
          WHERE p.company_id = $1 AND a.agent_type = $2 AND p.status = 'paid'
            AND p.valid_until > NOW() AND p.is_active = TRUE
          ORDER BY p.valid_until DESC LIMIT 1`,
        [Number(companyId), agentType],
      )
      .catch(() => ({ rows: [] }));
    const row = rows[0];
    if (!row) return null;
    const version = String(row.image_key || "").replace(/^.*\//, "").replace(/\..*$/, "").slice(-12);
    return {
      id: String(row.id),
      name: row.name,
      imageUrl: row.image_key ? `/agent-hub/agents/${row.id}/image?v=${version}` : null,
    };
  },

  async payrollAlreadyRun(companyId, establishmentId, month, year) {
    const { rows } = await db
      .query(
        `SELECT 1 FROM public.ca_payroll_runs
          WHERE created_by_company_id = $1 AND establishment_id = $2
            AND LOWER(run_month) = LOWER($3) AND run_year = $4 LIMIT 1`,
        [Number(companyId), Number(establishmentId), month, String(year)],
      )
      .catch(() => ({ rows: [] }));
    return rows.length > 0;
  },

  async findJob(companyId, establishmentId, month, year) {
    await ensureTables();
    const { rows } = await db.query(
      `SELECT * FROM public.ca_payroll_autopilot_jobs
        WHERE company_id = $1 AND establishment_id = $2 AND run_month = $3 AND run_year = $4 LIMIT 1`,
      [Number(companyId), Number(establishmentId), month, String(year)],
    );
    return rows[0] ? toJob(rows[0]) : null;
  },

  async upsertJob(companyId, job) {
    await ensureTables();
    const { rows } = await db.query(
      `
      INSERT INTO public.ca_payroll_autopilot_jobs
        (company_id, establishment_id, establishment_name, run_month, run_year, scheduled_for, status, blockers, message)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
      ON CONFLICT (company_id, establishment_id, run_month, run_year) DO UPDATE SET
        establishment_name = EXCLUDED.establishment_name, scheduled_for = EXCLUDED.scheduled_for,
        status = EXCLUDED.status, blockers = EXCLUDED.blockers, message = EXCLUDED.message, updated_at = NOW()
      WHERE public.ca_payroll_autopilot_jobs.status NOT IN ('completed', 'running')
      RETURNING *
      `,
      [
        Number(companyId), Number(job.establishmentId), job.establishmentName || "", job.month, String(job.year),
        job.scheduledFor, job.status, JSON.stringify(job.blockers || []), job.message || null,
      ],
    );
    return rows[0] ? toJob(rows[0]) : this.findJob(companyId, job.establishmentId, job.month, job.year);
  },

  async listJobs(companyId, establishmentId, limit = 12) {
    await ensureTables();
    const { rows } = await db.query(
      `SELECT * FROM public.ca_payroll_autopilot_jobs WHERE company_id = $1 AND establishment_id = $2
        ORDER BY scheduled_for DESC, id DESC LIMIT $3`,
      [Number(companyId), Number(establishmentId), limit],
    );
    return rows.map(toJob);
  },

  async dueJobs(companyId) {
    await ensureTables();
    // A run left "running" for 30+ minutes (tab closed mid-way) goes back to due.
    await db.query(
      `UPDATE public.ca_payroll_autopilot_jobs SET status = 'due', updated_at = NOW()
        WHERE company_id = $1 AND status = 'running' AND started_at < NOW() - INTERVAL '30 minutes'`,
      [Number(companyId)],
    );
    const { rows } = await db.query(
      `SELECT * FROM public.ca_payroll_autopilot_jobs WHERE company_id = $1 AND status = 'due' ORDER BY scheduled_for, id`,
      [Number(companyId)],
    );
    return rows.map(toJob);
  },

  /** Claims a due job so only one browser tab runs it. */
  async claimJob(companyId, jobId) {
    await ensureTables();
    const { rows } = await db.query(
      `UPDATE public.ca_payroll_autopilot_jobs SET status = 'running', started_at = NOW(), updated_at = NOW()
        WHERE id = $1 AND company_id = $2 AND status = 'due' RETURNING *`,
      [Number(jobId), Number(companyId)],
    );
    return rows[0] ? toJob(rows[0]) : null;
  },

  async resetFailedJob(companyId, jobId) {
    await ensureTables();
    const { rows } = await db.query(
      `UPDATE public.ca_payroll_autopilot_jobs SET status = 'waiting', message = NULL, updated_at = NOW()
        WHERE id = $1 AND company_id = $2 AND status = 'failed' RETURNING *`,
      [Number(jobId), Number(companyId)],
    );
    return rows[0] ? toJob(rows[0]) : null;
  },

  async finishJob(companyId, jobId, { ok, employees, message }) {
    await ensureTables();
    const { rows } = await db.query(
      `UPDATE public.ca_payroll_autopilot_jobs
          SET status = $3, employees = $4, message = $5, completed_at = CASE WHEN $3 = 'completed' THEN NOW() ELSE completed_at END,
              updated_at = NOW()
        WHERE id = $1 AND company_id = $2 AND status = 'running' RETURNING *`,
      [Number(jobId), Number(companyId), ok ? "completed" : "failed", employees ?? null, message || null],
    );
    return rows[0] ? toJob(rows[0]) : null;
  },
};
