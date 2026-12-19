import { db } from "../../core/db/pool.js";

/** Company-built AI agents (Command Center → Create Agent). */

let ready = null;
const ensureTable = () => {
  if (!ready) {
    ready = db
      .query(
        `CREATE TABLE IF NOT EXISTS public.ca_ai_agents (
          id BIGSERIAL PRIMARY KEY,
          company_id INTEGER NOT NULL,
          name TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          capabilities JSONB NOT NULL DEFAULT '[]'::jsonb,
          is_active BOOLEAN NOT NULL DEFAULT TRUE,
          created_by TEXT,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_ca_ai_agents_company ON public.ca_ai_agents (company_id, created_at DESC);
        ALTER TABLE public.ca_ai_agents ADD COLUMN IF NOT EXISTS humor_level TEXT NOT NULL DEFAULT 'friendly';
        ALTER TABLE public.ca_ai_agents ALTER COLUMN humor_level SET DEFAULT 'friendly';
        ALTER TABLE public.ca_ai_agents ADD COLUMN IF NOT EXISTS humor_chosen BOOLEAN NOT NULL DEFAULT FALSE;
        UPDATE public.ca_ai_agents SET humor_level = 'friendly', humor_chosen = TRUE WHERE humor_chosen = FALSE AND humor_level = 'funny';
        UPDATE public.ca_ai_agents SET humor_chosen = TRUE WHERE humor_chosen = FALSE;
        ALTER TABLE public.ca_ai_agents ADD COLUMN IF NOT EXISTS tokens_used BIGINT NOT NULL DEFAULT 0;
        ALTER TABLE public.ca_ai_agents ADD COLUMN IF NOT EXISTS prompt_tokens BIGINT NOT NULL DEFAULT 0;
        ALTER TABLE public.ca_ai_agents ADD COLUMN IF NOT EXISTS completion_tokens BIGINT NOT NULL DEFAULT 0;`,
      )
      .catch((error) => {
        ready = null;
        throw error;
      });
  }
  return ready;
};

let auditReady = null;
const ensureAudit = () => {
  if (!auditReady) {
    auditReady = db
      .query(
        `CREATE TABLE IF NOT EXISTS public.ca_ai_agent_actions (
          id BIGSERIAL PRIMARY KEY,
          company_id INTEGER NOT NULL,
          agent_id BIGINT NOT NULL,
          agent_name TEXT,
          action_type TEXT NOT NULL,
          performed_by TEXT,
          details JSONB,
          result TEXT,
          ok BOOLEAN NOT NULL DEFAULT TRUE,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_ca_ai_agent_actions_company ON public.ca_ai_agent_actions (company_id, created_at DESC);`,
      )
      .catch((error) => {
        auditReady = null;
        throw error;
      });
  }
  return auditReady;
};

/** How the agent talks: professional (plain), friendly (warm, no jokes — default), funny (light humour on greetings / done actions). */
export const HUMOR_LEVELS = ["professional", "friendly", "funny"];

const map = (row) => ({
  id: String(row.id),
  name: row.name,
  description: row.description || "",
  capabilities: Array.isArray(row.capabilities) ? row.capabilities : [],
  isActive: Boolean(row.is_active),
  humorLevel: HUMOR_LEVELS.includes(row.humor_level) ? row.humor_level : "friendly",
  createdBy: row.created_by || "",
  tokensUsed: Number(row.tokens_used) || 0,
  promptTokens: Number(row.prompt_tokens) || 0,
  completionTokens: Number(row.completion_tokens) || 0,
  createdAt: row.created_at,
});

let chatsReady = null;
const ensureChats = () => {
  if (!chatsReady) {
    chatsReady = db
      .query(
        `CREATE TABLE IF NOT EXISTS public.ca_ai_agent_chats (
          id BIGSERIAL PRIMARY KEY,
          company_id INTEGER NOT NULL,
          agent_id BIGINT NOT NULL,
          user_key TEXT NOT NULL,
          session_id BIGINT NOT NULL,
          title TEXT NOT NULL DEFAULT '',
          messages JSONB NOT NULL DEFAULT '[]'::jsonb,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          UNIQUE (company_id, agent_id, user_key, session_id)
        );
        CREATE INDEX IF NOT EXISTS idx_ca_ai_agent_chats_owner ON public.ca_ai_agent_chats (company_id, agent_id, user_key, updated_at DESC);`,
      )
      .catch((error) => {
        chatsReady = null;
        throw error;
      });
  }
  return chatsReady;
};

export const companyAgentsRepository = {
  /** Saved chats of one user with one agent (latest first). */
  async listChats(companyId, agentId, userKey) {
    await ensureChats();
    const { rows } = await db.query(
      `SELECT session_id, title, messages, updated_at FROM public.ca_ai_agent_chats
        WHERE company_id = $1 AND agent_id = $2 AND user_key = $3 ORDER BY updated_at DESC LIMIT 100`,
      [Number(companyId), Number(agentId), String(userKey)],
    );
    return rows.map((r) => ({ id: Number(r.session_id), title: r.title, messages: Array.isArray(r.messages) ? r.messages : [], updatedAt: new Date(r.updated_at).getTime() }));
  },

  async saveChat(companyId, agentId, userKey, { id, title, messages, updatedAt }) {
    await ensureChats();
    await db.query(
      `INSERT INTO public.ca_ai_agent_chats (company_id, agent_id, user_key, session_id, title, messages, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, to_timestamp($7 / 1000.0))
       ON CONFLICT (company_id, agent_id, user_key, session_id)
       DO UPDATE SET title = EXCLUDED.title, messages = EXCLUDED.messages, updated_at = EXCLUDED.updated_at`,
      [Number(companyId), Number(agentId), String(userKey), Number(id), String(title || "").slice(0, 120), JSON.stringify(messages || []), Number(updatedAt) || Date.now()],
    );
  },

  async deleteChat(companyId, agentId, userKey, sessionId) {
    await ensureChats();
    await db.query(`DELETE FROM public.ca_ai_agent_chats WHERE company_id = $1 AND agent_id = $2 AND user_key = $3 AND session_id = $4`, [
      Number(companyId),
      Number(agentId),
      String(userKey),
      Number(sessionId),
    ]);
  },

  /** Audit trail of one agent (latest first). */
  async listActions(companyId, agentId, limit = 200) {
    await ensureAudit();
    const { rows } = await db.query(
      `SELECT id, action_type, performed_by, details, result, ok, created_at FROM public.ca_ai_agent_actions
        WHERE company_id = $1 AND agent_id = $2 ORDER BY created_at DESC LIMIT $3`,
      [Number(companyId), Number(agentId), Math.min(Number(limit) || 200, 500)],
    );
    return rows.map((r) => ({
      id: String(r.id),
      type: r.action_type,
      performedBy: r.performed_by || "",
      details: r.details || {},
      result: r.result || "",
      ok: Boolean(r.ok),
      createdAt: r.created_at,
    }));
  },

  /** Audit trail: every action an agent ran (or tried), who approved it and the result. */
  async logAction(companyId, agent, { type, performedBy, details, result, ok }) {
    await ensureAudit();
    await db.query(
      `INSERT INTO public.ca_ai_agent_actions (company_id, agent_id, agent_name, action_type, performed_by, details, result, ok)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8)`,
      [Number(companyId), Number(agent.id), agent.name, type, performedBy || null, JSON.stringify(details || {}), String(result || "").slice(0, 1000), ok !== false],
    );
  },

  async list(companyId) {
    await ensureTable();
    const { rows } = await db.query(
      `SELECT * FROM public.ca_ai_agents WHERE company_id = $1 ORDER BY created_at DESC, id DESC`,
      [Number(companyId)],
    );
    return rows.map(map);
  },

  async findById(companyId, id) {
    await ensureTable();
    const { rows } = await db.query(`SELECT * FROM public.ca_ai_agents WHERE company_id = $1 AND id = $2`, [Number(companyId), Number(id)]);
    return rows[0] ? map(rows[0]) : null;
  },

  async findByName(companyId, name, excludeId = null) {
    await ensureTable();
    const { rows } = await db.query(
      `SELECT id FROM public.ca_ai_agents
        WHERE company_id = $1 AND LOWER(name) = LOWER($2) AND ($3::bigint IS NULL OR id <> $3::bigint) LIMIT 1`,
      [Number(companyId), name, excludeId ? Number(excludeId) : null],
    );
    return rows[0] || null;
  },

  async update(companyId, id, { name, description, capabilities, humorLevel }) {
    await ensureTable();
    const { rows } = await db.query(
      `UPDATE public.ca_ai_agents SET name = $3, description = $4, capabilities = $5::jsonb, humor_level = $6, humor_chosen = TRUE, updated_at = NOW()
        WHERE company_id = $1 AND id = $2 RETURNING *`,
      [Number(companyId), Number(id), name, description, JSON.stringify(capabilities), humorLevel || "friendly"],
    );
    return rows[0] ? map(rows[0]) : null;
  },

  async create(companyId, { name, description, capabilities, humorLevel, createdBy }) {
    await ensureTable();
    const { rows } = await db.query(
      `INSERT INTO public.ca_ai_agents (company_id, name, description, capabilities, created_by, humor_level, humor_chosen)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, TRUE) RETURNING *`,
      [Number(companyId), name, description, JSON.stringify(capabilities), createdBy || null, humorLevel || "friendly"],
    );
    return map(rows[0]);
  },

  async setActive(companyId, id, isActive) {
    await ensureTable();
    const { rows } = await db.query(
      `UPDATE public.ca_ai_agents SET is_active = $3, updated_at = NOW()
        WHERE company_id = $1 AND id = $2 RETURNING *`,
      [Number(companyId), Number(id), Boolean(isActive)],
    );
    return rows[0] ? map(rows[0]) : null;
  },

  async addTokens(companyId, id, { promptTokens = 0, completionTokens = 0, totalTokens = 0 } = {}) {
    await ensureTable();
    const total = Number(totalTokens) || Number(promptTokens) + Number(completionTokens);
    if (total <= 0) return;
    await db.query(
      `UPDATE public.ca_ai_agents
          SET tokens_used = COALESCE(tokens_used, 0) + $3,
              prompt_tokens = COALESCE(prompt_tokens, 0) + $4,
              completion_tokens = COALESCE(completion_tokens, 0) + $5
        WHERE company_id = $1 AND id = $2`,
      [Number(companyId), Number(id), total, Number(promptTokens) || 0, Number(completionTokens) || 0],
    );
  },

  async remove(companyId, id) {
    await ensureTable();
    const { rowCount } = await db.query(`DELETE FROM public.ca_ai_agents WHERE company_id = $1 AND id = $2`, [
      Number(companyId),
      Number(id),
    ]);
    return rowCount > 0;
  },
};
