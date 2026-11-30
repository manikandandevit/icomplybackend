import nodemailer from "nodemailer";
import { config } from "../../config/index.js";
import { db } from "../../core/db/pool.js";
import { MONTHS, martComponents, martRows, periodOf, syncPayrollMart } from "./payrollMart.js";
import { payrollAutopilotRepository } from "../PayrollAutopilot/payrollAutopilot.repository.js";

/**
 * Payroll agent actions:
 *  1. prepareRun   – checks the month is ready (pending requests, already run) and asks for approval
 *  2. (browser runs the payroll with the same calculation as "Run Payroll")
 *  3. completeRun  – reports the result, shows the summary and asks who to email
 *  4. emailStep    – takes the email address and sends the report through SMTP (.env)
 */

const money = (symbol, value) =>
  `${symbol || ""}${(Number(value) || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const monthName = (month, year) => `${month} ${year}`;
const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/* ───────────── Session state (what the agent is waiting for) ───────────── */

let ready = null;
const ensureStateColumn = () => {
  if (!ready) {
    ready = db
      .query(`ALTER TABLE public.ai_chat_sessions ADD COLUMN IF NOT EXISTS agent_state JSONB`)
      .catch((error) => {
        ready = null;
        throw error;
      });
  }
  return ready;
};

export const agentState = {
  async get(sessionId) {
    if (!sessionId) return null;
    await ensureStateColumn();
    const { rows } = await db.query(`SELECT agent_state FROM public.ai_chat_sessions WHERE id = $1`, [Number(sessionId)]);
    return rows[0]?.agent_state || null;
  },
  async set(sessionId, state) {
    if (!sessionId) return;
    await ensureStateColumn();
    await db.query(`UPDATE public.ai_chat_sessions SET agent_state = $2::jsonb WHERE id = $1`, [
      Number(sessionId),
      state ? JSON.stringify(state) : null,
    ]);
  },
};

/* ───────────── 1. Readiness check + approval ───────────── */

const activeEmployees = async (companyId, establishmentId) => {
  const { rows } = await db
    .query(
      `SELECT COUNT(*)::int AS total FROM public.ca_employees
        WHERE establishment_id = $1 AND (status IS NULL OR LOWER(status) = 'active')`,
      [Number(establishmentId)],
    )
    .catch(() => ({ rows: [] }));
  return rows[0]?.total ?? 0;
};

const lastRunOf = async (companyId, establishmentId, month, year) => {
  const { rows } = await db
    .query(
      `SELECT created_at FROM public.ca_payroll_runs
        WHERE created_by_company_id = $1 AND establishment_id = $2 AND LOWER(run_month) = LOWER($3) AND run_year = $4
        ORDER BY created_at DESC LIMIT 1`,
      [Number(companyId), Number(establishmentId), month, String(year)],
    )
    .catch(() => ({ rows: [] }));
  return rows[0]?.created_at || null;
};

const PENDING_NAMES = {
  leave: "leave request",
  ot: "OT request",
  regularization: "attendance regularization",
  revoke: "leave revoke request",
};

/** Checks whether payroll can run; returns a stop message or an approval request. */
export const prepareRun = async (companyId, est, period, emails = []) => {
  const [y, m] = period.split("-").map(Number);
  const month = MONTHS[m - 1];
  const year = String(y);
  const label = monthName(month, year);
  const now = new Date();
  if (y > now.getFullYear() || (y === now.getFullYear() && m > now.getMonth() + 1)) {
    return { reply: `❌ Can't run ${label} payroll for ${est.name}: that month hasn't started yet.` };
  }

  const steps = [`✅ Establishment: ${est.name}`];
  const employees = await activeEmployees(companyId, est.id);
  if (!employees) {
    return { reply: [...steps, `❌ Stopped: ${est.name} has no active employees, so payroll can't run.`].join("\n") };
  }
  steps.push(`✅ ${employees} active employee${employees === 1 ? "" : "s"}`);

  const groups = await payrollAutopilotRepository.pendingDetails(companyId, est.id, month, year).catch(() => []);
  const pending = groups.filter((g) => g.items.length);
  if (pending.length) {
    const lines = pending.map((g) => {
      const names = [...new Set(g.items.map((i) => i.employeeName))].slice(0, 4).join(", ");
      const more = g.items.length > 4 ? ` +${g.items.length - 4} more` : "";
      return `• ${g.items.length} pending ${PENDING_NAMES[g.type] || g.type}${g.items.length === 1 ? "" : "s"} (${names}${more})`;
    });
    return {
      reply: [
        ...steps,
        `❌ Stopped: ${label} payroll can't run until these are approved or rejected:`,
        ...lines,
        "Clear them (or use Intimate in Payroll Autopilot to remind managers), then ask me again.",
      ].join("\n"),
    };
  }
  steps.push("✅ No pending leave, OT, regularization or revoke requests");

  const lastRun = await lastRunOf(companyId, est.id, month, year);
  if (lastRun) steps.push(`⚠️ ${label} payroll was already run on ${new Date(lastRun).toLocaleString("en-GB")}. Running again will replace it.`);

  return {
    reply: [
      ...steps,
      ...(emails.length ? [`📧 After the run I'll email the final report to ${emails.join(", ")}.`] : []),
      `Ready to ${lastRun ? "re-run" : "run"} ${label} payroll for ${est.name}. Please approve to continue.`,
    ].join("\n"),
    action: {
      type: "run_payroll",
      establishmentId: est.id,
      establishmentName: est.name,
      month,
      year,
      employees,
      rerun: Boolean(lastRun),
    },
    // Remember the email addresses from the command so the report goes out right after the run.
    state: { step: "await_run", establishmentId: est.id, month, year, emails },
  };
};

/* ───────────── 3. Result of the run + summary ───────────── */

const summaryOf = async (companyId, establishmentId, month, year) => {
  await syncPayrollMart(companyId);
  const period = periodOf(month, year);
  const [row] = await martRows(companyId, [establishmentId], period, period);
  if (!row) return null;
  const deductions = await martComponents(companyId, [establishmentId], period, period, "deduction");
  const employer = await martComponents(companyId, [establishmentId], period, period, "employer");
  return { row, deductions, employer };
};

const summaryCards = (s, month, year) => {
  const sym = s.row.currency_symbol || "";
  const items = [
    { label: "Employees", value: String(s.row.employees) },
    { label: "Gross", value: money(sym, s.row.gross_total) },
    { label: "Deductions", value: money(sym, s.row.deductions_total) },
    { label: "Net", value: money(sym, s.row.net_total) },
  ];
  if (Number(s.row.employer_total) > 0) items.push({ label: "Employer cost", value: money(sym, s.row.employer_total) });
  const cards = [{ kind: "summary", title: `${month} ${year} payroll · ${s.row.establishment_name}`, items }];
  if (s.deductions.length) {
    const total = s.deductions.reduce((t, c) => t + Number(c.amount || 0), 0);
    cards.push({
      kind: "table",
      title: `Deductions · ${month} ${year}`,
      columns: [
        { key: "name", label: "Component" },
        { key: "amount", label: "Amount", align: "right" },
      ],
      rows: [
        ...s.deductions.map((c) => ({ name: c.component_name, amount: money(sym, c.amount) })),
        { name: "Total", amount: money(sym, total), strong: true },
      ],
    });
  }
  return cards;
};

export const completeRun = async (companyId, sessionId, action, result, actorName) => {
  const label = monthName(action.month, action.year);
  const before = await agentState.get(sessionId);
  // Emails given in the command for this same run.
  const emails =
    before?.step === "await_run" &&
    String(before.establishmentId) === String(action.establishmentId) &&
    String(before.month).toLowerCase() === String(action.month).toLowerCase() &&
    String(before.year) === String(action.year)
      ? before.emails || []
      : [];
  if (!result?.ok) {
    await agentState.set(sessionId, null);
    return {
      reply: `❌ ${label} payroll for ${action.establishmentName} failed: ${result?.message || "unknown error"}.\nNothing was emailed. Please check the Payroll Processing page and try again.`,
    };
  }
  const s = await summaryOf(companyId, action.establishmentId, action.month, action.year);
  if (!s) {
    await agentState.set(sessionId, null);
    return { reply: `⚠️ Payroll ran, but I couldn't read the saved results for ${label}. Please check Payroll History.` };
  }
  const sym = s.row.currency_symbol || "";
  const done = `✅ ${label} payroll run for ${action.establishmentName}: ${s.row.employees} employee${Number(s.row.employees) === 1 ? "" : "s"}, Net ${money(sym, s.row.net_total)}.`;
  const cards = summaryCards(s, action.month, action.year);

  if (emails.length) {
    const sent = await sendReport(s, action.month, action.year, emails, actorName);
    if (sent.ok) {
      await agentState.set(sessionId, null);
      return { reply: [done, `📧 Final report sent to ${emails.join(", ")}.`].join("\n"), cards };
    }
    if (sent.noSmtp) {
      await agentState.set(sessionId, null);
      return { reply: [done, `❌ ${sent.message}`].join("\n"), cards };
    }
    // Sending failed: tell why and let the user type another address.
    await agentState.set(sessionId, { step: "await_email", establishmentId: action.establishmentId, establishmentName: action.establishmentName, month: action.month, year: action.year });
    return { reply: [done, `❌ ${sent.message}`, "Type the email address again (or \"skip\")."].join("\n"), cards };
  }

  await agentState.set(sessionId, {
    step: "await_email",
    establishmentId: action.establishmentId,
    establishmentName: action.establishmentName,
    month: action.month,
    year: action.year,
  });
  return {
    reply: [done, "Who should I send the final report to? Type the email address (or \"skip\")."].join("\n"),
    cards,
  };
};

/* ───────────── 4. Email the final report ───────────── */

const reportHtml = (s, month, year, runBy) => {
  const sym = s.row.currency_symbol || "";
  const row = (k, v, strong = false) =>
    `<tr><td style="padding:8px 12px;border-bottom:1px solid #eef2f6;color:#475569">${esc(k)}</td><td style="padding:8px 12px;border-bottom:1px solid #eef2f6;text-align:right;color:#0c2340;${strong ? "font-weight:700" : ""}">${esc(v)}</td></tr>`;
  const dedRows = s.deductions.map((c) => row(c.component_name, money(sym, c.amount))).join("");
  const empRows = s.employer.map((c) => row(c.component_name, money(sym, c.amount))).join("");
  return `<!doctype html><html><body style="margin:0;background:#f4f6f9;font-family:Arial,Helvetica,sans-serif">
  <div style="max-width:620px;margin:24px auto;background:#fff;border-radius:12px;overflow:hidden;border:1px solid #e2e8f0">
    <div style="background:#0c2340;color:#fff;padding:20px 24px">
      <div style="font-size:12px;opacity:.75">Payroll final report</div>
      <div style="font-size:20px;font-weight:700;margin-top:4px">${esc(month)} ${esc(year)} · ${esc(s.row.establishment_name)}</div>
    </div>
    <div style="padding:20px 24px">
      <table style="width:100%;border-collapse:collapse;font-size:14px">
        ${row("Employees paid", String(s.row.employees))}
        ${row("Gross pay", money(sym, s.row.gross_total))}
        ${row("Total deductions", money(sym, s.row.deductions_total))}
        ${row("Net pay", money(sym, s.row.net_total), true)}
        ${Number(s.row.employer_total) > 0 ? row("Employer contributions", money(sym, s.row.employer_total)) : ""}
      </table>
      ${dedRows ? `<div style="margin-top:20px;font-size:13px;font-weight:700;color:#0c2340">Deductions</div><table style="width:100%;border-collapse:collapse;font-size:13px">${dedRows}</table>` : ""}
      ${empRows ? `<div style="margin-top:20px;font-size:13px;font-weight:700;color:#0c2340">Employer contributions</div><table style="width:100%;border-collapse:collapse;font-size:13px">${empRows}</table>` : ""}
      <p style="margin-top:20px;font-size:12px;color:#94a3b8">Run on ${esc(new Date(s.row.run_at || Date.now()).toLocaleString("en-GB"))}${runBy ? ` by ${esc(runBy)}` : ""} · Sent by the iHRConnectz AI Payroll Agent.</p>
    </div>
  </div></body></html>`;
};

/** Sends the final report through the SMTP settings in .env. */
const sendReport = async (s, month, year, emails, actorName) => {
  if (!config.smtp.host || !config.smtp.email || !config.smtp.password) {
    return { ok: false, noSmtp: true, message: "Email isn't set up on the server (SMTP_HOST / SMTP_EMAIL / SMTP_PASSWORD in the backend .env). The report was not sent." };
  }
  try {
    const transporter = nodemailer.createTransport({
      host: config.smtp.host,
      port: config.smtp.port,
      secure: Number(config.smtp.port) === 465,
      auth: { user: config.smtp.email, pass: config.smtp.password },
    });
    await transporter.sendMail({
      from: `"${config.smtp.fromName}" <${config.smtp.email}>`,
      to: emails.join(", "),
      subject: `Payroll final report – ${month} ${year} – ${s.row.establishment_name}`,
      html: reportHtml(s, month, year, actorName),
    });
    return { ok: true };
  } catch (error) {
    console.error("[AI agent] email failed", error?.message || error);
    return { ok: false, message: `Couldn't send the email: ${error?.message || "SMTP error"}.` };
  }
};

const SKIP_RE = /^(skip|no|nope|cancel|not now|later|dont|don't|tak perlu|不用|不要)\b/i;

/** Handles the reply while the agent waits for an email address. Returns null when not waiting. */
export const emailStep = async (companyId, sessionId, text, actorName) => {
  const state = await agentState.get(sessionId);
  if (state?.step !== "await_email") return null;
  if (SKIP_RE.test(String(text || "").trim())) {
    await agentState.set(sessionId, null);
    return { reply: "Okay, I didn't send the report." };
  }
  const emails = [...new Set((String(text || "").match(EMAIL_RE) || []).map((e) => e.toLowerCase()))].slice(0, 5);
  if (!emails.length) {
    // A new question instead of an email: stop waiting and answer it normally.
    const words = String(text || "").trim().split(/\s+/).filter(Boolean).length;
    if (words > 3 || /\?/.test(String(text || ""))) {
      await agentState.set(sessionId, null);
      return null;
    }
    return { reply: "That doesn't look like an email address. Please type the email (e.g. ceo@company.com), or \"skip\"." };
  }
  const s = await summaryOf(companyId, state.establishmentId, state.month, state.year);
  if (!s) {
    await agentState.set(sessionId, null);
    return { reply: "❌ I couldn't find the payroll results to send. Please run the payroll again." };
  }
  const sent = await sendReport(s, state.month, state.year, emails, actorName);
  if (!sent.ok) {
    if (sent.noSmtp) await agentState.set(sessionId, null);
    return { reply: `❌ ${sent.message}${sent.noSmtp ? "" : ' Check the address or SMTP settings, then type the email again (or "skip").'}` };
  }
  await agentState.set(sessionId, null);
  return {
    reply: `📧 Final report for ${state.month} ${state.year} (${s.row.establishment_name}) sent to ${emails.join(", ")}.`,
  };
};
