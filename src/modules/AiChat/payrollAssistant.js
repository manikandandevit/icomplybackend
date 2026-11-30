import { db } from "../../core/db/pool.js";
import { askAi } from "./aiChat.provider.js";
import { MONTHS, lastRunBefore, martComponents, martRows, runLog, syncPayrollMart, ymd } from "./payrollMart.js";
import { payrollAutopilotRepository } from "../PayrollAutopilot/payrollAutopilot.repository.js";
import { caEstablishmentsRepository } from "../CAEstablishments/caEstablishments.repository.js";
import { currencyForCountryName } from "../Pricing/pricing.constants.js";
import { prepareRun } from "./payrollAgent.js";

/* ───────────────────────── Labels (English / Malay / Chinese) ───────────────────────── */

const MONTHS_MS = ["Januari", "Februari", "Mac", "April", "Mei", "Jun", "Julai", "Ogos", "September", "Oktober", "November", "Disember"];

const L = {
  en: {
    employees: "Employees", gross: "Gross", deductions: "Deductions", net: "Net", employer: "Employer cost",
    establishment: "Establishment", country: "Country", month: "Month", component: "Component", amount: "Amount",
    total: "Total", earnings: "Earnings", deductionsTitle: "Deductions", employerTitle: "Employer contributions",
    openPayroll: "Open Payroll Processing",
    report: "Payroll report", reportReady: "Your payroll report is ready. Download it below.",
    payrollFor: (p, e) => `${p} payroll · ${e}`,
    notRun: (p, e) => `${p} payroll for ${e} hasn't been run yet.`,
    neverRun: (e) => `No payroll has been run for ${e} yet.`,
    lastRun: (p, net) => `Last run: ${p}, Net ${net}.`,
    blocking: (parts) => `Pending before it can run: ${parts}.`,
    pendingNames: { leave: "leave requests", ot: "OT requests", regularization: "regularization requests", revoke: "leave revoke requests" },
    future: (p) => `${p} hasn't started yet.`,
    notFound: (q, s) => (s ? `I couldn't find an establishment named "${q}". Did you mean ${s}?` : `I couldn't find an establishment named "${q}".`),
    noEstablishments: "No establishments found for your company.",
    noBreakdown: "Component details aren't available for this payroll run.",
    noData: (p) => `No payroll has been run for ${p}.`,
    vsPrev: (label) => `vs ${label}`,
    across: (n) => `${n} establishment${n === 1 ? "" : "s"}`,
    trend: (e) => `Payroll trend · ${e}`,
    byEst: (p) => `Payroll by establishment · ${p}`,
    byCountry: (p) => `Payroll by country · ${p}`,
    componentsOf: (t, p, e) => `${t} · ${p} · ${e}`,
    allEst: "All establishments",
    whichOne: (names) => `Which establishment do you mean: ${names.join(" or ")}?`,
    notRunShort: "Not run",
    notRunMonths: (m) => `Payroll not run: ${m}.`,
    runDate: "Run on", runBy: "Run by", runs: "Runs", lastRunCol: "Last run",
    runOn: (p, e, d, by) => `${p} payroll for ${e} was run on ${d}${by ? ` by ${by}` : ""}.`,
    reruns: (n, first, last) => `Run ${n} times: first on ${first}, last on ${last}.`,
    runHistory: (p, e) => `Run history · ${p} · ${e}`,
    runDates: (p) => `Payroll run dates · ${p}`,
  },
  ms: {
    employees: "Pekerja", gross: "Gaji kasar", deductions: "Potongan", net: "Gaji bersih", employer: "Kos majikan",
    establishment: "Pertubuhan", country: "Negara", month: "Bulan", component: "Komponen", amount: "Jumlah",
    total: "Jumlah", earnings: "Pendapatan", deductionsTitle: "Potongan", employerTitle: "Caruman majikan",
    openPayroll: "Buka Pemprosesan Gaji",
    report: "Laporan gaji", reportReady: "Laporan gaji anda sudah sedia. Muat turun di bawah.",
    payrollFor: (p, e) => `Gaji ${p} · ${e}`,
    notRun: (p, e) => `Gaji ${p} untuk ${e} belum diproses.`,
    neverRun: (e) => `Belum ada gaji diproses untuk ${e}.`,
    lastRun: (p, net) => `Terakhir diproses: ${p}, gaji bersih ${net}.`,
    blocking: (parts) => `Perlu diselesaikan dahulu: ${parts}.`,
    pendingNames: { leave: "permohonan cuti", ot: "permohonan OT", regularization: "permohonan pembetulan kehadiran", revoke: "permohonan batal cuti" },
    future: (p) => `${p} belum bermula.`,
    notFound: (q, s) => (s ? `Pertubuhan "${q}" tidak dijumpai. Adakah maksud anda ${s}?` : `Pertubuhan "${q}" tidak dijumpai.`),
    noEstablishments: "Tiada pertubuhan dijumpai untuk syarikat anda.",
    noBreakdown: "Butiran komponen tiada untuk pemprosesan gaji ini.",
    noData: (p) => `Tiada gaji diproses untuk ${p}.`,
    vsPrev: (label) => `berbanding ${label}`,
    across: (n) => `${n} pertubuhan`,
    trend: (e) => `Trend gaji · ${e}`,
    byEst: (p) => `Gaji mengikut pertubuhan · ${p}`,
    byCountry: (p) => `Gaji mengikut negara · ${p}`,
    componentsOf: (t, p, e) => `${t} · ${p} · ${e}`,
    allEst: "Semua pertubuhan",
    whichOne: (names) => `Pertubuhan yang mana: ${names.join(" atau ")}?`,
    notRunShort: "Belum diproses",
    notRunMonths: (m) => `Gaji belum diproses: ${m}.`,
    runDate: "Diproses pada", runBy: "Diproses oleh", runs: "Kali diproses", lastRunCol: "Terakhir diproses",
    runOn: (p, e, d, by) => `Gaji ${p} untuk ${e} diproses pada ${d}${by ? ` oleh ${by}` : ""}.`,
    reruns: (n, first, last) => `Diproses ${n} kali: pertama pada ${first}, terakhir pada ${last}.`,
    runHistory: (p, e) => `Sejarah pemprosesan · ${p} · ${e}`,
    runDates: (p) => `Tarikh pemprosesan gaji · ${p}`,
  },
  zh: {
    employees: "员工人数", gross: "总工资", deductions: "扣除额", net: "净工资", employer: "雇主成本",
    establishment: "机构", country: "国家", month: "月份", component: "项目", amount: "金额",
    total: "合计", earnings: "收入项目", deductionsTitle: "扣除项目", employerTitle: "雇主缴款",
    openPayroll: "打开工资处理",
    report: "薪资报告", reportReady: "您的薪资报告已准备好，请在下方下载。",
    payrollFor: (p, e) => `${p}工资 · ${e}`,
    notRun: (p, e) => `${e} 的${p}工资尚未发放。`,
    neverRun: (e) => `${e} 尚未发放过工资。`,
    lastRun: (p, net) => `上次发放：${p}，净工资 ${net}。`,
    blocking: (parts) => `需先处理：${parts}。`,
    pendingNames: { leave: "待审批请假", ot: "待审批加班", regularization: "待审批考勤更正", revoke: "待审批撤销请假" },
    future: (p) => `${p}尚未开始。`,
    notFound: (q, s) => (s ? `找不到名为"${q}"的机构。您是指 ${s} 吗？` : `找不到名为"${q}"的机构。`),
    noEstablishments: "您的公司没有机构。",
    noBreakdown: "此次工资没有项目明细。",
    noData: (p) => `${p}没有发放工资。`,
    vsPrev: (label) => `对比 ${label}`,
    across: (n) => `${n} 个机构`,
    trend: (e) => `工资趋势 · ${e}`,
    byEst: (p) => `按机构工资 · ${p}`,
    byCountry: (p) => `按国家工资 · ${p}`,
    componentsOf: (t, p, e) => `${t} · ${p} · ${e}`,
    allEst: "所有机构",
    whichOne: (names) => `您指的是哪个机构：${names.join(" 还是 ")}？`,
    notRunShort: "未发放",
    notRunMonths: (m) => `未发放工资：${m}。`,
    runDate: "发放时间", runBy: "操作人", runs: "次数", lastRunCol: "最近发放",
    runOn: (p, e, d, by) => `${e} 的${p}工资于 ${d} 发放${by ? `（${by}）` : ""}。`,
    reruns: (n, first, last) => `共发放 ${n} 次：首次 ${first}，最近 ${last}。`,
    runHistory: (p, e) => `发放记录 · ${p} · ${e}`,
    runDates: (p) => `工资发放日期 · ${p}`,
  },
};

const monthLabel = (period, lang) => {
  const [y, m] = period.split("-").map(Number);
  if (lang === "zh") return `${y}年${m}月`;
  if (lang === "ms") return `${MONTHS_MS[m - 1]} ${y}`;
  return `${MONTHS[m - 1]} ${y}`;
};
const rangeLabel = (from, to, lang) => (from === to ? monthLabel(from, lang) : `${monthLabel(from, lang)} – ${monthLabel(to, lang)}`);

const round2 = (v) => Math.round((Number(v) || 0) * 100) / 100;

const money = (symbol, value) =>
  `${symbol || ""}${(Number(value) || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pct = (now, prev) => {
  if (!prev) return null;
  const change = ((now - prev) / Math.abs(prev)) * 100;
  return `${change >= 0 ? "+" : ""}${change.toFixed(1)}%`;
};

/* ───────────────────────── Periods ───────────────────────── */

const toPeriod = (ym) => (/^\d{4}-(0[1-9]|1[0-2])$/.test(String(ym || "")) ? `${ym}-01` : null);
const addMonths = (period, n) => {
  const [y, m] = period.split("-").map(Number);
  const d = new Date(y, m - 1 + n, 1);
  return ymd(d);
};
const periodKey = (v) => (v instanceof Date ? ymd(v) : String(v).slice(0, 10));
const currentPeriod = () => {
  const d = new Date();
  return ymd(new Date(d.getFullYear(), d.getMonth(), 1));
};

/* ───────────────────────── Establishments ───────────────────────── */

/** Same establishment list as the rest of the app (incl. sub-companies), active ones only. */
const companyEstablishments = async (companyId) => {
  const list = await caEstablishmentsRepository.listByCreator(companyId).catch(() => []);
  return list
    .filter((e) => String(e.status || "").toLowerCase() !== "inactive")
    .map((e) => ({ id: String(e.id), name: e.name, country: e.countryName || "" }))
    .sort((x, y) => x.name.localeCompare(y.name));
};

const norm = (s) => String(s || "").toLowerCase().replace(/\b(pte|ltd|sdn|bhd|pvt|private|limited|inc|llp)\b/g, "").replace(/[^a-z0-9一-鿿]+/g, " ").trim();
const similarity = (a, b) => {
  if (!a || !b) return 0;
  if (a === b) return 1;
  // Containment: closer lengths score higher ("nexora digital" → "nexora digital solutions").
  if (b.includes(a) || a.includes(b)) return 0.7 + (0.3 * Math.min(a.length, b.length)) / Math.max(a.length, b.length);
  const grams = (s) => new Set([...Array(Math.max(1, s.length - 1)).keys()].map((i) => s.slice(i, i + 2)));
  const A = grams(a);
  const B = grams(b);
  let common = 0;
  A.forEach((g) => B.has(g) && (common += 1));
  return (2 * common) / (A.size + B.size);
};
/** Best establishment for a typed name: { match } or { suggestion }. */
const findEstablishment = (list, query) => {
  const exact = list.filter((e) => e.name.trim().toLowerCase() === String(query).trim().toLowerCase());
  if (exact.length === 1) return { match: exact[0] };
  const q = norm(query);
  // A short name that fits several establishments ("Nexora") → ask which one.
  const containing = list.filter((e) => q && norm(e.name).includes(q));
  if (containing.length > 1) return { many: containing };
  const scored = list.map((e) => ({ e, score: similarity(q, norm(e.name)) })).sort((x, y) => y.score - x.score);
  if (!scored.length) return {};
  const best = scored[0];
  const tied = scored.filter((s) => s.score === best.score && best.score >= 0.7);
  if (tied.length > 1) return { many: tied.map((s) => s.e) };
  if (best.score >= 0.6) return { match: best.e };
  if (best.score >= 0.35) return { suggestion: best.e };
  return {};
};

/* ───────────────────────── Step 1: AI turns the question into a query ───────────────────────── */

const PARSE_PROMPT = (today, establishments) =>
  [
    "You convert a company admin's question into a payroll query for an HRMS. Reply with ONE JSON object only, no other text.",
    "The user may write in any language or style (English, Malay, Chinese, Tamil, Tanglish, short phrases, casual words, typos). Understand the meaning, not exact words.",
    `Today is ${today}.`,
    `Establishments: ${establishments.map((e) => `${e.name}${e.country ? ` (${e.country})` : ""}`).join("; ") || "none"}.`,
    "JSON keys:",
    'Decide "topic" from the LAST user message ONLY. Earlier messages are context only (to fill a missing establishment or month in a follow-up like "and last month?").',
    'Greetings, thanks, acknowledgements or small talk ("hi", "thank you", "ok", "great", "bye") → "topic": "other".',
    '"topic": "payroll" only if the LAST message asks about payroll, salary, wages, gross, net, deductions, earnings, CPF/EPF/SOCSO/PF amounts paid, payroll cost, or when payroll was run; otherwise "other".',
    '"establishment": if the user names an establishment, copy its name EXACTLY from the Establishments list above (pick the closest one); null if the user did not name a specific establishment or asks for all.',
    '"country": country name if the user asks about a country, or null.',
    '"from": "YYYY-MM" start month, or null. "to": "YYYY-MM" end month, or null. Resolve words like "this month", "last month", "this year", "last 6 months" using today. A single month means from = to.',
    '"group_by": "none" | "establishment" | "country" | "month". Use "month" for trends over time, "establishment" or "country" to compare them.',
    '"detail": an ARRAY with one or more of "summary", "earnings", "deductions", "employer", "run_info". Use earnings/deductions/employer when the user asks what is inside them or for a breakdown (e.g. "earnings and deductions breakdown" → ["earnings","deductions"]). Use run_info when the user asks when payroll was run or re-run, the run date/time, who ran it, or the run history. Default ["summary"].',
    '"compare": "none" | "previous_month" | "previous_year".',
    '"format": "report" if the LAST message asks for a report, a downloadable / PDF / exported file, or to download or export payroll; "summary" if it asks for a summary / summarise / overview (not a report); otherwise "answer".',
    '"intent": "run" if the LAST message asks to RUN / process / generate / execute payroll (an action), otherwise "report" (questions about payroll figures).',
  ].join("\n");

const parseJson = (text) => {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
};

const ENUMS = {
  group_by: ["none", "establishment", "country", "month"],
  detail: ["summary", "earnings", "deductions", "employer", "run_info"],
  compare: ["none", "previous_month", "previous_year"],
};
const pick = (value, key) => (ENUMS[key].includes(value) ? value : ENUMS[key][0]);

const parseQuestion = async (history, establishments) => {
  const today = ymd(new Date());
  const system = PARSE_PROMPT(today, establishments.slice(0, 60));
  const opts = { temperature: 0, maxTokens: 1500, reasoningEffort: "low" };
  // Only the user's own questions (answers can be long and carry numbers).
  const questions = history.filter((m) => m.role === "user");
  let raw = parseJson(await askAi(system, questions.slice(-4), opts).catch(() => ""));
  // Retry once with just the latest question.
  if (!raw) raw = parseJson(await askAi(system, questions.slice(-1), opts).catch(() => ""));
  if (!raw || raw.topic !== "payroll") return null;
  return {
    establishment: typeof raw.establishment === "string" && raw.establishment.trim() ? raw.establishment.trim() : null,
    country: typeof raw.country === "string" && raw.country.trim() ? raw.country.trim() : null,
    from: toPeriod(raw.from),
    to: toPeriod(raw.to),
    group_by: pick(raw.group_by, "group_by"),
    intent: raw.intent === "run" ? "run" : "report",
    format: raw.format === "report" || raw.format === "summary" ? raw.format : "answer",
    details: [...new Set((Array.isArray(raw.detail) ? raw.detail : [raw.detail]).map((d) => pick(d, "detail")))],
    compare: pick(raw.compare, "compare"),
  };
};

/* ───────────────────────── Step 2: answer from the mart (no AI) ───────────────────────── */

const sumRows = (rows) =>
  rows.reduce(
    (acc, r) => ({
      employees: acc.employees + Number(r.employees || 0),
      gross: acc.gross + Number(r.gross_total || 0),
      deductions: acc.deductions + Number(r.deductions_total || 0),
      net: acc.net + Number(r.net_total || 0),
      employer: acc.employer + Number(r.employer_total || 0),
    }),
    { employees: 0, gross: 0, deductions: 0, net: 0, employer: 0 },
  );

const pendingSummary = async (companyId, establishmentId, period, t) => {
  const [y, m] = period.split("-").map(Number);
  const groups = await payrollAutopilotRepository
    .pendingDetails(companyId, establishmentId, MONTHS[m - 1], String(y))
    .catch(() => []);
  const parts = groups.filter((g) => g.items.length).map((g) => `${t.pendingNames[g.type] || g.type} (${g.items.length})`);
  return parts.length ? t.blocking(parts.join(", ")) : "";
};

/** Date + time of a run in the user's time zone. */
const runTime = (value, lang, timeZone) => {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  const locale = lang === "zh" ? "zh-CN" : lang === "ms" ? "ms-MY" : "en-GB";
  try {
    return d.toLocaleString(locale, { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", ...(timeZone ? { timeZone } : {}) });
  } catch {
    return d.toLocaleString(locale, { day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
  }
};

/** Company owner runs (old rows saved the company name / "Company Admin") show as "Admin". */
const companyNames = async (companyId) => {
  const { rows } = await db
    .query(`SELECT legal_name, trade_name FROM public.companies WHERE id = $1`, [Number(companyId)])
    .catch(() => ({ rows: [] }));
  return new Set(rows.flatMap((r) => [r.legal_name, r.trade_name]).filter(Boolean).map((n) => String(n).trim().toLowerCase()));
};
const runByLabel = (value, owners) => {
  const v = String(value || "").trim();
  if (!v || /^company admin$/i.test(v) || owners.has(v.toLowerCase())) return "Admin";
  return v;
};

/** One "Run Payroll" click saves two run rows a moment apart; count them as one run. */
const collapseRuns = (runs) => {
  const out = [];
  runs.filter((r) => Number(r.employees) > 0).forEach((r) => {
    const prev = out[out.length - 1];
    const sameGroup = prev && prev.establishment_id === r.establishment_id && periodKey(prev.period) === periodKey(r.period);
    if (sameGroup && Math.abs(new Date(r.run_at) - new Date(prev.run_at)) <= 2 * 60 * 1000) {
      // Keep the row that carries the payslips' runner name (the save), not the bare duplicate.
      const keep = r.run_by_raw && !prev.run_by_raw ? r : !r.run_by_raw && prev.run_by_raw ? prev : Number(r.employees) >= Number(prev.employees) ? r : prev;
      out[out.length - 1] = keep;
    } else {
      out.push(r);
    }
  });
  return out;
};

const answer = async (companyId, q, lang, establishments, timeZone) => {
  const t = L[lang] || L.en;
  if (!establishments.length) return { reply: t.noEstablishments };

  // Which establishments.
  let scope = establishments;
  let scopeName = t.allEst;
  if (q.establishment) {
    const found = findEstablishment(establishments, q.establishment);
    if (found.many) {
      // Several establishments fit the name: ask instead of answering for all of them.
      return { reply: t.whichOne(found.many.map((e) => e.name)) };
    } else if (found.match) {
      scope = [found.match];
      scopeName = found.match.name;
    } else {
      return { reply: t.notFound(q.establishment, found.suggestion?.name) };
    }
  } else if (q.country) {
    const c = norm(q.country);
    const byCountry = establishments.filter((e) => similarity(c, norm(e.country)) >= 0.6);
    if (byCountry.length) {
      scope = byCountry;
      scopeName = byCountry[0].country;
    }
  }

  // Which months.
  const now = currentPeriod();
  let groupBy = q.group_by;
  let from = q.from;
  let to = q.to;
  const defaultRange = !from && !to;
  if (!from && !to) {
    if (groupBy === "month") {
      from = addMonths(now, -5);
      to = now;
    } else {
      from = to = now;
    }
  }
  from = from || to;
  to = to || from;
  if (from > to) [from, to] = [to, from];
  const period = rangeLabel(from, to, lang);
  if (from > now) return { reply: t.future(period) };
  if (to > now) to = now;

  const ids = scope.map((e) => e.id);
  const rows = await martRows(companyId, ids, from, to);

  // When was payroll run / re-run.
  if (q.detail === "run_info") {
    const owners = await companyNames(companyId);
    const runs = collapseRuns(await runLog(companyId, ids, from, to)).map((r) => ({ ...r, run_by: runByLabel(r.run_by, owners) }));
    if (!runs.length) {
      if (scope.length === 1 && from === to) return notRun(companyId, scope[0], from, lang);
      return { reply: t.noData(period) };
    }
    const symOf = Object.fromEntries(rows.map((r) => [String(r.establishment_id), r.currency_symbol || ""]));
    if (scope.length === 1 && from === to) {
      const est = scope[0];
      const last = runs[runs.length - 1];
      const lines = [t.runOn(period, est.name, runTime(last.run_at, lang, timeZone), last.run_by)];
      if (runs.length > 1) lines.push(t.reruns(runs.length, runTime(runs[0].run_at, lang, timeZone), runTime(last.run_at, lang, timeZone)));
      return {
        reply: lines.join("\n"),
        cards:
          runs.length > 1
            ? [
                {
                  kind: "table",
                  title: t.runHistory(period, est.name),
                  columns: [
                    { key: "no", label: "#" },
                    { key: "date", label: t.runDate },
                    { key: "by", label: t.runBy },
                    { key: "employees", label: t.employees, align: "right" },
                    { key: "net", label: t.net, align: "right" },
                  ],
                  rows: runs.map((r, i) => ({
                    no: String(i + 1),
                    date: runTime(r.run_at, lang, timeZone),
                    by: r.run_by || "-",
                    employees: String(r.employees),
                    net: money(symOf[String(r.establishment_id)] || "", r.net_total),
                  })),
                },
              ]
            : [],
      };
    }
    // Several establishments or months: last run per establishment-month.
    const latest = new Map();
    runs.forEach((r) => {
      const key = `${r.establishment_id}|${periodKey(r.period)}`;
      const cur = latest.get(key) || { r, count: 0 };
      latest.set(key, { r, count: cur.count + 1 });
    });
    return {
      reply: t.runDates(period),
      cards: [
        {
          kind: "table",
          title: t.runDates(period),
          columns: [
            ...(scope.length > 1 ? [{ key: "name", label: t.establishment }] : []),
            ...(from !== to ? [{ key: "month", label: t.month }] : []),
            { key: "date", label: t.lastRunCol },
            { key: "by", label: t.runBy },
            { key: "runs", label: t.runs, align: "right" },
          ],
          rows: [...latest.values()].map(({ r, count }) => ({
            name: r.establishment_name || "",
            month: monthLabel(periodKey(r.period), lang),
            date: runTime(r.run_at, lang, timeZone),
            by: r.run_by || "-",
            runs: String(count),
          })),
        },
      ],
    };
  }

  // Breakdown: earnings / deductions / employer.
  if (q.detail !== "summary") {
    const type = q.detail === "earnings" ? "earning" : q.detail === "deductions" ? "deduction" : "employer";
    const title = q.detail === "earnings" ? t.earnings : q.detail === "deductions" ? t.deductionsTitle : t.employerTitle;
    if (!rows.length) {
      if (scope.length === 1 && from === to) return notRun(companyId, scope[0], from, lang);
      return { reply: t.noData(period) };
    }
    // One table per establishment (each in its own currency).
    const estOrder = [];
    const estInfo = new Map();
    rows.forEach((r) => {
      const id = String(r.establishment_id);
      if (!estInfo.has(id)) {
        estOrder.push(id);
        estInfo.set(id, { name: r.establishment_name || "", symbol: r.currency_symbol || "" });
      }
    });
    const cards = [];
    const totals = [];
    for (const id of estOrder) {
      const { name, symbol } = estInfo.get(id);
      const comps = await martComponents(companyId, [id], from, to, type);
      if (!comps.length) continue;
      const total = comps.reduce((sum, c) => sum + Number(c.amount || 0), 0);
      cards.push({
        kind: "table",
        title: t.componentsOf(title, period, name),
        columns: [
          { key: "name", label: t.component },
          { key: "amount", label: t.amount, align: "right" },
        ],
        rows: [
          ...comps.map((c) => ({ name: c.component_name, amount: money(symbol, c.amount) })),
          { name: t.total, amount: money(symbol, total), strong: true },
        ],
      });
      totals.push(estOrder.length > 1 ? `${name}: ${money(symbol, total)}` : money(symbol, total));
    }
    if (!cards.length) return { reply: t.noBreakdown };
    const notRunEst = scope.length > 1 ? scope.filter((e) => !estInfo.has(e.id)) : [];
    return {
      notes: notRunEst.length ? [t.notRunMonths(`${period} – ${notRunEst.map((e) => e.name).join(", ")}`)] : [],
      reply:
        estOrder.length > 1
          ? `${title} · ${period}\n${totals.join("\n")}`
          : `${t.componentsOf(title, period, scopeName)}: ${totals[0]}`,
      cards,
    };
  }

  // Trend by month: every month in the range, "Not run" months included.
  if (groupBy === "month") {
    if (!rows.length) return { reply: t.noData(period) };
    let months = [];
    for (let p = from; p <= to; p = addMonths(p, 1)) months.push(p);
    // Default range ("trend") starts at the first month that has payroll.
    if (defaultRange) {
      const first = rows.map((r) => periodKey(r.period)).sort()[0];
      months = months.filter((p) => p >= first);
    }
    const symbols = [...new Set(rows.map((r) => r.currency_symbol || ""))];
    const sums = new Map();
    rows.forEach((r) => {
      const key = `${periodKey(r.period)}|${r.currency_symbol || ""}`;
      sums.set(key, [...(sums.get(key) || []), r]);
    });
    const tableRows = [];
    const charts = [];
    symbols.forEach((sym) => {
      const points = months.map((p) => {
        const list = sums.get(`${p}|${sym}`);
        return { p, s: list ? sumRows(list) : null };
      });
      points.forEach(({ p, s }) =>
        tableRows.push(
          s
            ? { month: monthLabel(p, lang), employees: String(s.employees), gross: money(sym, s.gross), deductions: money(sym, s.deductions), net: money(sym, s.net) }
            : { month: monthLabel(p, lang), employees: "—", gross: t.notRunShort, deductions: "—", net: "—" },
        ),
      );
      // A chart only makes sense with 2+ months of data.
      if (points.filter((x) => x.s).length < 2) return;
      charts.push({
        kind: "chart",
        type: "line",
        title: `${t.trend(scopeName)} · ${period}${symbols.length > 1 ? ` · ${sym}` : ""}`,
        currencySymbol: sym,
        labels: points.map((x) => monthLabel(x.p, lang)),
        series: [
          { key: "gross", name: t.gross, values: points.map((x) => (x.s ? round2(x.s.gross) : null)) },
          { key: "deductions", name: t.deductions, values: points.map((x) => (x.s ? round2(x.s.deductions) : null)) },
          { key: "net", name: t.net, values: points.map((x) => (x.s ? round2(x.s.net) : null)) },
        ],
      });
    });
    const missing = months.filter((p) => !symbols.some((sym) => sums.has(`${p}|${sym}`)));
    return {
      reply: t.trend(scopeName),
      cards: [
        ...charts,
        {
          kind: "table",
          title: `${t.trend(scopeName)} · ${period}`,
          columns: [
            { key: "month", label: t.month },
            { key: "employees", label: t.employees, align: "right" },
            { key: "gross", label: t.gross, align: "right" },
            { key: "deductions", label: t.deductions, align: "right" },
            { key: "net", label: t.net, align: "right" },
          ],
          rows: tableRows,
        },
      ],
      notes: missing.length ? [t.notRunMonths(missing.map((p) => monthLabel(p, lang)).join(", "))] : [],
    };
  }

  // Several establishments with no grouping asked → compare them.
  if (groupBy === "none" && scope.length > 1) groupBy = "establishment";

  if (groupBy === "establishment" || groupBy === "country") {
    if (!rows.length && groupBy === "country") return { reply: t.noData(period) };
    const keyOf = (r) => (groupBy === "country" ? `${r.country || "-"}|${r.currency_symbol || ""}` : `${r.establishment_name}|${r.currency_symbol || ""}`);
    const groups = new Map();
    rows.forEach((r) => groups.set(keyOf(r), [...(groups.get(keyOf(r)) || []), r]));
    // One chart + one table per currency (S$ and RM are never mixed in a card).
    const bySymbol = new Map();
    [...groups.entries()].forEach(([key, list]) => {
      const [name, sym] = key.split("|");
      bySymbol.set(sym, [...(bySymbol.get(sym) || []), { name, s: sumRows(list), country: list[0]?.country || "" }]);
    });
    // Establishments with no payroll in the period: shown as "Not run" in their country's currency card.
    const missing = groupBy === "establishment" ? scope.filter((e) => !rows.some((r) => String(r.establishment_id) === e.id)) : [];
    const symbolOfCountry = (country) => rows.find((r) => country && String(r.country || "").toLowerCase() === String(country).toLowerCase())?.currency_symbol;
    const orphans = [];
    missing.forEach((e) => {
      const sym = currencyForCountryName(e.country)?.symbol ?? symbolOfCountry(e.country);
      if (sym) bySymbol.set(sym, [...(bySymbol.get(sym) || []), { name: e.name, missing: true }]);
      else orphans.push(e);
    });
    const title = groupBy === "country" ? t.byCountry(period) : t.byEst(period);
    const several = bySymbol.size > 1;
    const cards = [];
    bySymbol.forEach((items, sym) => {
      const ran = items.filter((x) => !x.missing).sort((x, y) => y.s.net - x.s.net);
      const label = several ? `${title} · ${sym || "-"}` : title;
      if (ran.length && (ran.length > 1 || several)) {
        cards.push({
          kind: "chart",
          type: "bar",
          title: label,
          currencySymbol: sym,
          labels: ran.map((x) => x.name),
          series: [
            { key: "gross", name: t.gross, values: ran.map((x) => round2(x.s.gross)) },
            { key: "deductions", name: t.deductions, values: ran.map((x) => round2(x.s.deductions)) },
            { key: "net", name: t.net, values: ran.map((x) => round2(x.s.net)) },
          ],
        });
      }
      const total = sumRows(ran.flatMap((x) => groups.get(`${x.name}|${sym}`) || []));
      cards.push({
        kind: "table",
        title: label,
        columns: [
          { key: "name", label: groupBy === "country" ? t.country : t.establishment },
          { key: "employees", label: t.employees, align: "right" },
          { key: "gross", label: t.gross, align: "right" },
          { key: "deductions", label: t.deductions, align: "right" },
          { key: "net", label: t.net, align: "right" },
        ],
        rows: [
          ...ran.map((x) => ({ name: x.name, employees: String(x.s.employees), gross: money(sym, x.s.gross), deductions: money(sym, x.s.deductions), net: money(sym, x.s.net) })),
          ...items.filter((x) => x.missing).map((x) => ({ name: x.name, employees: "—", gross: t.notRunShort, deductions: "—", net: "—" })),
          ...(ran.length > 1
            ? [{ name: t.total, employees: String(total.employees), gross: money(sym, total.gross), deductions: money(sym, total.deductions), net: money(sym, total.net), strong: true }]
            : []),
        ],
      });
    });
    // Not run and currency unknown (no payroll yet in that country): own small table.
    if (orphans.length) {
      cards.push({
        kind: "table",
        title: `${title} · ${t.notRunShort}`,
        columns: [{ key: "name", label: t.establishment }, { key: "status", label: "", align: "right" }],
        rows: orphans.map((e) => ({ name: e.name, status: t.notRunShort })),
      });
    }
    return {
      reply: title,
      cards,
      notes: missing.length ? [t.notRunMonths(`${period} – ${missing.map((e) => e.name).join(", ")}`)] : [],
    };
  }

  // One establishment: summary.
  const est = scope[0];
  if (!rows.length) {
    if (from === to) return notRun(companyId, est, from, lang);
    return { reply: t.noData(period) };
  }
  const s = sumRows(rows);
  const symbol = rows[0].currency_symbol || "";
  let prev = null;
  let prevLabel = "";
  if (q.compare !== "none" && from === to) {
    const prevPeriod = addMonths(from, q.compare === "previous_year" ? -12 : -1);
    const prevRows = await martRows(companyId, [est.id], prevPeriod, prevPeriod);
    if (prevRows.length) {
      prev = sumRows(prevRows);
      prevLabel = monthLabel(prevPeriod, lang);
    }
  }
  const item = (label, value, prevValue, isMoney = true) => ({
    label,
    value: isMoney ? money(symbol, value) : String(value),
    ...(prev ? { delta: pct(value, prevValue), deltaLabel: t.vsPrev(prevLabel) } : {}),
  });
  const items = [
    item(t.employees, s.employees, prev?.employees, false),
    item(t.gross, s.gross, prev?.gross),
    item(t.deductions, s.deductions, prev?.deductions),
    item(t.net, s.net, prev?.net),
  ];
  if (s.employer > 0) items.push(item(t.employer, s.employer, prev?.employer));
  return {
    reply: `${t.payrollFor(period, est.name)}: ${t.net} ${money(symbol, s.net)}`,
    cards: [{ kind: "summary", title: t.payrollFor(period, est.name), items }],
  };
};

const notRun = async (companyId, est, period, lang) => {
  const t = L[lang] || L.en;
  const label = monthLabel(period, lang);
  const last = await lastRunBefore(companyId, est.id, period);
  const lines = [t.notRun(label, est.name)];
  if (last) lines.push(t.lastRun(monthLabel(periodKey(last.period), lang), money(last.currency_symbol, last.net_total)));
  else lines[0] = `${t.notRun(label, est.name)} ${t.neverRun(est.name)}`.trim();
  const pending = await pendingSummary(companyId, est.id, period, t);
  if (pending) lines.push(pending);
  return { reply: lines.join("\n") };
};

/**
 * Payroll questions: AI only reads the question (~few hundred tokens),
 * the numbers come straight from the payroll mart.
 * Returns null when the question isn't about payroll.
 */
/** Thanks / greetings / ok — never a payroll question (skips the AI parse call). */
const SMALL_TALK = /^(hi+|hii+|hello|hey|hai|thanks?|thank\s*you|thank\s*u|thankyou|thx|ty|tq|ok+|okay|okie|k|cool|great|nice|good|super|done|bye|goodbye|see\s*you|welcome|terima\s*kasih|selamat\s*\w+|baik|谢谢|谢了|你好|好的|再见|nandri|nanri|sari|seri)[\s!.,?😊🙏👍]*$/i;
export const isSmallTalk = (text) => SMALL_TALK.test(String(text || "").trim());

export { companyEstablishments };

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const emailsIn = (text) => [...new Set((String(text || "").match(EMAIL_RE) || []).map((e) => e.toLowerCase()))].slice(0, 5);

/** Ask which establishment and remember the run request, so the next reply (just a name) continues it. */
const askWhich = (t, list, period, emails) => ({
  reply: t.whichOne(list.map((e) => e.name)),
  state: { step: "await_establishment", period, emails, options: list.map((e) => e.id) },
});

/**
 * The agent asked "which establishment?" for a payroll run.
 * A reply naming one continues the run; anything else drops the request. Returns null when not waiting.
 */
export const continueRun = async (companyId, state, text, lang) => {
  if (state?.step !== "await_establishment") return null;
  const t = L[lang] || L.en;
  const reply = String(text || "").trim();
  const all = await companyEstablishments(companyId);
  const list = all.filter((e) => !state.options?.length || state.options.includes(e.id));
  // Exact name first, then a fuzzy match within the offered list.
  const found = findEstablishment(list, reply);
  if (found.match) {
    const emails = [...new Set([...(state.emails || []), ...emailsIn(reply)])].slice(0, 5);
    const out = await prepareRun(companyId, found.match, state.period, emails);
    return { state: null, ...out };
  }
  if (found.many) return askWhich(t, found.many, state.period, state.emails || []);
  // Not an establishment name: forget the run request and answer the message normally.
  return { skip: true };
};


export const answerPayrollQuestion = async (companyId, history, lang, timeZone) => {
  const last = [...history].reverse().find((m) => m.role === "user");
  if (!last || isSmallTalk(last.content)) return null;
  const establishments = await companyEstablishments(companyId);
  const query = await parseQuestion(history, establishments);
  if (!query) return null;
  // Agent action: run payroll (one establishment, one month) after checks + approval.
  if (query.intent === "run") {
    const t = L[lang] || L.en;
    const period = query.from || query.to || currentPeriod();
    // Email addresses typed in the command ("... send it to ceo@x.com") are used after the run.
    const emails = emailsIn(last.content);
    let est = null;
    if (query.establishment) {
      const found = findEstablishment(establishments, query.establishment);
      if (found.many) return askWhich(t, found.many, period, emails);
      if (!found.match) return { reply: t.notFound(query.establishment, found.suggestion?.name) };
      est = found.match;
    } else if (establishments.length === 1) {
      est = establishments[0];
    } else {
      return askWhich(t, establishments, period, emails);
    }
    return prepareRun(companyId, est, period, emails);
  }

  await syncPayrollMart(companyId);
  // One answer per requested detail (e.g. earnings + deductions), shown together.
  const parts = [];
  // A report = the full picture (summary, earnings, deductions, employer) with a PDF download.
  const isReport = query.format === "report";
  const details = isReport
    ? [...new Set(["summary", "earnings", "deductions", "employer", ...query.details.filter((d) => d === "run_info")])]
    : query.details.length
      ? query.details
      : ["summary"];
  for (const detail of details) {
    parts.push(await answer(companyId, { ...query, detail }, lang, establishments, timeZone));
  }
  if (isReport) {
    const t = L[lang] || L.en;
    // Earnings/deductions/employer repeat the "not run" text; keep each line once.
    const cards = parts.flatMap((p) => p.cards || []);
    const notes = [...new Set(parts.flatMap((p) => p.notes || []))];
    if (!cards.length) return { reply: [...new Set(parts.map((p) => p.reply).filter(Boolean))].join("\n"), notes };
    const subtitle = cards.find((c) => c.title)?.title || "";
    return {
      reply: t.reportReady,
      cards: [{ kind: "report", title: t.report, subtitle, generatedAt: new Date().toISOString() }, ...cards],
      notes,
    };
  }
  // "Summary" = a written summary only, no cards.
  if (query.format === "summary") return { reply: summaryText(parts) };
  const merged =
    parts.length === 1
      ? parts[0]
      : {
          reply: [...new Set(parts.map((p) => p.reply).filter(Boolean))].join("\n"),
          cards: parts.flatMap((p) => p.cards || []),
          notes: parts.flatMap((p) => p.notes || []),
        };
  // A natural, conversational line above the cards (figures copied from the data only).
  if (merged.cards?.length) {
    const reply = await phraseReply(last.content, merged, lang);
    if (reply) return { ...merged, reply };
  }
  return merged;
};

/* ───────────────────────── Natural reply above the cards ───────────────────────── */

const LANGUAGE_NAMES = { en: "English", ms: "Malay (Bahasa Melayu)", zh: "Simplified Chinese" };

/** Facts the reply may use: exactly what the cards show. */
const factsOf = ({ cards = [], notes = [] }) => {
  const lines = [];
  for (const card of cards) {
    if (card.kind === "summary") {
      lines.push(`${card.title}: ${card.items.map((i) => `${i.label} ${i.value}${i.delta ? ` (${i.delta} ${i.deltaLabel || ""})` : ""}`).join("; ")}`);
    } else if (card.kind === "table") {
      const [first, ...rest] = card.columns;
      lines.push(`${card.title}:`);
      card.rows.slice(0, 15).forEach((row) => lines.push(`- ${row[first.key]}: ${rest.map((c) => `${c.label} ${row[c.key] ?? "—"}`).join("; ")}`));
    }
  }
  notes.forEach((n) => lines.push(n));
  return lines.join("\n");
};

const PHRASE_PROMPT = (language) =>
  [
    "You write the short chat reply of an HR payroll assistant. The detailed cards and tables are shown right below your reply.",
    `Write 1 to 2 short, natural, friendly sentences in ${language} that directly answer the user's question using ONLY the facts given.`,
    "Mention only the most important figure(s), copied EXACTLY as written in the facts (same currency symbol and format). Never calculate, round or invent numbers.",
    "If something was not run, say so plainly. No greetings, no lists, no headings, no markdown, no emojis, no follow-up questions.",
    "Do not mention cards, tables, charts or 'below'.",
  ].join("\n");

/** Every number in the reply must appear in the facts; otherwise the reply is rejected. */
const numbersOk = (reply, facts) => {
  const nums = String(reply).match(/\d[\d,]*(?:\.\d+)?/g) || [];
  return nums.map((n) => n.replace(/[,.]+$/, "")).every((n) => facts.includes(n));
};

const phraseReply = async (question, answerData, lang) => {
  const facts = factsOf(answerData);
  if (!facts) return null;
  try {
    const reply = await askAi(
      PHRASE_PROMPT(LANGUAGE_NAMES[lang] || LANGUAGE_NAMES.en),
      [{ role: "user", content: `Question: ${String(question).slice(0, 500)}\n\nFacts:\n${facts}` }],
      { temperature: 0.3, maxTokens: 400, reasoningEffort: "low" },
    );
    const text = String(reply || "").replace(/[*#`]/g, "").trim();
    if (!text || text.length > 600 || !numbersOk(text, facts)) return null;
    return text;
  } catch {
    return null;
  }
};

/** Turns the answer cards into a neat written summary (headings + bullet lines). */
const summaryText = (parts) => {
  const blocks = [];
  const shown = new Set();
  for (const p of parts) {
    const cards = (p.cards || []).filter((c) => c.kind === "summary" || c.kind === "table");
    if (!cards.length && p.reply) blocks.push(p.reply);
    for (const card of cards) {
      const lines = [card.title];
      if (card.kind === "summary") {
        for (const item of card.items) {
          const delta = item.delta ? ` (${item.delta} ${item.deltaLabel || ""})`.replace(/\s+\)/, ")") : "";
          lines.push(`• ${item.label}: ${item.value}${delta}`);
        }
      } else {
        const [first, ...rest] = card.columns;
        for (const row of card.rows) {
          const filled = rest.filter((c) => row[c.key] && row[c.key] !== "—");
          // A row with a single value (e.g. "Not run") reads better without column names.
          const values =
            rest.length > 1 && filled.length > 1 ? filled.map((c) => `${c.label} ${row[c.key]}`) : filled.map((c) => `${row[c.key]}`);
          lines.push(`• ${row[first.key] ?? ""}: ${values.join(" · ") || "—"}`);
          shown.add(String(row[first.key] ?? ""));
        }
      }
      blocks.push(lines.join("\n"));
    }
    // Skip notes already covered by a row above (e.g. "not run" establishments).
    for (const note of p.notes || []) if (![...shown].some((name) => name && note.includes(name))) blocks.push(note);
  }
  return [...new Set(blocks)].join("\n\n");
};
