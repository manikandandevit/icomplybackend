import { AppError } from "../../core/errors/AppError.js";
import { askAi } from "./aiChat.provider.js";
import { answerPayrollQuestion } from "./payrollAssistant.js";
import { answerEmployeeRequest } from "./employeeAgent.js";

const LANGUAGES = {
  en: "English",
  ms: "Malay (Bahasa Melayu)",
  zh: "Mandarin Chinese (Simplified Chinese characters)",
};

const MAX_HISTORY = 20;
const MAX_CHARS = 4000;

// Simple per-company limit so one company can't burn the AI quota.
const WINDOW_MS = 60 * 1000;
const MAX_PER_WINDOW = 20;
const hits = new Map();

const checkRateLimit = (companyId) => {
  const now = Date.now();
  const recent = (hits.get(companyId) || []).filter((t) => now - t < WINDOW_MS);
  if (recent.length >= MAX_PER_WINDOW) {
    throw new AppError("Too many questions in a minute. Please wait a moment.", 429, "TOO_MANY_REQUESTS");
  }
  recent.push(now);
  hits.set(companyId, recent);
};

const systemPrompt = (languageName) =>
  [
    "You are the AI Assistant inside iHRConnectz, an HRMS and payroll platform used by companies in Singapore and Malaysia.",
    "Answer ONLY the exact question asked. Nothing more.",
    "Rules:",
    "- Keep it as short as possible. A simple question gets one or two sentences.",
    "- No greetings, no introductions, no small talk, no filler.",
    "- Do not add extra tips, background, examples, warnings or related information unless the user asks for them.",
    "- Do not ask follow-up questions and do not offer more help at the end.",
    "- Do not repeat the question back.",
    "- Use a short list only when the question itself asks for several items or steps.",
    "- If the user only greets (e.g. 'hi'), reply with one short greeting line.",
    "- If you are not sure of an answer, say so in one line.",
    "- Never state payroll amounts or figures yourself; the system shows them from the database.",
    "- You cannot run payroll, send emails or take any action yourself. Never say something is being processed, run, generated or sent.",
    `- Reply ONLY in ${languageName}, whatever language the user writes in.`,
  ].join("\n");

export const aiChatService = {
  async chat(companyId, body) {
    const language = LANGUAGES[body?.language] ? body.language : "en";
    const history = (Array.isArray(body?.messages) ? body.messages : [])
      .filter((m) => (m?.role === "user" || m?.role === "assistant") && typeof m.content === "string" && m.content.trim())
      .slice(-MAX_HISTORY)
      .map((m) => ({ role: m.role, content: m.content.trim().slice(0, MAX_CHARS) }));

    if (history.length === 0 || history[history.length - 1].role !== "user") {
      throw new AppError("Type a question to ask the AI", 400, "BAD_REQUEST");
    }
    checkRateLimit(String(companyId));

    // Payroll questions are answered from the payroll data mart (exact numbers).
    // The user's time zone (for run dates); ignored when not a valid IANA zone.
    let timeZone;
    try {
      const tz = String(body?.timeZone || "");
      if (tz && /^[A-Za-z_]+(\/[A-Za-z0-9_+-]+)*$/.test(tz)) {
        new Intl.DateTimeFormat("en", { timeZone: tz });
        timeZone = tz;
      }
    } catch {
      timeZone = undefined;
    }
    // Employee master actions (add / edit / deactivate / manager / password / document) → action card.
    const employeeAction = await answerEmployeeRequest(companyId, history, language);
    if (employeeAction) return { ...employeeAction, language };

    const payroll = await answerPayrollQuestion(companyId, history, language, timeZone);
    if (payroll) {
      // No page link under answers.
      const { link, ...answer } = payroll;
      return { ...answer, language };
    }

    const reply = await askAi(systemPrompt(LANGUAGES[language]), history, { maxTokens: 600 });
    return { reply, language };
  },
};
