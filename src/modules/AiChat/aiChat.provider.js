import { AsyncLocalStorage } from "node:async_hooks";
import { AppError } from "../../core/errors/AppError.js";

const tokenTracker = new AsyncLocalStorage();

/** Run an async handler while capturing token usage from any nested askAi() call. */
export const runWithTokenTracker = (onUsage, fn) => tokenTracker.run(onUsage, fn);

const reportUsage = (usage) => {
  const cb = tokenTracker.getStore();
  if (!cb || !usage) return;
  try {
    cb(usage);
  } catch {
    /* tracking must never break AI responses */
  }
};

/**
 * Talks to any LLM provider configured in .env:
 *   AI_BASE_URL  provider API address (e.g. https://api.groq.com/openai/v1)
 *   API_KEY      provider key
 *   AI_MODEL     model id (e.g. openai/gpt-oss-120b)
 *   AI_PROVIDER  "openai" (OpenAI-compatible, default) | "anthropic"
 */
export const aiConfig = () => ({
  baseUrl: String(process.env.AI_BASE_URL || "").trim().replace(/\/+$/, ""),
  apiKey: String(process.env.API_KEY || "").trim(),
  model: String(process.env.AI_MODEL || "").trim(),
  provider: String(process.env.AI_PROVIDER || "openai").trim().toLowerCase(),
});

const TIMEOUT_MS = 60 * 1000;

const callJson = async (url, headers, body) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const detail = data?.error?.message || data?.message || `HTTP ${response.status}`;
      console.error("[AI] Provider error:", response.status, detail);
      if (response.status === 401 || response.status === 403) {
        throw new AppError("AI key is invalid. Check API_KEY in the backend .env", 502, "AI_AUTH_FAILED");
      }
      if (response.status === 429) {
        throw new AppError("AI is busy right now (rate limit). Please try again in a minute.", 429, "AI_RATE_LIMIT");
      }
      throw new AppError("AI is unavailable right now. Please try again.", 502, "AI_PROVIDER_ERROR");
    }
    return data;
  } catch (error) {
    if (error instanceof AppError) throw error;
    if (error?.name === "AbortError") {
      throw new AppError("AI took too long to answer. Please try again.", 504, "AI_TIMEOUT");
    }
    console.error("[AI] Request failed:", error?.message || error);
    throw new AppError("Could not reach the AI service. Please try again.", 502, "AI_UNREACHABLE");
  } finally {
    clearTimeout(timer);
  }
};

/** OpenAI-compatible: OpenRouter, Groq, Gemini, OpenAI, DeepSeek, Mistral, Together, Ollama… */
const openAiCompatible = async ({ baseUrl, apiKey, model }, system, messages, opts = {}) => {
  const data = await callJson(
    `${baseUrl}/chat/completions`,
    { Authorization: `Bearer ${apiKey}` },
    {
      model,
      messages: [{ role: "system", content: system }, ...messages],
      temperature: opts.temperature ?? 0.2,
      ...(opts.maxTokens ? { max_tokens: opts.maxTokens } : {}),
      // Reasoning models (gpt-oss) think less → faster, fewer tokens.
      ...(opts.reasoningEffort && /gpt-oss/i.test(model) ? { reasoning_effort: opts.reasoningEffort } : {}),
    },
  );
  const promptTokens = Number(data?.usage?.prompt_tokens) || 0;
  const completionTokens = Number(data?.usage?.completion_tokens) || 0;
  const totalTokens = Number(data?.usage?.total_tokens) || promptTokens + completionTokens;
  if (totalTokens > 0) reportUsage({ promptTokens, completionTokens, totalTokens });
  return String(data?.choices?.[0]?.message?.content || "").trim();
};

/** Anthropic Messages API (Claude). */
const anthropic = async ({ baseUrl, apiKey, model }, system, messages, opts = {}) => {
  const data = await callJson(
    `${baseUrl || "https://api.anthropic.com/v1"}/messages`,
    { "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
    { model, system, messages, max_tokens: opts.maxTokens || 1024, temperature: opts.temperature ?? 0.2 },
  );
  const promptTokens = Number(data?.usage?.input_tokens) || 0;
  const completionTokens = Number(data?.usage?.output_tokens) || 0;
  const totalTokens = promptTokens + completionTokens;
  if (totalTokens > 0) reportUsage({ promptTokens, completionTokens, totalTokens });
  return (Array.isArray(data?.content) ? data.content : [])
    .filter((part) => part?.type === "text")
    .map((part) => part.text)
    .join("")
    .trim();
};

const ADAPTERS = { openai: openAiCompatible, anthropic };

export const askAi = async (system, messages, opts = {}) => {
  const config = aiConfig();
  if (!config.apiKey || !config.model || (!config.baseUrl && config.provider !== "anthropic")) {
    throw new AppError("AI is not configured. Set AI_BASE_URL, API_KEY and AI_MODEL in the backend .env", 503, "AI_NOT_CONFIGURED");
  }
  const adapter = ADAPTERS[config.provider] || openAiCompatible;
  const reply = await adapter(config, system, messages, opts);
  if (!reply) throw new AppError("AI returned an empty answer. Please try again.", 502, "AI_EMPTY");
  return reply;
};
