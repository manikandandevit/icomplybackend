import { asyncHandler } from "../../core/middleware/asyncHandler.js";
import { AppError } from "../../core/errors/AppError.js";
import { fail, success } from "../../core/utils/response.js";
import { AGENT_TYPES, isKnownAgentType } from "./agentHub.constants.js";
import { countryRepository } from "../Country/country.repository.js";
import { currencyForCountryName } from "../Pricing/pricing.constants.js";
import { agentHubRepository } from "./agentHub.repository.js";
import { agentHubStorage } from "./agentHub.storage.js";
import {
  activePurchasesByAgent,
  companyCountryIds,
  countActiveSubscribers,
  pickCountryPrice,
  createAgentOrder,
  verifyAgentPayment,
  toggleAgentPurchaseStatus,
} from "./agentHub.payments.js";

const sendAppError = (res, error) => {
  if (error instanceof AppError) {
    return fail(res, { status: error.statusCode, message: error.message, code: error.code });
  }
  throw error;
};

const toBool = (value) => !["false", "0", "off", "no"].includes(String(value ?? "true").trim().toLowerCase());

const money = (value) => {
  const raw = String(value ?? "").trim();
  const n = Number(raw);
  return raw && Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null;
};

/** Validates the agent form fields shared by create and update (prices are resolved later). */
const readAgentBody = (body = {}) => {
  let rawPrices = body.prices;
  if (typeof rawPrices === "string") {
    try {
      rawPrices = JSON.parse(rawPrices);
    } catch {
      rawPrices = null;
    }
  }
  const value = {
    name: String(body.name || "").trim().slice(0, 150),
    agentType: String(body.agentType || "").trim(),
    description: String(body.description || "").trim().slice(0, 2000),
    category: String(body.category || "").trim().slice(0, 100),
    active: toBool(body.active),
    rawPrices: Array.isArray(rawPrices) ? rawPrices : [],
  };
  if (!value.name) return { error: "Agent name is required" };
  if (!isKnownAgentType(value.agentType)) return { error: "Select a valid agent type" };
  if (!value.category) return { error: "Category is required" };
  if (value.rawPrices.length === 0) return { error: "Add pricing for at least one country" };
  const seen = new Set();
  for (const p of value.rawPrices) {
    const countryId = String(p?.countryId || "").trim();
    if (!countryId) return { error: "Select a country for every pricing row" };
    if (seen.has(countryId)) return { error: "Each country can be added only once" };
    seen.add(countryId);
    if (money(p?.monthly) === null || money(p?.yearly) === null) {
      return { error: "Enter valid monthly and yearly charges for every country" };
    }
  }
  return { value };
};

/** Adds country name and currency (from the Country master) to each pricing row. */
const resolvePrices = async (rawPrices) => {
  const prices = [];
  for (const p of rawPrices) {
    const country = await countryRepository.findById(Number(p.countryId));
    if (!country) throw new AppError("Selected country was not found", 422, "VALIDATION_ERROR");
    const currency = currencyForCountryName(country.name) || { code: "USD", symbol: "$" };
    prices.push({
      countryId: String(country.id),
      countryName: country.name,
      currencyCode: currency.code,
      currencySymbol: currency.symbol,
      monthly: money(p.monthly),
      yearly: money(p.yearly),
    });
  }
  return prices;
};

export const agentHubController = {
  types: (_req, res) => success(res, { message: "Agent types loaded", data: { types: AGENT_TYPES } }),

  /** Country master with each country's currency, for the pricing rows. */
  countries: asyncHandler(async (_req, res) => {
    const countries = (await countryRepository.list()).map((c) => {
      const currency = currencyForCountryName(c.name) || { code: "USD", symbol: "$" };
      return { id: c.id, name: c.name, currencyCode: currency.code, currencySymbol: currency.symbol };
    });
    return success(res, { message: "Countries loaded", data: { countries } });
  }),

  list: asyncHandler(async (_req, res) => {
    const agents = await agentHubRepository.list();
    return success(res, { message: "Agents loaded", data: { agents } });
  }),

  /** Company admins: all agents the super admin marked Active. */
  catalog: asyncHandler(async (req, res) => {
    const [agents, purchases, countryIds] = await Promise.all([
      agentHubRepository.listActive(),
      activePurchasesByAgent(req.companyId),
      companyCountryIds(req.companyId),
    ]);
    const list = agents.map((agent) => {
      const price = pickCountryPrice(agent.prices, countryIds) || {
        countryId: "1",
        countryName: "Default",
        currencyCode: "USD",
        currencySymbol: "$",
        monthly: 0,
        yearly: 0,
      };
      const { prices, ...rest } = agent;
      return { ...rest, price, purchase: purchases[agent.id] || null };
    });
    return success(res, { message: "Agents loaded", data: { agents: list } });
  }),

  /** Company admin: start a Razorpay payment for an agent plan. */
  createOrder: asyncHandler(async (req, res) => {
    try {
      const order = await createAgentOrder({
        companyId: req.companyId,
        agentId: req.body?.agentId,
        plan: String(req.body?.plan || ""),
        purchasedBy: req.actorName || String(req.user?.sub ?? ""),
      });
      return success(res, { message: "Order created", data: { order } });
    } catch (err) {
      return sendAppError(res, err);
    }
  }),

  /** Company admin: confirm the payment after Razorpay checkout. */
  verifyPayment: asyncHandler(async (req, res) => {
    try {
      const purchase = await verifyAgentPayment({
        companyId: req.companyId,
        orderId: req.body?.orderId,
        paymentId: req.body?.paymentId,
        signature: req.body?.signature,
      });
      return success(res, { message: "Payment successful", data: { purchase } });
    } catch (err) {
      return sendAppError(res, err);
    }
  }),

  /** Company admin: activate or deactivate a purchased agent. */
  togglePurchaseStatus: asyncHandler(async (req, res) => {
    try {
      const agentId = req.params.agentId;
      const { isActive } = req.body ?? {};
      const purchase = await toggleAgentPurchaseStatus({
        companyId: req.companyId,
        agentId,
        isActive: Boolean(isActive),
      });
      return success(res, {
        message: isActive ? "Agent activated successfully" : "Agent deactivated successfully",
        data: { purchase },
      });
    } catch (err) {
      return sendAppError(res, err);
    }
  }),

  create: asyncHandler(async (req, res) => {
    const { value, error } = readAgentBody(req.body);
    if (error) return fail(res, { status: 422, message: error, code: "VALIDATION_ERROR" });
    if (!req.file) {
      return fail(res, { status: 422, message: "Agent image is required (PNG, JPG, SVG or WebP, up to 2 MB)", code: "IMAGE_REQUIRED" });
    }
    try {
      const prices = await resolvePrices(value.rawPrices);
      const image = await agentHubStorage.upload(req.file);
      const agent = await agentHubRepository.create({
        ...value,
        prices,
        imageKey: image.key,
        imageMime: image.mime,
        createdBy: String(req.user?.sub ?? ""),
      });
      return success(res, { status: 201, message: "Agent saved", data: { agent } });
    } catch (err) {
      return sendAppError(res, err);
    }
  }),

  /** Edit: same fields as create; the image is optional (keeps the current one). */
  update: asyncHandler(async (req, res) => {
    const existing = await agentHubRepository.findRaw(req.params.id);
    if (!existing) return fail(res, { status: 404, message: "Agent not found", code: "NOT_FOUND" });
    const { value, error } = readAgentBody(req.body);
    if (error) return fail(res, { status: 422, message: error, code: "VALIDATION_ERROR" });
    try {
      const prices = await resolvePrices(value.rawPrices);
      const image = req.file ? await agentHubStorage.upload(req.file) : null;
      const agent = await agentHubRepository.update(existing.id, {
        ...value,
        prices,
        imageKey: image?.key,
        imageMime: image?.mime,
      });
      return success(res, { message: "Agent updated", data: { agent } });
    } catch (err) {
      return sendAppError(res, err);
    }
  }),

  setStatus: asyncHandler(async (req, res) => {
    if (typeof req.body?.active !== "boolean") {
      return fail(res, { status: 422, message: "active must be true or false", code: "VALIDATION_ERROR" });
    }
    const agent = await agentHubRepository.setActive(req.params.id, req.body.active);
    if (!agent) return fail(res, { status: 404, message: "Agent not found", code: "NOT_FOUND" });
    return success(res, { message: agent.active ? "Agent activated" : "Agent deactivated", data: { agent } });
  }),

  remove: asyncHandler(async (req, res) => {
    const existing = await agentHubRepository.findRaw(req.params.id);
    if (!existing) return fail(res, { status: 404, message: "Agent not found", code: "NOT_FOUND" });
    // Companies with a running plan would lose access, so they must be handled first.
    const subscribers = await countActiveSubscribers(existing.id);
    if (subscribers > 0) {
      return fail(res, {
        status: 409,
        message: `${subscribers} compan${subscribers === 1 ? "y has" : "ies have"} an active plan for this agent. Set it Inactive instead.`,
        code: "AGENT_IN_USE",
      });
    }
    await agentHubRepository.remove(existing.id);
    return success(res, { message: "Agent deleted", data: { id: String(existing.id) } });
  }),

  /** Public (used by <img>): streams the agent image from the private bucket. */
  image: asyncHandler(async (req, res) => {
    const row = await agentHubRepository.findRaw(req.params.id);
    if (!row?.image_key) return res.status(404).end();
    try {
      const file = await agentHubStorage.get(row.image_key);
      res.setHeader("Content-Type", row.image_mime || file.contentType);
      res.setHeader("Cache-Control", "public, max-age=86400");
      res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
      file.body.pipe(res);
    } catch (error) {
      if (error?.name === "NoSuchKey" || error?.$metadata?.httpStatusCode === 404) return res.status(404).end();
      throw error;
    }
  }),
};
