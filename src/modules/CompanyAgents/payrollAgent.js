import { AppError } from "../../core/errors/AppError.js";
import { db } from "../../core/db/pool.js";
import { prepareRun } from "../AiChat/payrollAgent.js";
import { answerPayrollQuestion } from "../AiChat/payrollAssistant.js";
import { MONTHS as MONTH_NAMES, martComponents, martRows, periodOf as martPeriodOf, syncPayrollMart } from "../AiChat/payrollMart.js";
import { caEmployeesRepository } from "../CAEmployees/caEmployees.repository.js";
import { caEstablishmentsRepository } from "../CAEstablishments/caEstablishments.repository.js";
import { caPayrollRunsRepository } from "../CAPayrollRuns/caPayrollRuns.repository.js";
import { caPayrollRunsService } from "../CAPayrollRuns/caPayrollRuns.service.js";
import { eachLimited, establishmentFilter, findEmployee, norm, plural, who } from "./attendanceAgent.js";

/**
 * Payroll capability for company agents.
 *  - Questions, summaries, reports (PDF) and comparisons → the existing payroll assistant (same data as Payroll History).
 *  - Run payroll → checks pending leave / revoke / OT / regularization for that month; runs only when nothing is
 *    pending, after approval, with the same calculation as the Run Payroll page (done in the browser).
 *  - Payslips → sends the saved payslips by email (all, a group, or employee codes), same PDF + mail as Payroll History.
 */

export const hasPayrollCapability = (agent) => agent.capabilities.includes("Payroll");

/* ───────────── Parse keys ───────────── */

export const PAYROLL_PROMPT_KEYS = [
  '"pay_action": for topic "payroll" only: "payslip" (send / email payslips to employees), "run" (run / process payroll), or "question" (anything else: summaries, reports, PDFs, comparisons, totals, history).',
  '"pay_month": for "payslip": the payroll month as "YYYY-MM" (e.g. "October 2026" → "2026-10", "last month" from today), or null.',
  'For "payslip" use the same "employee", "employees", "all", "establishment" and "department" keys.',
].join("\n");

export const cleanPayroll = (raw, topic) => ({
  payAction: topic === "payroll" ? (["payslip", "run"].includes(raw?.pay_action) ? raw.pay_action : "question") : "none",
  payMonth: /^\d{4}-(0[1-9]|1[0-2])$/.test(String(raw?.pay_month || "")) ? raw.pay_month : null,
});

/* ───────────── Helpers ───────────── */

const monthLabel = (ym) => `${MONTH_NAMES[Number(ym.slice(5, 7)) - 1]} ${ym.slice(0, 4)}`;
const money = (symbol, value) =>
  `${symbol || ""}${(Number(value) || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Latest saved run of an establishment for a month (month stored as its name). */
const runFor = async (companyId, establishmentId, ym) => {
  const { rows } = await db
    .query(
      `SELECT id, establishment_name, run_month, run_year, created_at FROM public.ca_payroll_runs
        WHERE created_by_company_id = $1 AND establishment_id = $2 AND LOWER(run_month) = LOWER($3) AND run_year::text = $4
        ORDER BY created_at DESC LIMIT 1`,
      [Number(companyId), Number(establishmentId), MONTH_NAMES[Number(ym.slice(5, 7)) - 1], ym.slice(0, 4)],
    )
    .catch(() => ({ rows: [] }));
  return rows[0] || null;
};

/** The assistant's run request → an approval card the agent chat understands. */
const runCard = (out) => {
  const a = out.action;
  return {
    reply: out.reply,
    action: {
      type: "payroll_run",
      title: "Run payroll",
      employee: a.establishmentName,
      rows: [
        { label: "Establishment", value: a.establishmentName },
        { label: "Month", value: `${a.month} ${a.year}` },
        { label: "Active employees", value: String(a.employees) },
        { label: "Pending requests", value: "None (leave, revoke, OT, regularization)" },
      ],
      note: `${a.rerun ? `${a.month} ${a.year} payroll was already run. Running again replaces it. ` : "Same calculation as the Run Payroll page. "}Keep this page open until it finishes.`,
      noteTone: a.rerun ? "warning" : "",
      confirmLabel: a.rerun ? "Re-run payroll" : "Run payroll",
      payload: { establishmentId: String(a.establishmentId), establishmentName: a.establishmentName, month: a.month, year: String(a.year), employees: a.employees, rerun: Boolean(a.rerun) },
    },
  };
};

/* ───────────── Answers ───────────── */

export const answerPayrollMessage = async (req, agent, q, history, language) => {
  if (!q || q.topic !== "payroll") return null;
  if (q.payAction === "payslip") return payslipCard(req, q);

  const out = await answerPayrollQuestion(req.companyId, history, language, "Asia/Singapore");
  if (!out) return null;
  if (out.action?.type === "run_payroll") return runCard(out);
  // Notes (e.g. "not run yet") are part of the answer text here.
  const notes = (out.notes || []).filter((n) => n && !String(out.reply || "").includes(n));
  return { reply: [out.reply, ...notes].filter(Boolean).join("\n"), ...(out.cards?.length ? { cards: out.cards } : {}) };
};

/** Payslip e-mails for a month: employee codes, everyone, or everyone in a group. */
const payslipCard = async (req, q) => {
  if (!q.payMonth) return { reply: "Which month's payslips should I send? (e.g. October 2026)" };
  const label = monthLabel(q.payMonth);

  const everyone = await caEmployeesRepository.list(req.companyId);
  const ests = await caEstablishmentsRepository.listByCreator(req.companyId);
  const est = establishmentFilter(ests, q.establishment);
  if (est && !est.found) return { reply: `I couldn't find an establishment or country called "${est.label}".` };

  const named = [...new Set([...(q.employees || []), ...(q.employee ? [q.employee] : [])])];
  const picked = [];
  const notFound = [];
  for (const text of named) {
    const found = findEmployee(everyone, text);
    if (found.many) return { reply: `Which employee do you mean by "${text}": ${found.many.map(who).join(", ")}? Please use employee codes.` };
    if (found.match) {
      if (!picked.some((e) => e.id === found.match.id)) picked.push(found.match);
    } else notFound.push(text);
  }
  if (named.length && !picked.length) return { reply: `I couldn't find employee${notFound.length === 1 ? "" : "s"} ${notFound.map((t) => `"${t}"`).join(", ")}.` };
  const groupText = `${est ? ` in ${est.label}` : ""}${q.department ? ` in the ${q.department} department` : ""}`;
  const inGroup = (e) => (!est || est.ids.has(String(e.establishmentId))) && (!q.department || norm(e.departmentName).includes(norm(q.department)));
  let targets = picked;
  if (!targets.length) {
    const group = everyone.filter(inGroup);
    if (!q.all) {
      if (est || q.department) return { reply: `Send ${label} payslips to everyone${groupText} (${plural(group.length, "employee")})? Say "all" to confirm, or give the employee codes.` };
      return { reply: `Who should get the ${label} payslips? Give the employee codes (e.g. EMP-MY-001, EMP-MY-002), or say "all" for everyone.` };
    }
    targets = group;
  }
  if (!targets.length) return { reply: `No employees${groupText}.` };

  // Group by establishment: each establishment has its own payroll run for the month.
  const byEst = new Map();
  for (const e of targets) {
    const k = String(e.establishmentId);
    if (!byEst.has(k)) byEst.set(k, []);
    byEst.get(k).push(e);
  }
  const sends = [];
  const rows = [];
  const skipped = [];
  for (const [estId, emps] of byEst) {
    const estName = ests.find((x) => String(x.id) === estId)?.name || emps[0].establishmentName || "—";
    const run = await runFor(req.companyId, estId, q.payMonth);
    if (!run) {
      skipped.push(`${estName}: ${label} payroll hasn't been run`);
      rows.push({ label: estName, value: `Skipped — ${label} payroll not run yet (${plural(emps.length, "employee")})` });
      continue;
    }
    const slips = await caPayrollRunsRepository.getPayslipsByRun(req.companyId, run.id);
    const withSlip = new Set(slips.map((p) => String(p.employeeId)));
    const ok = [];
    for (const e of emps) {
      if (!withSlip.has(String(e.id))) skipped.push(`${who(e)}: no ${label} payslip`);
      else if (!e.email) skipped.push(`${who(e)}: no email address`);
      else ok.push(e);
    }
    if (!ok.length) {
      rows.push({ label: estName, value: `Skipped — no payslips to send` });
      continue;
    }
    // Everyone in the run selected → one call for the whole run.
    const whole = ok.length === slips.length && slips.every((p) => ok.some((e) => String(e.id) === String(p.employeeId)));
    sends.push({ runId: String(run.id), employeeIds: whole ? null : ok.map((e) => e.id), count: ok.length });
    rows.push({
      label: estName,
      value: ok.length <= 5 ? ok.map(who).join(", ") : `${plural(ok.length, "employee")}`,
    });
  }
  const total = sends.reduce((n, s) => n + s.count, 0);
  const missing = notFound.length ? `Not found (skipped): ${notFound.join(", ")}.` : "";
  if (!total) return { reply: [`No ${label} payslips to send:`, ...skipped.slice(0, 20).map((s) => `• ${s}`), missing].filter(Boolean).join("\n") };
  return {
    reply: `Email ${label} payslips to ${plural(total, "employee")}?${skipped.length ? ` ${skipped.length} skipped.` : ""}${missing ? `\n${missing}` : ""}`,
    action: {
      type: "payroll_payslip",
      title: "Send payslips",
      employee: `${plural(total, "employee")}`,
      rows: [{ label: "Month", value: label }, ...rows],
      note: skipped.length ? `Skipped: ${skipped.slice(0, 6).join("; ")}${skipped.length > 6 ? ` and ${skipped.length - 6} more` : ""}` : "Each employee gets their payslip PDF by email.",
      noteTone: skipped.length ? "warning" : "",
      confirmLabel: `Send payslips (${total})`,
      payload: { month: q.payMonth, sends },
    },
  };
};

/* ───────────── Running ───────────── */

export const isPayrollAction = (type) => String(type || "").startsWith("payroll_");

/** Payslip e-mails (the payroll run itself happens in the browser; see completePayrollRun). */
export const runPayrollAction = async (req, type, payload) => {
  if (type !== "payroll_payslip") throw new AppError("Unknown action", 400, "BAD_REQUEST");
  const sends = (Array.isArray(payload?.sends) ? payload.sends : []).slice(0, 20);
  if (!sends.length) throw new AppError("Nothing to send", 422, "VALIDATION_ERROR");
  let sent = 0;
  let failed = 0;
  for (const s of sends) {
    if (!s.employeeIds) {
      const r = await caPayrollRunsService.sendPayslips(req.companyId, s.runId, null).catch(() => ({ successCount: 0, failCount: s.count }));
      sent += r.successCount || 0;
      failed += r.failCount || 0;
      continue;
    }
    await eachLimited(s.employeeIds.slice(0, 500), 4, async (id) => {
      const r = await caPayrollRunsService.sendPayslips(req.companyId, s.runId, id).catch(() => ({ successCount: 0, failCount: 1 }));
      sent += r.successCount || 0;
      failed += r.failCount || 0;
    });
  }
  const label = /^\d{4}-\d{2}$/.test(String(payload?.month || "")) ? monthLabel(payload.month) : "";
  if (!sent) throw new AppError(`No payslips were sent${failed ? ` (${failed} failed — check the email settings and employee emails)` : ""}.`, 422, "PAYSLIP_FAILED");
  return `✅ ${label} payslips emailed to ${plural(sent, "employee")}.${failed ? ` ${failed} failed (missing email or mail error).` : ""}`;
};

/**
 * Right before the browser runs payroll: check again (something may have become pending since the card was shown).
 * → { ok: true } or { ok: false, reply }.
 */
export const recheckPayrollRun = async (req, action) => {
  const i = MONTH_NAMES.findIndex((m) => m.toLowerCase() === String(action?.month || "").toLowerCase());
  if (i < 0 || !/^\d{4}$/.test(String(action?.year || "")) || !action?.establishmentId) return { ok: false, reply: "This payroll request is incomplete. Please ask again." };
  const out = await prepareRun(req.companyId, { id: action.establishmentId, name: action.establishmentName }, `${action.year}-${String(i + 1).padStart(2, "0")}`, []);
  return out?.action?.type === "run_payroll" ? { ok: true } : { ok: false, reply: out?.reply || "Payroll can't run right now." };
};

/** After the browser finished the run: a short result from the saved payroll. */
export const completePayrollRun = async (req, action, result) => {
  const label = `${action?.month || ""} ${action?.year || ""}`.trim();
  if (!result?.ok) return `❌ ${label} payroll for ${action?.establishmentName || "the establishment"} failed: ${result?.message || "unknown error"}. Nothing was saved.`;
  await syncPayrollMart(req.companyId).catch(() => {});
  const period = martPeriodOf(action.month, action.year);
  const [row] = period ? await martRows(req.companyId, [action.establishmentId], period, period).catch(() => []) : [];
  if (!row) return `✅ ${label} payroll run for ${action.establishmentName}. Check Payroll History for the details.`;
  const sym = row.currency_symbol || "";
  const employer = period ? await martComponents(req.companyId, [action.establishmentId], period, period, "employer").catch(() => []) : [];
  const employerTotal = employer.reduce((n, c) => n + Number(c.amount || 0), 0);
  return [
    `✅ ${label} payroll run for ${action.establishmentName}: ${plural(Number(row.employees), "employee")}.`,
    `Gross ${money(sym, row.gross_total)} · Deductions ${money(sym, row.deductions_total)} · Net ${money(sym, row.net_total)}${employerTotal ? ` · Employer cost ${money(sym, employerTotal)}` : ""}.`,
    `Want me to email the ${label} payslips? Say "send payslips to all" or give employee codes.`,
  ].join("\n");
};
