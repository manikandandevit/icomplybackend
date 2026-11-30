import { db } from "../../core/db/pool.js";
import { agentTypeLabel } from "./agentHub.constants.js";

let ready = null;

const ensureTable = () => {
  if (!ready) {
    ready = db
      .query(`
        CREATE TABLE IF NOT EXISTS public.sa_agents (
          id SERIAL PRIMARY KEY,
          name VARCHAR(150) NOT NULL,
          agent_type VARCHAR(80) NOT NULL,
          description TEXT,
          category VARCHAR(100) NOT NULL,
          active BOOLEAN NOT NULL DEFAULT TRUE,
          image_key TEXT NOT NULL,
          image_mime VARCHAR(100),
          created_by VARCHAR(50),
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
      `)
      .then(() =>
        db.query(`
          ALTER TABLE public.sa_agents
            ADD COLUMN IF NOT EXISTS monthly_charges NUMERIC(12, 2) NOT NULL DEFAULT 0,
            ADD COLUMN IF NOT EXISTS yearly_charges NUMERIC(12, 2) NOT NULL DEFAULT 0,
            ADD COLUMN IF NOT EXISTS country_prices JSONB NOT NULL DEFAULT '[]'::jsonb
        `),
      )
      .catch((error) => {
        ready = null;
        throw error;
      });
  }
  return ready;
};

const parseRowId = (id) => {
  const n = Number.parseInt(String(id ?? ""), 10);
  return Number.isInteger(n) && n > 0 ? n : null;
};

const imageVersion = (key) => String(key || "").replace(/^.*\//, "").replace(/\..*$/, "").slice(-12);

export const toAgent = (row) => ({
  id: String(row.id),
  name: row.name,
  agentType: row.agent_type,
  agentTypeLabel: agentTypeLabel(row.agent_type),
  description: row.description || "",
  category: row.category,
  /** [{ countryId, countryName, currencyCode, currencySymbol, monthly, yearly }] */
  prices: Array.isArray(row.country_prices) ? row.country_prices : [],
  active: Boolean(row.active),
  imageUrl: row.image_key ? `/agent-hub/agents/${row.id}/image?v=${imageVersion(row.image_key)}` : null,
  createdAt: row.created_at,
});

export const agentHubRepository = {
  async listActive() {
    await ensureTable();
    const { rows } = await db.query(`SELECT * FROM public.sa_agents WHERE active = TRUE ORDER BY created_at DESC, id DESC`);
    return rows.map(toAgent);
  },

  async list() {
    await ensureTable();
    const { rows } = await db.query(`SELECT * FROM public.sa_agents ORDER BY created_at DESC, id DESC`);
    return rows.map(toAgent);
  },

  async create(agent) {
    await ensureTable();
    const { rows } = await db.query(
      `
      INSERT INTO public.sa_agents (name, agent_type, description, category, active, image_key, image_mime, created_by, country_prices)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)
      RETURNING *
      `,
      [agent.name, agent.agentType, agent.description, agent.category, agent.active, agent.imageKey, agent.imageMime, agent.createdBy, JSON.stringify(agent.prices)],
    );
    return toAgent(rows[0]);
  },

  async update(id, agent) {
    await ensureTable();
    const agentId = parseRowId(id);
    if (!agentId) return null;
    const { rows } = await db.query(
      `
      UPDATE public.sa_agents
      SET name = $2, agent_type = $3, description = $4, category = $5, active = $6,
          country_prices = $7::jsonb,
          image_key = COALESCE($8, image_key), image_mime = COALESCE($9, image_mime),
          updated_at = NOW()
      WHERE id = $1
      RETURNING *
      `,
      [
        agentId,
        agent.name,
        agent.agentType,
        agent.description,
        agent.category,
        agent.active,
        JSON.stringify(agent.prices),
        agent.imageKey || null,
        agent.imageMime || null,
      ],
    );
    return rows[0] ? toAgent(rows[0]) : null;
  },

  async setActive(id, active) {
    await ensureTable();
    const agentId = parseRowId(id);
    if (!agentId) return null;
    const { rows } = await db.query(
      `UPDATE public.sa_agents SET active = $2, updated_at = NOW() WHERE id = $1 RETURNING *`,
      [agentId, Boolean(active)],
    );
    return rows[0] ? toAgent(rows[0]) : null;
  },

  async remove(id) {
    await ensureTable();
    const agentId = parseRowId(id);
    if (!agentId) return null;
    const { rows } = await db.query(`DELETE FROM public.sa_agents WHERE id = $1 RETURNING *`, [agentId]);
    return rows[0] ?? null;
  },

  async findRaw(id) {
    await ensureTable();
    const agentId = parseRowId(id);
    if (!agentId) return null;
    const { rows } = await db.query(`SELECT * FROM public.sa_agents WHERE id = $1 LIMIT 1`, [agentId]);
    return rows[0] ?? null;
  },
};
