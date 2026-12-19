import { db } from "../../core/db/pool.js";

/** Saved AI chats: one row per conversation, one row per message (per company + user). */
let ready = null;
const ensureTables = () => {
  if (!ready) {
    ready = db
      .query(`
        CREATE TABLE IF NOT EXISTS public.ai_chat_sessions (
          id SERIAL PRIMARY KEY,
          company_id INTEGER NOT NULL,
          user_key TEXT NOT NULL,
          title TEXT NOT NULL DEFAULT 'New chat',
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_ai_chat_sessions_user ON public.ai_chat_sessions (company_id, user_key, updated_at DESC);
        CREATE TABLE IF NOT EXISTS public.ai_chat_messages (
          id SERIAL PRIMARY KEY,
          session_id INTEGER NOT NULL REFERENCES public.ai_chat_sessions(id) ON DELETE CASCADE,
          role TEXT NOT NULL,
          content TEXT NOT NULL DEFAULT '',
          extras JSONB,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_ai_chat_messages_session ON public.ai_chat_messages (session_id, id);
      `)
      .catch((error) => {
        ready = null;
        throw error;
      });
  }
  return ready;
};

/** Who owns the chats: the logged-in user (company owner, HR user or employee). */
export const userKeyOf = (req) => `${req.user?.type || "user"}:${req.user?.sub || req.user?.id || "unknown"}`;

const toSession = (r) => ({
  id: String(r.id),
  title: r.title,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  messageCount: Number(r.message_count || 0),
});

export const aiChatHistory = {
  async listSessions(companyId, userKey) {
    await ensureTables();
    const { rows } = await db.query(
      `SELECT s.*, (SELECT COUNT(*) FROM public.ai_chat_messages m WHERE m.session_id = s.id) AS message_count
         FROM public.ai_chat_sessions s
        WHERE s.company_id = $1 AND s.user_key = $2
        ORDER BY s.updated_at DESC
        LIMIT 100`,
      [Number(companyId), userKey],
    );
    return rows.map(toSession);
  },

  async findSession(companyId, userKey, sessionId) {
    await ensureTables();
    if (!/^\d+$/.test(String(sessionId || ""))) return null;
    const { rows } = await db.query(
      `SELECT * FROM public.ai_chat_sessions WHERE id = $1 AND company_id = $2 AND user_key = $3`,
      [Number(sessionId), Number(companyId), userKey],
    );
    return rows[0] ? toSession(rows[0]) : null;
  },

  async getMessages(sessionId) {
    await ensureTables();
    const { rows } = await db.query(
      `SELECT id, role, content, extras, created_at FROM public.ai_chat_messages WHERE session_id = $1 ORDER BY id`,
      [Number(sessionId)],
    );
    return rows.map((r) => ({
      id: String(r.id),
      role: r.role,
      content: r.content,
      ...(r.extras && typeof r.extras === "object" ? r.extras : {}),
      createdAt: r.created_at,
    }));
  },

  async createSession(companyId, userKey, firstQuestion) {
    await ensureTables();
    const title = String(firstQuestion || "New chat").replace(/\s+/g, " ").trim().slice(0, 80) || "New chat";
    const { rows } = await db.query(
      `INSERT INTO public.ai_chat_sessions (company_id, user_key, title) VALUES ($1, $2, $3) RETURNING *`,
      [Number(companyId), userKey, title],
    );
    return toSession(rows[0]);
  },

  async addExchange(sessionId, question, answer) {
    await ensureTables();
    const extras = {};
    if (answer?.cards?.length) extras.cards = answer.cards;
    if (answer?.notes?.length) extras.notes = answer.notes;
    await db.query(
      `INSERT INTO public.ai_chat_messages (session_id, role, content) VALUES ($1, 'user', $2)`,
      [Number(sessionId), String(question || "")],
    );
    await db.query(
      `INSERT INTO public.ai_chat_messages (session_id, role, content, extras) VALUES ($1, 'assistant', $2, $3::jsonb)`,
      [Number(sessionId), String(answer?.reply || ""), Object.keys(extras).length ? JSON.stringify(extras) : null],
    );
    await db.query(`UPDATE public.ai_chat_sessions SET updated_at = NOW() WHERE id = $1`, [Number(sessionId)]);
  },

  async addAssistant(sessionId, answer) {
    await ensureTables();
    const extras = {};
    if (answer?.cards?.length) extras.cards = answer.cards;
    if (answer?.notes?.length) extras.notes = answer.notes;
    await db.query(
      `INSERT INTO public.ai_chat_messages (session_id, role, content, extras) VALUES ($1, 'assistant', $2, $3::jsonb)`,
      [Number(sessionId), String(answer?.reply || ""), Object.keys(extras).length ? JSON.stringify(extras) : null],
    );
    await db.query(`UPDATE public.ai_chat_sessions SET updated_at = NOW() WHERE id = $1`, [Number(sessionId)]);
  },

  async deleteSession(companyId, userKey, sessionId) {
    await ensureTables();
    if (!/^\d+$/.test(String(sessionId || ""))) return false;
    const { rowCount } = await db.query(
      `DELETE FROM public.ai_chat_sessions WHERE id = $1 AND company_id = $2 AND user_key = $3`,
      [Number(sessionId), Number(companyId), userKey],
    );
    return rowCount > 0;
  },
};
