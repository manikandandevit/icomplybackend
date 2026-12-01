import { asyncHandler } from "../../core/middleware/asyncHandler.js";
import { fail, success } from "../../core/utils/response.js";
import { AppError } from "../../core/errors/AppError.js";
import { askAi, runWithTokenTracker } from "../AiChat/aiChat.provider.js";
import { HUMOR_LEVELS, companyAgentsRepository } from "./companyAgents.repository.js";
import { answerCommonQuestion } from "./commonAgent.js";
import { answerEmployeeRequest, resultReply } from "../AiChat/employeeAgent.js";
import { caEmployeesRepository } from "../CAEmployees/caEmployees.repository.js";
import { caEstablishmentsRepository } from "../CAEstablishments/caEstablishments.repository.js";
import { resolveZone, todayIn } from "../../core/utils/timezone.js";
import { answerAttendanceMessage, hasAttendanceCapability, isAttendanceAction, runAttendanceAction } from "./attendanceAgent.js";
import { answerOvertimeMessage, hasOvertimeCapability, isOvertimeAction, runOvertimeAction } from "./overtimeAgent.js";
import { answerPayrollMessage, completePayrollRun, hasPayrollCapability, isPayrollAction, recheckPayrollRun, runPayrollAction } from "./payrollAgent.js";
import { personalityRules, styleReply } from "./agentStyle.js";
import { answerLeaveMessage, hasLeaveCapability, parseMessage, runLeaveAction, topicAllowed, topicLabel } from "./leaveAgent.js";
import { getCompanyAgentsSummary } from "./companyAgents.summary.js";

const LANGUAGES = { en: "English", ms: "Malay (Bahasa Melayu)", zh: "Mandarin Chinese (Simplified Chinese characters)" };
const MAX_HISTORY = 20;
const MAX_CHARS = 4000;

// Simple per-company limit so one company can't burn the AI quota.
const hits = new Map();
const checkRateLimit = (companyId) => {
  const now = Date.now();
  const recent = (hits.get(companyId) || []).filter((t) => now - t < 60_000);
  if (recent.length >= 20) throw new AppError("Too many messages in a minute. Please wait a moment.", 429, "TOO_MANY_REQUESTS");
  recent.push(now);
  hits.set(companyId, recent);
};

/** The agent's own instructions, built from what the company set up. */
const agentPrompt = (agent, languageName) =>
  [
    `You are "${agent.name}", an AI agent inside iHRConnectz, an HRMS and payroll platform used by companies in Singapore, Malaysia, Indonesia and India.`,
    agent.description ? `Your purpose (set by the company): ${agent.description}` : "",
    `Your areas: ${agent.capabilities.join(", ")}${agent.capabilities.includes("HRMS") ? " (HRMS includes Employee Master — adding / editing employees, bank / education / family details and documents — plus Leave, Attendance and Overtime)" : ""}. Talk ONLY about these areas. If asked about another HR module or general knowledge, reply in one line that you handle ${agent.capabilities.join(", ")} only. Questions about the company's establishments or employees (lists, names, counts, details) are open to every agent: never refuse them — ask the user to say a little more (which establishment / employee) instead. When asked what you can do, describe only these areas.`,
    "Rules:",
    "- Answer only what is asked, short and clear.",
    ...personalityRules(agent.humorLevel).map((r) => `- ${r}`),
    agent.capabilities.includes("Leave") || agent.capabilities.includes("HRMS")
      ? "- Leave work (apply, status, cancel, revoke, approve, reject) is done by the system when the user asks with an employee code; if a leave request is unclear, ask for the employee code, leave type, dates and reason."
      : "",
    "- Establishment and employee details are answered by the system from the database.",
    agent.capabilities.includes("Attendance") || agent.capabilities.includes("HRMS")
      ? "- Attendance work (view, reports, check-in / check-out, edit times, regularization apply / approve / reject / cancel) is done by the system when the user asks with an employee code and date(s)."
      : "",
    agent.capabilities.includes("Overtime") || agent.capabilities.includes("HRMS")
      ? "- Overtime work (OT lists, reports, apply, approve, reject, cancel) is done by the system when the user asks with employee codes (or all) and date(s)."
      : "",
    agent.capabilities.includes("Payroll")
      ? "- Payroll work (summaries, reports, comparisons, running payroll after pending checks, sending payslips) is done by the system when the user asks for a month and establishment."
      : "",
    "- You do not have access to this company's other live data yet. Never invent employee names, numbers, balances, salaries or dates; if the answer needs company data, say you can't see it yet.",
    "- You cannot take actions (approve, run, send, change) yet; never say you did.",
    "- Use a short list only when the user asks for steps or several items.",
    `- Reply ONLY in ${languageName}, whatever language the user writes in.`,
  ]
    .filter(Boolean)
    .join("\n");

/** Capabilities a company agent can have (HRMS already covers Leave, Attendance and Overtime). */
const CAPABILITIES = ["HRMS", "Payroll", "Leave", "Attendance", "Overtime", "Recruitment", "Onboarding", "Offboarding"];
const COVERED_BY_HRMS = ["Leave", "Attendance", "Overtime"];

const isId = (v) => /^\d+$/.test(String(v || ""));

/** Capture token usage from all askAi() calls in one agent request and persist to the agent. */
const trackAgentTokens = (req, agent, fn) => {
  const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  return runWithTokenTracker(
    (u) => {
      usage.promptTokens += Number(u?.promptTokens) || 0;
      usage.completionTokens += Number(u?.completionTokens) || 0;
      usage.totalTokens += Number(u?.totalTokens) || 0;
    },
    fn,
  ).finally(() => {
    if (usage.totalTokens > 0) {
      void companyAgentsRepository.addTokens(req.companyId, agent.id, usage).catch(() => {});
    }
  });
};

/** Whose chats these are: the signed-in admin / user / employee (never shared between people). */
const chatOwner = (req) =>
  req.caUserId ? `user:${req.caUserId}` : req.employeeId ? `emp:${req.employeeId}` : `owner:${req.companyId}`;

const invalid = (message) => ({ error: { status: 422, message, code: "VALIDATION_ERROR" } });

/** Checks name / description / capabilities from the request body. */
const readInput = async (req, excludeId) => {
  const body = req.body || {};
  const name = String(body.name || "").trim().replace(/\s+/g, " ");
  const description = String(body.description || "").trim();
  let capabilities = [...new Set((Array.isArray(body.capabilities) ? body.capabilities : []).map(String))].filter((c) =>
    CAPABILITIES.includes(c),
  );
  if (capabilities.includes("HRMS")) capabilities = capabilities.filter((c) => !COVERED_BY_HRMS.includes(c));

  if (!name) return invalid("Enter the agent name");
  if (name.length > 80) return invalid("Agent name must be 80 characters or fewer");
  if (description.length > 500) return invalid("Description must be 500 characters or fewer");
  if (!capabilities.length) return invalid("Select at least one capability");
  const humorLevel = HUMOR_LEVELS.includes(body.humorLevel) ? body.humorLevel : "friendly";
  if (await companyAgentsRepository.findByName(req.companyId, name, excludeId)) {
    return { error: { status: 409, message: `An agent named "${name}" already exists`, code: "DUPLICATE" } };
  }
  return { value: { name, description, capabilities, humorLevel } };
};

export const companyAgentsController = {
  list: asyncHandler(async (req, res) => {
    const agents = await companyAgentsRepository.list(req.companyId);
    return success(res, { message: "Agents loaded", data: { agents } });
  }),

  summary: asyncHandler(async (req, res) => {
    const data = await getCompanyAgentsSummary(req.companyId);
    return success(res, { message: "Agents summary loaded", data });
  }),

  create: asyncHandler(async (req, res) => {
    const input = await readInput(req, null);
    if (input.error) return fail(res, input.error);
    const agent = await companyAgentsRepository.create(req.companyId, {
      ...input.value,
      createdBy: req.actorName || req.user?.name || "",
    });
    return success(res, { status: 201, message: "Agent created", data: { agent } });
  }),

  update: asyncHandler(async (req, res) => {
    if (!isId(req.params.id)) return fail(res, { status: 404, message: "Agent not found", code: "NOT_FOUND" });
    const input = await readInput(req, req.params.id);
    if (input.error) return fail(res, input.error);
    const agent = await companyAgentsRepository.update(req.companyId, req.params.id, input.value);
    if (!agent) return fail(res, { status: 404, message: "Agent not found", code: "NOT_FOUND" });
    return success(res, { message: "Agent updated", data: { agent } });
  }),

  setActive: asyncHandler(async (req, res) => {
    if (!isId(req.params.id)) return fail(res, { status: 404, message: "Agent not found", code: "NOT_FOUND" });
    const agent = await companyAgentsRepository.setActive(req.companyId, req.params.id, req.body?.isActive === true);
    if (!agent) return fail(res, { status: 404, message: "Agent not found", code: "NOT_FOUND" });
    return success(res, { message: agent.isActive ? "Agent activated" : "Agent paused", data: { agent } });
  }),

  /** Opening message of a new chat: the agent starts the conversation (its personality, its language). */
  greet: asyncHandler(async (req, res) => {
    if (!isId(req.params.id)) return fail(res, { status: 404, message: "Agent not found", code: "NOT_FOUND" });
    const agent = await companyAgentsRepository.findById(req.companyId, req.params.id);
    if (!agent) return fail(res, { status: 404, message: "Agent not found", code: "NOT_FOUND" });
    if (!agent.isActive) return fail(res, { status: 409, message: `${agent.name} is paused. Turn it on to chat.`, code: "AGENT_PAUSED" });
    return trackAgentTokens(req, agent, async () => {
    const language = LANGUAGES[req.body?.language] ? req.body.language : "en";
    const areas = agent.capabilities
      .map((c) => (c === "HRMS" ? "HRMS (employee master: add / edit employees, bank / education / family details, documents; leave; attendance; overtime)" : c))
      .join(", ");
    const fallback = {
      en: `Hi! 👋 I'm ${agent.name}. I can help with ${areas}, plus establishment and employee details. What shall we do first?`,
      ms: `Hai! 👋 Saya ${agent.name}. Saya boleh bantu dengan ${areas}, serta butiran establishment dan pekerja. Nak mula dengan apa?`,
      zh: `你好！👋 我是 ${agent.name}。我可以帮你处理 ${areas}，以及公司和员工信息。我们先做什么？`,
    }[language];
    let reply = fallback;
    try {
      checkRateLimit(String(req.companyId));
      const leave = agent.capabilities.includes("Leave") || agent.capabilities.includes("HRMS");
      const out = await askAi(
        [
          `You are "${agent.name}", an AI agent in iHRConnectz (HRMS and payroll). A company admin just opened a new chat with you. YOU start the conversation.`,
          agent.description ? `Your purpose: ${agent.description}` : "",
          `Your areas: ${areas}. You can also answer establishment and employee details.`,
          ...personalityRules(agent.humorLevel).map((r) => `- ${r}`),
          `Write the opening message in ${LANGUAGES[language]} only: greet, say in one line what you can do (only your areas), then give 2 short example requests the admin can try${leave ? " (e.g. applying leave for an employee code, checking leave balance, listing pending requests)" : ""}, and invite them to start.`,
          "Mention ONLY your areas above — never payroll, recruitment or anything not listed.",
          "Max 4 short lines. No made-up employee names, codes, numbers or dates in the examples (use placeholders like an employee code). Reply with the message text only.",
        ]
          .filter(Boolean)
          .join("\n"),
        [{ role: "user", content: "(new chat opened)" }],
        { maxTokens: 300, temperature: agent.humorLevel === "professional" ? 0.4 : 0.95 },
      );
      if (typeof out === "string" && out.trim()) reply = out.trim();
    } catch {
      reply = fallback;
    }
    return success(res, { message: "Agent greeted", data: { reply } });
    });
  }),

  /** Chat with one agent (AI provider from .env: AI_BASE_URL / API_KEY / AI_MODEL / AI_PROVIDER). */
  chat: asyncHandler(async (req, res) => {
    if (!isId(req.params.id)) return fail(res, { status: 404, message: "Agent not found", code: "NOT_FOUND" });
    const agent = await companyAgentsRepository.findById(req.companyId, req.params.id);
    if (!agent) return fail(res, { status: 404, message: "Agent not found", code: "NOT_FOUND" });
    if (!agent.isActive) return fail(res, { status: 409, message: `${agent.name} is paused. Turn it on to chat.`, code: "AGENT_PAUSED" });

    const body = req.body || {};
    const language = LANGUAGES[body.language] ? body.language : "en";
    const history = (Array.isArray(body.messages) ? body.messages : [])
      .filter((m) => (m?.role === "user" || m?.role === "assistant") && typeof m.content === "string" && m.content.trim())
      .slice(-MAX_HISTORY)
      .map((m) => ({ role: m.role, content: m.content.trim().slice(0, MAX_CHARS) }));
    if (!history.length || history[history.length - 1].role !== "user") {
      return fail(res, { status: 400, message: "Type a message", code: "BAD_REQUEST" });
    }
    checkRateLimit(String(req.companyId));
    return trackAgentTokens(req, agent, async () => {
    const style = { level: agent.humorLevel, history };

    // 1. What is the message about? Topics outside the agent's capabilities are refused here (not left to the AI).
    // "Today" in the company's time zone (first establishment), not the server's UTC date.
    const ests = await caEstablishmentsRepository.listByCreator(req.companyId).catch(() => []);
    const today = todayIn(resolveZone(ests[0]?.timezone || ests[0]?.countryName || ests[0]?.countryId));
    const parsed = await parseMessage(history, today);
    const topic = parsed?.topic || "general";
    if (!topicAllowed(agent, topic)) {
      const reply = `I'm ${agent.name} and I handle ${agent.capabilities.join(", ")} only, so I can't help with ${topicLabel(topic).toLowerCase()}. Please use an agent with the ${topicLabel(topic)} capability.`;
      return success(res, { message: "Agent replied", data: await styleReply({ reply }, language, style) });
    }

    // 2. HRMS: Employee Master changes (add, edit, status, manager, password, document, bank / education / family / referral).
    if (parsed?.employeeChange && agent.capabilities.includes("HRMS")) {
      const change = await answerEmployeeRequest(req.companyId, history, language).catch(() => null);
      if (change) {
        const styled = await styleReply({ reply: change.reply }, language, style);
        return success(res, { message: "Agent replied", data: { reply: styled.reply, ...(change.action ? { employeeAction: change.action } : {}) } });
      }
    }
    if (parsed?.employeeChange && !agent.capabilities.includes("HRMS")) {
      const reply = `I'm ${agent.name} and I can't change employee master data. Please use an agent with the HRMS capability.`;
      return success(res, { message: "Agent replied", data: await styleReply({ reply }, language, style) });
    }

    // 3. Common to every agent: establishments, headcount, employee list / details.
    const common = await answerCommonQuestion(req, parsed);
    if (common) return success(res, { message: "Agent replied", data: await styleReply(common, language, style) });

    // HRMS: an employee message the first read didn't mark as a change ("can I add employee?") — check once more.
    if (parsed?.topic === "employee" && !parsed.employeeChange && agent.capabilities.includes("HRMS")) {
      const change = await answerEmployeeRequest(req.companyId, history, language).catch(() => null);
      if (change) {
        const styled = await styleReply({ reply: change.reply }, language, style);
        return success(res, { message: "Agent replied", data: { reply: styled.reply, ...(change.action ? { employeeAction: change.action } : {}) } });
      }
    }

    // 3. Leave capability: real leave work through the Leave services (as Company Admin).
    if (hasLeaveCapability(agent)) {
      const leave = await answerLeaveMessage(req, agent, parsed);
      if (leave) return success(res, { message: "Agent replied", data: await styleReply(leave, language, style) });
    }

    // 4. Attendance capability: view / reports / check-in-out / edit time / regularization (as Company Admin).
    if (hasAttendanceCapability(agent)) {
      const attendance = await answerAttendanceMessage(req, agent, parsed);
      if (attendance) return success(res, { message: "Agent replied", data: await styleReply(attendance, language, style) });
    }

    // 5. Overtime capability: OT list / reports / apply / approve / reject / cancel (as Company Admin).
    if (hasOvertimeCapability(agent)) {
      const overtime = await answerOvertimeMessage(req, agent, parsed);
      if (overtime) return success(res, { message: "Agent replied", data: await styleReply(overtime, language, style) });
    }

    // 6. Payroll capability: questions / reports (PDF) / comparisons / run (after pending checks) / payslips.
    if (hasPayrollCapability(agent)) {
      const payroll = await answerPayrollMessage(req, agent, parsed, history, language);
      if (payroll) return success(res, { message: "Agent replied", data: await styleReply(payroll, language, style) });
    }

    // Nothing matched: read the last message once more on its own (older turns can mislead the first read),
    // so an establishment / employee question with odd wording or typos still gets the real answer.
    if (!parsed || parsed.topic === "general") {
      const again = await parseMessage(history.slice(-1), today).catch(() => null);
      if (again?.topic === "employee") {
        if (again.employeeChange && agent.capabilities.includes("HRMS")) {
          const change = await answerEmployeeRequest(req.companyId, history, language).catch(() => null);
          if (change) {
            const styled = await styleReply({ reply: change.reply }, language, style);
            return success(res, { message: "Agent replied", data: { reply: styled.reply, ...(change.action ? { employeeAction: change.action } : {}) } });
          }
        }
        const retry = await answerCommonQuestion(req, again);
        if (retry) return success(res, { message: "Agent replied", data: await styleReply(retry, language, style) });
      }
    }

    const reply = await askAi(agentPrompt(agent, LANGUAGES[language]), history, { maxTokens: 800, temperature: 0.8 });
    return success(res, { message: "Agent replied", data: { reply } });
    });
  }),

  /** Runs a leave action the user approved in the chat card. */
  leaveAction: asyncHandler(async (req, res) => {
    if (!isId(req.params.id)) return fail(res, { status: 404, message: "Agent not found", code: "NOT_FOUND" });
    const agent = await companyAgentsRepository.findById(req.companyId, req.params.id);
    if (!agent) return fail(res, { status: 404, message: "Agent not found", code: "NOT_FOUND" });
    if (!agent.isActive) return fail(res, { status: 409, message: `${agent.name} is paused. Turn it on first.`, code: "AGENT_PAUSED" });
    const type = String(req.body?.type || "");
    const attendance = isAttendanceAction(type);
    const overtime = isOvertimeAction(type);
    const payroll = isPayrollAction(type);
    if (payroll && !hasPayrollCapability(agent)) {
      return fail(res, { status: 403, message: `${agent.name} doesn't have the Payroll capability.`, code: "FORBIDDEN" });
    }
    if (attendance && !hasAttendanceCapability(agent)) {
      return fail(res, { status: 403, message: `${agent.name} doesn't have the Attendance capability.`, code: "FORBIDDEN" });
    }
    if (overtime && !hasOvertimeCapability(agent)) {
      return fail(res, { status: 403, message: `${agent.name} doesn't have the Overtime capability.`, code: "FORBIDDEN" });
    }
    if (!attendance && !overtime && !payroll && !hasLeaveCapability(agent)) return fail(res, { status: 403, message: `${agent.name} doesn't have the Leave capability.`, code: "FORBIDDEN" });
    return trackAgentTokens(req, agent, async () => {
    const language = LANGUAGES[req.body?.language] ? req.body.language : "en";
    const audit = (result, ok) =>
      companyAgentsRepository
        .logAction(req.companyId, agent, {
          type,
          performedBy: req.actorName || "Company Admin",
          details: { payload: req.body?.payload || {}, reason: String(req.body?.reason || "").slice(0, 500), attachment: req.body?.attachment?.name || null },
          result,
          ok,
        })
        .catch((error) => console.error("[AI agent] audit log failed", error?.message || error));
    try {
      const reply = attendance
        ? await runAttendanceAction(req, type, req.body?.payload, req.body?.reason, agent.name)
        : overtime
          ? await runOvertimeAction(req, type, req.body?.payload, req.body?.reason, agent.name)
          : payroll
            ? await runPayrollAction(req, type, req.body?.payload)
            : await runLeaveAction(req, type, req.body?.payload, req.body?.reason, agent.name, req.body?.attachment);
      await audit(reply, true);
      return success(res, { message: "Done", data: await styleReply({ reply }, language, { level: agent.humorLevel }) });
    } catch (error) {
      if (error instanceof AppError) {
        await audit(error.message, false);
        return fail(res, { status: error.statusCode, message: error.message, code: error.code });
      }
      throw error;
    }
    });
  }),

  /**
   * Payroll run from the chat. phase "check": re-check pending requests right before the browser runs it.
   * phase "result": the browser finished (same calculation as Run Payroll) → short result + audit log.
   */
  payrollRun: asyncHandler(async (req, res) => {
    if (!isId(req.params.id)) return fail(res, { status: 404, message: "Agent not found", code: "NOT_FOUND" });
    const agent = await companyAgentsRepository.findById(req.companyId, req.params.id);
    if (!agent) return fail(res, { status: 404, message: "Agent not found", code: "NOT_FOUND" });
    if (!agent.isActive) return fail(res, { status: 409, message: `${agent.name} is paused. Turn it on first.`, code: "AGENT_PAUSED" });
    if (!hasPayrollCapability(agent)) return fail(res, { status: 403, message: `${agent.name} doesn't have the Payroll capability.`, code: "FORBIDDEN" });
    return trackAgentTokens(req, agent, async () => {
    const action = req.body?.payload || {};
    const language = LANGUAGES[req.body?.language] ? req.body.language : "en";
    if (req.body?.phase === "check") {
      const check = await recheckPayrollRun(req, action);
      if (check.ok) return success(res, { message: "Ready", data: { ok: true } });
      return success(res, { message: "Blocked", data: { ok: false, reply: (await styleReply({ reply: check.reply }, language, { level: agent.humorLevel })).reply } });
    }
    const result = req.body?.result || {};
    const reply = await completePayrollRun(req, action, result);
    await companyAgentsRepository
      .logAction(req.companyId, agent, {
        type: "payroll_run",
        performedBy: req.actorName || "Company Admin",
        details: { payload: action },
        result: reply,
        ok: Boolean(result.ok),
      })
      .catch((error) => console.error("[AI agent] audit log failed", error?.message || error));
    return success(res, { message: "Done", data: await styleReply({ reply }, language, { level: agent.humorLevel }) });
    });
  }),

  /** An Employee Master card finished in the browser (same APIs as the Employee Master page): result line + audit. */
  employeeResult: asyncHandler(async (req, res) => {
    if (!isId(req.params.id)) return fail(res, { status: 404, message: "Agent not found", code: "NOT_FOUND" });
    const agent = await companyAgentsRepository.findById(req.companyId, req.params.id);
    if (!agent) return fail(res, { status: 404, message: "Agent not found", code: "NOT_FOUND" });
    if (!agent.capabilities.includes("HRMS")) return fail(res, { status: 403, message: `${agent.name} doesn't have the HRMS capability.`, code: "FORBIDDEN" });
    return trackAgentTokens(req, agent, async () => {
    const language = LANGUAGES[req.body?.language] ? req.body.language : "en";
    const { kind, employeeId, detail } = req.body || {};
    const employee = employeeId ? await caEmployeesRepository.findById(employeeId, req.companyId).catch(() => null) : null;
    const reply =
      typeof req.body?.reply === "string" && req.body.reply.trim()
        ? req.body.reply.trim().slice(0, 500)
        : (employee && resultReply(String(kind || ""), employee, Array.isArray(detail) ? detail : [])) || "✅ Done.";
    await companyAgentsRepository
      .logAction(req.companyId, agent, {
        type: `employee_${String(kind || "change").slice(0, 40)}`,
        performedBy: req.actorName || "Company Admin",
        details: { employeeId: employeeId || null, employeeCode: employee?.employeeCode || null, detail: Array.isArray(detail) ? detail.slice(0, 12) : [] },
        result: reply,
        ok: true,
      })
      .catch((error) => console.error("[AI agent] audit log failed", error?.message || error));
    return success(res, { message: "Done", data: await styleReply({ reply }, language, { level: agent.humorLevel }) });
    });
  }),

  /* ─── Saved chats (per user, per agent) so they follow the user to any device ─── */
  chats: asyncHandler(async (req, res) => {
    if (!isId(req.params.id)) return fail(res, { status: 404, message: "Agent not found", code: "NOT_FOUND" });
    const sessions = await companyAgentsRepository.listChats(req.companyId, req.params.id, chatOwner(req));
    return success(res, { message: "Chats loaded", data: { sessions } });
  }),

  saveChat: asyncHandler(async (req, res) => {
    if (!isId(req.params.id) || !isId(req.params.sessionId)) return fail(res, { status: 404, message: "Chat not found", code: "NOT_FOUND" });
    const body = req.body || {};
    // Keep chats small: finished messages only, last 200, no giant payloads.
    const messages = (Array.isArray(body.messages) ? body.messages : []).filter((m) => m && !m.loading).slice(-200);
    const json = JSON.stringify(messages);
    if (json.length > 2_000_000) return fail(res, { status: 413, message: "This chat is too large to save", code: "TOO_LARGE" });
    await companyAgentsRepository.saveChat(req.companyId, req.params.id, chatOwner(req), {
      id: req.params.sessionId,
      title: String(body.title || "").slice(0, 120),
      messages,
      updatedAt: Number(body.updatedAt) || Date.now(),
    });
    return success(res, { message: "Chat saved", data: { ok: true } });
  }),

  deleteChat: asyncHandler(async (req, res) => {
    if (!isId(req.params.id) || !isId(req.params.sessionId)) return fail(res, { status: 404, message: "Chat not found", code: "NOT_FOUND" });
    await companyAgentsRepository.deleteChat(req.companyId, req.params.id, chatOwner(req), req.params.sessionId);
    return success(res, { message: "Chat deleted", data: { ok: true } });
  }),

  /** What this agent did (audit log). */
  actions: asyncHandler(async (req, res) => {
    if (!isId(req.params.id)) return fail(res, { status: 404, message: "Agent not found", code: "NOT_FOUND" });
    const agent = await companyAgentsRepository.findById(req.companyId, req.params.id);
    if (!agent) return fail(res, { status: 404, message: "Agent not found", code: "NOT_FOUND" });
    const actions = await companyAgentsRepository.listActions(req.companyId, req.params.id, req.query?.limit);
    return success(res, { message: "Activity loaded", data: { actions } });
  }),

  remove: asyncHandler(async (req, res) => {
    if (!isId(req.params.id)) return fail(res, { status: 404, message: "Agent not found", code: "NOT_FOUND" });
    const deleted = await companyAgentsRepository.remove(req.companyId, req.params.id);
    if (!deleted) return fail(res, { status: 404, message: "Agent not found", code: "NOT_FOUND" });
    return success(res, { message: "Agent deleted", data: { id: String(req.params.id) } });
  }),
};
