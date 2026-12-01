import { db } from "../../core/db/pool.js";
import { resolveZone, todayIn, zonedDateTimeToUtc } from "../../core/utils/timezone.js";
import { MONTHS as MONTH_NAMES } from "../AiChat/payrollMart.js";
import { caEstablishmentsRepository } from "../CAEstablishments/caEstablishments.repository.js";
import { companyAgentsRepository } from "./companyAgents.repository.js";

const safeQuery = async (sql, params = []) => {
  try {
    const { rows } = await db.query(sql, params);
    return rows;
  } catch {
    return [];
  }
};

const safeCount = async (sql, params = []) => {
  const rows = await safeQuery(sql, params);
  return Number(rows[0]?.cnt) || 0;
};

const actionTitle = (type) =>
  String(type || "")
    .replace(/^employee_/, "Employee ")
    .replace(/_/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());

const prevMonthOf = (ym) => {
  const [y, m] = ym.split("-").map(Number);
  if (m === 1) return `${y - 1}-12`;
  return `${y}-${String(m - 1).padStart(2, "0")}`;
};

const monthNameOf = (ym) => MONTH_NAMES[Number(ym.slice(5, 7)) - 1] || "";

export const getCompanyAgentsSummary = async (companyId) => {
  const cid = Number(companyId);
  const [agents, ests] = await Promise.all([
    companyAgentsRepository.list(cid),
    caEstablishmentsRepository.listByCreator(cid).catch(() => []),
  ]);

  const zone = resolveZone(ests[0]?.timezone || ests[0]?.countryName || ests[0]?.countryId);
  const today = todayIn(zone);
  const todayStart = zonedDateTimeToUtc(today, "00:00:00", zone) || new Date(new Date().setHours(0, 0, 0, 0));
  const todayStartMs = todayStart.getTime();

  const ym = today.slice(0, 7);
  const prevYm = prevMonthOf(ym);
  const monthName = monthNameOf(ym);
  const yearStr = ym.slice(0, 4);

  const [
    actionStatsRows,
    chatStatsRows,
    activeEmployees,
    markedToday,
    otPending,
    leavePending,
    regPending,
    revokePending,
    payrollProcessedEsts,
    otMonthRows,
    leaveMonthRows,
  ] = await Promise.all([
    safeQuery(
      `SELECT agent_id,
              COUNT(*)::int AS total_actions,
              COUNT(*) FILTER (WHERE created_at >= $2)::int AS today_actions,
              COUNT(*) FILTER (WHERE ok IS TRUE)::int AS ok_actions,
              MAX(created_at) AS last_action_at,
              (ARRAY_AGG(action_type ORDER BY created_at DESC))[1] AS last_action_type
         FROM public.ca_ai_agent_actions
        WHERE company_id = $1
        GROUP BY agent_id`,
      [cid, todayStart],
    ),
    safeQuery(
      `SELECT c.agent_id,
              COUNT(DISTINCT c.session_id)::int AS sessions,
              COUNT(DISTINCT c.session_id) FILTER (WHERE c.updated_at >= $2)::int AS sessions_today,
              MAX(c.updated_at) AS last_chat_at,
              COALESCE(SUM((
                SELECT COUNT(*) FROM jsonb_array_elements(c.messages) m
                 WHERE m->>'from' = 'user'
              )), 0)::int AS total_prompts,
              COALESCE(SUM((
                SELECT COUNT(*) FROM jsonb_array_elements(c.messages) m
                 WHERE m->>'from' = 'user' AND (m->>'id') ~ '^[0-9]+$' AND (m->>'id')::bigint >= $3
              )), 0)::int AS today_prompts
         FROM public.ca_ai_agent_chats c
        WHERE c.company_id = $1
        GROUP BY c.agent_id`,
      [cid, todayStart, todayStartMs],
    ),
    safeCount(
      `SELECT COUNT(*)::int AS cnt FROM public.ca_employees
        WHERE created_by_company_id = $1 AND COALESCE(status, 'Active') = 'Active'`,
      [cid],
    ),
    safeCount(
      `SELECT COUNT(DISTINCT employee_id)::int AS cnt FROM public.ca_attendance
        WHERE created_by_company_id = $1 AND date = $2::date`,
      [cid, today],
    ),
    safeCount(
      `SELECT COUNT(*)::int AS cnt FROM public.ca_ot_requests
        WHERE created_by_company_id = $1 AND LOWER(COALESCE(status, 'pending')) = 'pending'`,
      [cid],
    ),
    safeCount(
      `SELECT COUNT(*)::int AS cnt FROM public.ca_leave_requests
        WHERE created_by_company_id = $1 AND LOWER(COALESCE(status, 'pending')) = 'pending'`,
      [cid],
    ),
    safeCount(
      `SELECT COUNT(*)::int AS cnt FROM public.ca_attendance
        WHERE created_by_company_id = $1 AND LOWER(COALESCE(regularization_status, '')) = 'pending'`,
      [cid],
    ),
    safeCount(
      `SELECT COUNT(*)::int AS cnt FROM public.ca_leave_revokes
        WHERE created_by_company_id = $1 AND LOWER(COALESCE(status, 'pending')) = 'pending'`,
      [cid],
    ),
    safeCount(
      `SELECT COUNT(DISTINCT establishment_id)::int AS cnt FROM public.ca_payroll_runs
        WHERE created_by_company_id = $1 AND LOWER(run_month) = LOWER($2) AND run_year::text = $3`,
      [cid, monthName, yearStr],
    ),
    safeQuery(
      `SELECT
          COUNT(*) FILTER (WHERE to_char(COALESCE(work_date, date), 'YYYY-MM') = $2)::int AS curr_cnt,
          COUNT(*) FILTER (WHERE to_char(COALESCE(work_date, date), 'YYYY-MM') = $3)::int AS prev_cnt
         FROM public.ca_ot_requests
        WHERE created_by_company_id = $1`,
      [cid, ym, prevYm],
    ),
    safeQuery(
      `SELECT
          COUNT(*) FILTER (WHERE to_char(start_date, 'YYYY-MM') = $2)::int AS curr_cnt,
          COUNT(*) FILTER (WHERE to_char(start_date, 'YYYY-MM') = $3)::int AS prev_cnt
         FROM public.ca_leave_requests
        WHERE created_by_company_id = $1`,
      [cid, ym, prevYm],
    ),
  ]);

  const actionsByAgent = new Map(actionStatsRows.map((r) => [String(r.agent_id), r]));
  const chatsByAgent = new Map(chatStatsRows.map((r) => [String(r.agent_id), r]));

  let totalActions = 0;
  let okActions = 0;
  let actionsToday = 0;
  let totalPrompts = 0;
  let promptsToday = 0;

  const rawUsage = agents.map((agent) => {
    const aStats = actionsByAgent.get(agent.id);
    const cStats = chatsByAgent.get(agent.id);

    const aTotal = Number(aStats?.total_actions) || 0;
    const aToday = Number(aStats?.today_actions) || 0;
    const aOk = Number(aStats?.ok_actions) || 0;
    const cPrompts = Number(cStats?.total_prompts) || 0;
    const cToday = Number(cStats?.today_prompts) || 0;
    const sessions = Number(cStats?.sessions) || 0;

    totalActions += aTotal;
    okActions += aOk;
    actionsToday += aToday;
    totalPrompts += cPrompts;
    promptsToday += cToday;

    const todayUsage = aToday + cToday;
    const totalUsage = aTotal + cPrompts;

    const timestamps = [aStats?.last_action_at, cStats?.last_chat_at, agent.updatedAt, agent.createdAt]
      .filter(Boolean)
      .map((t) => new Date(t).getTime())
      .filter((ms) => !Number.isNaN(ms));
    const lastActivityAt = timestamps.length ? new Date(Math.max(...timestamps)).toISOString() : agent.createdAt;

    return {
      agentId: agent.id,
      name: agent.name,
      capabilities: agent.capabilities,
      isActive: agent.isActive,
      description: agent.description,
      actionsCount: aTotal,
      actionsToday: aToday,
      promptsCount: cPrompts,
      promptsToday: cToday,
      sessionsCount: sessions,
      todayUsage,
      totalUsage,
      tokensUsed: Number(agent.tokensUsed) || 0,
      lastActionLabel: aStats?.last_action_type ? actionTitle(aStats.last_action_type) : "",
      lastActivityAt,
    };
  });

  const sumToday = rawUsage.reduce((s, x) => s + x.todayUsage, 0);
  const sumTotal = rawUsage.reduce((s, x) => s + x.totalUsage, 0);
  const denom = sumToday > 0 ? sumToday : sumTotal;

  const agentUsage = rawUsage
    .map((item) => {
      const val = sumToday > 0 ? item.todayUsage : item.totalUsage;
      return {
        ...item,
        sharePct: denom > 0 ? Math.round((val / denom) * 100) : 0,
      };
    })
    .sort((a, b) => b.todayUsage - a.todayUsage || b.totalUsage - a.totalUsage || a.name.localeCompare(b.name));

  const activeAgents = agents.filter((a) => a.isActive).length;
  const requestsToday = actionsToday + promptsToday;
  const totalRequests = totalActions + totalPrompts;
  const resolvedPct = totalActions > 0 ? Math.round((okActions / totalActions) * 100) : totalPrompts > 0 ? 100 : null;

  const totalEsts = ests.length;
  const payrollPending = Math.max(0, totalEsts - payrollProcessedEsts);

  const approvalItems = [
    { id: "overtime", label: "Approve overtime claims", count: otPending, path: "/companyadmin/ot" },
    { id: "leave", label: "Approve leave requests", count: leavePending, path: "/companyadmin/leave" },
    { id: "attendance", label: "Confirm attendance corrections", count: regPending, path: "/companyadmin/attendance" },
    { id: "payroll", label: "Review payroll runs", count: payrollPending, path: "/companyadmin/payroll-processing" },
  ];
  if (revokePending > 0) {
    approvalItems.push({ id: "revoke", label: "Review leave revocations", count: revokePending, path: "/companyadmin/revoke" });
  }
  const pendingTotal = approvalItems.reduce((s, item) => s + item.count, 0);

  // Real data insights
  const insights = [];
  if (totalEsts > 0) {
    if (payrollPending === 0) {
      insights.push(`Payroll is processed for all ${totalEsts} establishment${totalEsts === 1 ? "" : "s"} for ${monthName} ${yearStr}.`);
    } else {
      insights.push(`Payroll is ready for ${activeEmployees} employee${activeEmployees === 1 ? "" : "s"} across ${payrollPending} pending establishment${payrollPending === 1 ? "" : "s"}.`);
    }
  } else {
    insights.push("No establishments configured yet — add one to track payroll insights.");
  }

  const otCurr = Number(otMonthRows[0]?.curr_cnt) || 0;
  const otPrev = Number(otMonthRows[0]?.prev_cnt) || 0;
  if (otCurr > 0 && otPrev > 0 && otCurr !== otPrev) {
    const diffPct = Math.round((Math.abs(otCurr - otPrev) / otPrev) * 100);
    insights.push(`Overtime requests are ${diffPct}% ${otCurr > otPrev ? "higher" : "lower"} than last month (${otCurr} vs ${otPrev}).`);
  } else {
    insights.push(`${otCurr} overtime request${otCurr === 1 ? "" : "s"} logged in ${monthName} ${yearStr}.`);
  }

  const notMarkedToday = Math.max(0, activeEmployees - markedToday);
  if (activeEmployees > 0) {
    insights.push(
      notMarkedToday === 0
        ? `All ${activeEmployees} active employees have marked attendance today.`
        : `${notMarkedToday} of ${activeEmployees} active employee${activeEmployees === 1 ? "" : "s"} have not marked attendance today.`,
    );
  } else {
    insights.push("No active employees onboarded yet.");
  }

  const leaveCurr = Number(leaveMonthRows[0]?.curr_cnt) || 0;
  const leavePrev = Number(leaveMonthRows[0]?.prev_cnt) || 0;
  if (leaveCurr > 0 && leavePrev > 0 && leaveCurr !== leavePrev) {
    const diffPct = Math.round((Math.abs(leaveCurr - leavePrev) / leavePrev) * 100);
    insights.push(`Leave requests are ${diffPct}% ${leaveCurr > leavePrev ? "higher" : "lower"} than last month (${leaveCurr} vs ${leavePrev}).`);
  } else {
    insights.push(`${leaveCurr} leave request${leaveCurr === 1 ? "" : "s"} submitted in ${monthName} ${yearStr}.`);
  }

  const totalTokensUsed = agents.reduce((s, a) => s + (Number(a.tokensUsed) || 0), 0);

  return {
    summary: {
      activeAgents,
      totalAgents: agents.length,
      pausedAgents: agents.length - activeAgents,
      employeesServed: activeEmployees,
      requestsToday,
      totalRequests,
      totalTokensUsed,
      resolvedPct,
      totalActions,
      hasTodayActivity: sumToday > 0,
    },
    agentUsage,
    pendingApprovals: {
      total: pendingTotal,
      items: approvalItems,
    },
    insights,
  };
};
