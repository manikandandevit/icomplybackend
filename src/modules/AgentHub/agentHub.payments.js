import crypto from "crypto";
import { db } from "../../core/db/pool.js";
import { AppError } from "../../core/errors/AppError.js";
import { agentHubRepository } from "./agentHub.repository.js";

/* ─── Razorpay (REST API, no SDK) ─── */

export const razorpayConfig = () => ({
  keyId: process.env.RAZORPAY_KEY_ID || "",
  keySecret: process.env.RAZORPAY_KEY_SECRET || "",
});

// Currencies Razorpay counts in whole units (no subunits).
const ZERO_DECIMAL = new Set(["JPY", "KRW", "VND", "CLP", "PYG", "UGX", "XAF", "XOF"]);
const toSubunits = (amount, currency) =>
  ZERO_DECIMAL.has(currency) ? Math.round(amount) : Math.round(amount * 100);

/**
 * The company's countries in priority order: billing, address, then every
 * country it has users in (country_users keys / countries list).
 */
export const companyCountryIds = async (companyId) => {
  const { rows } = await db.query(
    `SELECT billing_country_id, address_country_id, country_users, countries
       FROM public.companies WHERE id = $1 LIMIT 1`,
    [Number(companyId)],
  );
  const row = rows[0];
  if (!row) return [];
  const ids = [row.billing_country_id, row.address_country_id];
  if (row.country_users && typeof row.country_users === "object") ids.push(...Object.keys(row.country_users));
  if (Array.isArray(row.countries)) {
    for (const c of row.countries) ids.push(typeof c === "object" && c ? c.id ?? c.countryId : c);
  }
  return [...new Set(ids.filter((id) => id != null && /^\d+$/.test(String(id).trim())).map((id) => String(id).trim()))];
};

/** The agent's price for the first of the company's countries it is priced in,
 * falling back to the default/first price row so every company sees all active agents. */
export const pickCountryPrice = (prices, countryIds) => {
  const list = Array.isArray(prices) ? prices : [];
  for (const id of countryIds) {
    const price = list.find((p) => String(p.countryId) === id);
    if (price) return price;
  }
  return list[0] || null;
};

const createRazorpayOrder = async ({ amount, currency, receipt, notes }) => {
  const { keyId, keySecret } = razorpayConfig();
  if (!keyId || !keySecret) {
    throw new AppError("Payments are not configured", 500, "PAYMENTS_NOT_CONFIGURED");
  }
  const response = await fetch("https://api.razorpay.com/v1/orders", {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString("base64")}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ amount, currency, receipt, notes }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body?.id) {
    console.error("[razorpay] order failed:", response.status, JSON.stringify(body).slice(0, 400));
    throw new AppError(body?.error?.description || "Could not start the payment", 502, "PAYMENT_ORDER_FAILED");
  }
  return body;
};

const isValidSignature = (orderId, paymentId, signature) => {
  const { keySecret } = razorpayConfig();
  const expected = crypto.createHmac("sha256", keySecret).update(`${orderId}|${paymentId}`).digest("hex");
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature || ""));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

/* ─── Purchases table ─── */

let ready = null;
const ensureTable = () => {
  if (!ready) {
    ready = db
      .query(`
        CREATE TABLE IF NOT EXISTS public.company_agent_purchases (
          id SERIAL PRIMARY KEY,
          company_id INTEGER NOT NULL,
          agent_id INTEGER NOT NULL,
          plan VARCHAR(10) NOT NULL,
          amount_usd NUMERIC(12, 2) NOT NULL,
          currency VARCHAR(10) NOT NULL,
          amount_charged INTEGER NOT NULL,
          razorpay_order_id VARCHAR(100) NOT NULL UNIQUE,
          razorpay_payment_id VARCHAR(100),
          status VARCHAR(20) NOT NULL DEFAULT 'created',
          purchased_by VARCHAR(100),
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          paid_at TIMESTAMPTZ,
          valid_until TIMESTAMPTZ,
          is_active BOOLEAN NOT NULL DEFAULT TRUE
        )
      `)
      .then(() =>
        db.query(`
          ALTER TABLE public.company_agent_purchases
            ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE;
        `),
      )
      .catch((error) => {
        ready = null;
        throw error;
      });
  }
  return ready;
};

const toPurchase = (row) => ({
  id: String(row.id),
  agentId: String(row.agent_id),
  plan: row.plan,
  amount: Number(row.amount_usd),
  currency: row.currency,
  status: row.status,
  isActive: row.is_active !== false,
  paidAt: row.paid_at,
  validUntil: row.valid_until,
});

/** Active (paid, not expired) purchases of a company, keyed by agent id. */
/** True when the company holds an active, paid, unexpired plan for an agent of this type. */
export const hasActiveAgentType = async (companyId, agentType) => {
  await ensureTable();
  const { rows } = await db.query(
    `SELECT 1 FROM public.company_agent_purchases p
       JOIN public.sa_agents a ON a.id = p.agent_id
      WHERE p.company_id = $1 AND a.agent_type = $2 AND p.status = 'paid'
        AND p.valid_until > NOW() AND p.is_active = TRUE
      LIMIT 1`,
    [Number(companyId), agentType],
  );
  return rows.length > 0;
};

export const activePurchasesByAgent = async (companyId) => {
  await ensureTable();
  const { rows } = await db.query(
    `
    SELECT DISTINCT ON (agent_id) *
    FROM public.company_agent_purchases
    WHERE company_id = $1 AND status = 'paid' AND valid_until > NOW()
    ORDER BY agent_id, valid_until DESC
    `,
    [Number(companyId)],
  );
  return Object.fromEntries(rows.map((row) => [String(row.agent_id), toPurchase(row)]));
};

/** Creates a Razorpay order for an agent plan. The price always comes from the database. */
/** How many companies hold a paid, unexpired plan for this agent. */
export const countActiveSubscribers = async (agentId) => {
  await ensureTable();
  const { rows } = await db.query(
    `SELECT COUNT(DISTINCT company_id)::int AS total FROM public.company_agent_purchases
     WHERE agent_id = $1 AND status = 'paid' AND valid_until > NOW()`,
    [Number(agentId)],
  );
  return rows[0]?.total ?? 0;
};

export const createAgentOrder = async ({ companyId, agentId, plan, purchasedBy }) => {
  if (plan !== "monthly" && plan !== "yearly") throw new AppError("Select a plan", 422, "VALIDATION_ERROR");
  const agent = await agentHubRepository.findRaw(agentId);
  if (!agent || !agent.active) throw new AppError("This agent is not available", 404, "AGENT_NOT_AVAILABLE");

  const price = pickCountryPrice(agent.country_prices, await companyCountryIds(companyId));
  if (!price) throw new AppError("This agent is not available in your country", 404, "AGENT_NOT_AVAILABLE");

  const amount = Number(plan === "monthly" ? price.monthly : price.yearly) || 0;
  if (amount <= 0) throw new AppError("This plan has no price set yet", 422, "PRICE_NOT_SET");

  const { keyId } = razorpayConfig();
  const currency = String(price.currencyCode || "USD").toUpperCase();
  const charged = toSubunits(amount, currency);

  await ensureTable();
  const order = await createRazorpayOrder({
    amount: charged,
    currency,
    receipt: `agent-${agent.id}-${companyId}-${Date.now()}`.slice(0, 40),
    notes: { companyId: String(companyId), agentId: String(agent.id), plan },
  });

  await db.query(
    `
    INSERT INTO public.company_agent_purchases
      (company_id, agent_id, plan, amount_usd, currency, amount_charged, razorpay_order_id, purchased_by)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
    `,
    // amount_usd keeps the plan price in the agent's currency for this country.
    [Number(companyId), agent.id, plan, amount, currency, charged, order.id, purchasedBy || null],
  );

  return {
    keyId,
    orderId: order.id,
    amount: charged,
    currency,
    agentName: agent.name,
    plan,
  };
};

/** Verifies the Razorpay signature and activates the purchase. */
export const verifyAgentPayment = async ({ companyId, orderId, paymentId, signature }) => {
  await ensureTable();
  const { rows } = await db.query(
    `SELECT * FROM public.company_agent_purchases WHERE razorpay_order_id = $1 AND company_id = $2 LIMIT 1`,
    [String(orderId || ""), Number(companyId)],
  );
  const purchase = rows[0];
  if (!purchase) throw new AppError("Payment order not found", 404, "ORDER_NOT_FOUND");
  if (purchase.status === "paid") return toPurchase(purchase);

  if (!paymentId || !isValidSignature(purchase.razorpay_order_id, paymentId, signature)) {
    await db.query(`UPDATE public.company_agent_purchases SET status = 'failed' WHERE id = $1`, [purchase.id]);
    throw new AppError("Payment verification failed", 400, "PAYMENT_VERIFICATION_FAILED");
  }

  const interval = purchase.plan === "yearly" ? "1 year" : "1 month";
  const { rows: updated } = await db.query(
    `
    UPDATE public.company_agent_purchases
    SET status = 'paid', razorpay_payment_id = $2, paid_at = NOW(),
        is_active = TRUE,
        valid_until = GREATEST(
          NOW(),
          COALESCE((SELECT MAX(valid_until) FROM public.company_agent_purchases
                    WHERE company_id = $3 AND agent_id = $4 AND status = 'paid'), NOW())
        ) + $5::interval
    WHERE id = $1
    RETURNING *
    `,
    [purchase.id, String(paymentId), purchase.company_id, purchase.agent_id, interval],
  );
  return toPurchase(updated[0]);
};

/** Company admin: activate or deactivate a purchased agent. */
export const toggleAgentPurchaseStatus = async ({ companyId, agentId, isActive }) => {
  await ensureTable();
  const { rows } = await db.query(
    `
    UPDATE public.company_agent_purchases
    SET is_active = $1
    WHERE id = (
      SELECT id FROM public.company_agent_purchases
      WHERE company_id = $2 AND agent_id = $3 AND status = 'paid' AND valid_until > NOW()
      ORDER BY valid_until DESC
      LIMIT 1
    )
    RETURNING *
    `,
    [Boolean(isActive), Number(companyId), Number(agentId)],
  );
  const purchase = rows[0];
  if (!purchase) throw new AppError("Active purchase not found for this agent", 404, "PURCHASE_NOT_FOUND");
  return toPurchase(purchase);
};
