import { asyncHandler } from "../../core/middleware/asyncHandler.js";
import { fail, success } from "../../core/utils/response.js";
import { aiChatService } from "./aiChat.service.js";
import { aiChatHistory, userKeyOf } from "./aiChat.history.js";
import { agentState, completeRun, emailStep } from "./payrollAgent.js";
import { companyEstablishments, continueRun } from "./payrollAssistant.js";
import { changeEmployeePassword, passwordProblem, resultReply } from "./employeeAgent.js";
import { caEmployeesService } from "../CAEmployees/caEmployees.service.js";
import { employeeActorFromReq } from "../CAEmployees/caEmployees.controller.js";

/** Loads an employee of this company the user may see; null when not found / not allowed. */
const employeeFor = async (req, id) => {
  if (!/^\d+$/.test(String(id || ""))) return null;
  try {
    return await caEmployeesService.get(String(id), req.companyId, req.companyAccess, employeeActorFromReq(req));
  } catch {
    return null;
  }
};

export const aiChatController = {
  /** Ask the AI; the question and answer are saved to the chat (a new chat is created when needed). */
  chat: asyncHandler(async (req, res) => {
    const body = req.body || {};
    const userKey = userKeyOf(req);
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const question = [...messages].reverse().find((m) => m?.role === "user")?.content || "";
    let session = body.sessionId ? await aiChatHistory.findSession(req.companyId, userKey, body.sessionId) : null;

    // The agent may be waiting for an answer: which establishment to run, or who to email the report to.
    let pendingStep = null;
    if (session) {
      const state = await agentState.get(session.id);
      if (state?.step === "await_establishment") {
        const next = await continueRun(req.companyId, state, question, body.language);
        if (next?.skip) await agentState.set(session.id, null);
        else pendingStep = next;
      } else {
        pendingStep = await emailStep(req.companyId, session.id, question, req.actorName);
      }
    }
    const { state: nextState, ...data } = pendingStep || (await aiChatService.chat(req.companyId, body));
    try {
      if (!session) session = await aiChatHistory.createSession(req.companyId, userKey, question);
      // Remember what the agent now waits for (undefined = leave as is, null = clear).
      if (nextState !== undefined) await agentState.set(session.id, nextState);
      await aiChatHistory.addExchange(session.id, question, data);
    } catch (error) {
      console.error("[AI chat] could not save history", error?.message || error);
    }
    return success(res, { message: "AI answered", data: { ...data, sessionId: session?.id || null } });
  }),

  /** The browser finished running payroll for an approved agent action. */
  runResult: asyncHandler(async (req, res) => {
    const { sessionId, action, result } = req.body || {};
    const session = await aiChatHistory.findSession(req.companyId, userKeyOf(req), sessionId);
    if (!session) return fail(res, { status: 404, message: "Chat not found", code: "NOT_FOUND" });
    // The establishment must belong to this company.
    const ests = await companyEstablishments(req.companyId);
    const est = ests.find((e) => e.id === String(action?.establishmentId || ""));
    if (!est || !action?.month || !action?.year) {
      return fail(res, { status: 422, message: "Invalid payroll action", code: "VALIDATION_ERROR" });
    }
    const data = await completeRun(
      req.companyId,
      session.id,
      { establishmentId: est.id, establishmentName: est.name, month: String(action.month), year: String(action.year) },
      { ok: result?.ok === true, message: String(result?.message || "").slice(0, 300) },
      req.actorName,
    );
    try {
      await aiChatHistory.addAssistant(session.id, data);
    } catch (error) {
      console.error("[AI chat] could not save agent result", error?.message || error);
    }
    return success(res, { message: "Payroll run recorded", data: { ...data, sessionId: session.id } });
  }),

  /** Sets an employee's password from the chat card. The password never goes to the AI or the chat history. */
  employeePassword: asyncHandler(async (req, res) => {
    const { sessionId, employeeId, password } = req.body || {};
    const problem = passwordProblem(password);
    if (problem) return fail(res, { status: 422, message: problem, code: "VALIDATION_ERROR" });
    const employee = await employeeFor(req, employeeId);
    if (!employee) return fail(res, { status: 404, message: "Employee not found", code: "NOT_FOUND" });
    const data = await changeEmployeePassword(req.companyId, employee, password);
    const session = sessionId ? await aiChatHistory.findSession(req.companyId, userKeyOf(req), sessionId) : null;
    if (session) {
      await aiChatHistory.addAssistant(session.id, data).catch((error) => console.error("[AI chat] could not save", error?.message || error));
    }
    return success(res, { message: "Password changed", data });
  }),

  /** The chat card changed an employee through the Employee Master APIs: record the result line. */
  employeeResult: asyncHandler(async (req, res) => {
    const { sessionId, kind, employeeId, detail } = req.body || {};
    const employee = await employeeFor(req, employeeId);
    if (!employee) return fail(res, { status: 404, message: "Employee not found", code: "NOT_FOUND" });
    const reply = resultReply(String(kind || ""), employee, detail);
    if (!reply) return fail(res, { status: 422, message: "Unknown result", code: "VALIDATION_ERROR" });
    const data = { reply };
    const session = sessionId ? await aiChatHistory.findSession(req.companyId, userKeyOf(req), sessionId) : null;
    if (session) {
      await aiChatHistory.addAssistant(session.id, data).catch((error) => console.error("[AI chat] could not save", error?.message || error));
    }
    return success(res, { message: "Recorded", data });
  }),

  sessions: asyncHandler(async (req, res) => {
    const sessions = await aiChatHistory.listSessions(req.companyId, userKeyOf(req));
    return success(res, { message: "Chats loaded", data: { sessions } });
  }),

  session: asyncHandler(async (req, res) => {
    const session = await aiChatHistory.findSession(req.companyId, userKeyOf(req), req.params.id);
    if (!session) return fail(res, { status: 404, message: "Chat not found", code: "NOT_FOUND" });
    const messages = await aiChatHistory.getMessages(session.id);
    return success(res, { message: "Chat loaded", data: { session, messages } });
  }),

  remove: asyncHandler(async (req, res) => {
    const deleted = await aiChatHistory.deleteSession(req.companyId, userKeyOf(req), req.params.id);
    if (!deleted) return fail(res, { status: 404, message: "Chat not found", code: "NOT_FOUND" });
    return success(res, { message: "Chat deleted", data: { id: String(req.params.id) } });
  }),
};
