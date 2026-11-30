import { AppError } from "../../core/errors/AppError.js";
import { payrollAutopilotRepository as repo } from "./payrollAutopilot.repository.js";
import { caFcmService } from "../CANotifications/caFcm.service.js";
import { caFcmRepository } from "../CANotifications/caFcm.repository.js";

/** A reporting manager can be reminded about the same request once every 5 minutes. */
export const INTIMATE_COOLDOWN_MS = 5 * 60 * 1000;

const REQUEST_LABELS = {
  leave: { name: "leave request", url: "/companyadmin/leave" },
  ot: { name: "OT request", url: "/companyadmin/ot" },
  regularization: { name: "attendance regularization request", url: "/companyadmin/attendance?tab=requests" },
  revoke: { name: "leave revoke request", url: "/companyadmin/leave" },
};

/** Kept for reference; Agent Hub was removed, so Payroll Autopilot is available to every company. */
export const AUTOPILOT_AGENT_TYPE = "payroll-autopilot";

// Agent Hub (where Autopilot used to be bought) has been removed: every company has access.
const hasAccess = async (_companyId) => true;
const requireAccess = async (_companyId) => {};

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

const ymd = (d) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

const startOfDay = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate());

/**
 * The run in focus for a settings row: this month's run date until that
 * month's payroll is done, then next month's.
 */
const scheduleFor = (settings, today, monthOffset = 0) => {
  const base = new Date(today.getFullYear(), today.getMonth() + monthOffset, 1);
  const runDate = new Date(base.getFullYear(), base.getMonth(), settings.runDay);
  const payMonth = settings.payrollPeriod === "previous"
    ? new Date(base.getFullYear(), base.getMonth() - 1, 1)
    : base;
  const checkFrom = new Date(runDate);
  checkFrom.setDate(checkFrom.getDate() - settings.checkDaysBefore);
  return {
    runDate,
    checkFrom,
    month: MONTHS[payMonth.getMonth()],
    year: String(payMonth.getFullYear()),
  };
};

const blockerList = (settings, pending) => {
  const list = [];
  if (settings.blockOnOt && pending.ot.count > 0) {
    list.push({ type: "ot", label: "Pending OT requests", ...pending.ot });
  }
  if (settings.blockOnRegularization && pending.regularization.count > 0) {
    list.push({ type: "regularization", label: "Pending regularization requests", ...pending.regularization });
  }
  if (settings.blockOnLeave && pending.leave.count > 0) {
    list.push({ type: "leave", label: "Pending leave requests", ...pending.leave });
  }
  return list;
};

const summary = (blockers) => blockers.map((b) => `${b.count} ${b.label.toLowerCase()}`).join(", ");

/** Checks one establishment's autopilot and records the job state. */
const evaluate = async (companyId, settings, now = new Date()) => {
  const today = startOfDay(now);
  let plan = scheduleFor(settings, today);
  const establishment = await repo.establishment(companyId, settings.establishmentId);
  if (!establishment) return { plan, job: null, blockers: [] };

  let existing = await repo.findJob(companyId, settings.establishmentId, plan.month, plan.year);
  const doneThisMonth =
    existing?.status === "completed" ||
    (await repo.payrollAlreadyRun(companyId, settings.establishmentId, plan.month, plan.year));
  if (doneThisMonth && today >= plan.runDate) {
    if (existing && existing.status !== "completed" && existing.status !== "skipped") {
      await repo.upsertJob(companyId, {
        ...existing, scheduledFor: ymd(plan.runDate), status: "skipped",
        blockers: [], message: "Payroll was already run manually",
      });
    }
    plan = scheduleFor(settings, today, 1);
    existing = await repo.findJob(companyId, settings.establishmentId, plan.month, plan.year);
  }

  const pending = await repo.pendingItems(companyId, settings.establishmentId, plan.month, plan.year);
  const blockers = blockerList(settings, pending);

  if (today < plan.checkFrom) return { plan, job: existing, blockers };
  if (existing && ["completed", "running", "skipped", "failed"].includes(existing.status)) return { plan, job: existing, blockers };
  if (await repo.payrollAlreadyRun(companyId, settings.establishmentId, plan.month, plan.year)) {
    const job = await repo.upsertJob(companyId, {
      establishmentId: settings.establishmentId, establishmentName: establishment.name,
      month: plan.month, year: plan.year, scheduledFor: ymd(plan.runDate),
      status: "skipped", blockers: [], message: "Payroll was already run manually",
    });
    return { plan, job, blockers };
  }

  const isRunDay = today >= plan.runDate;
  let status;
  let message;
  if (blockers.length > 0) {
    status = "blocked";
    message = isRunDay
      ? `Payroll on hold: ${summary(blockers)}. It will run automatically once these are cleared.`
      : `Clear before ${ymd(plan.runDate)}: ${summary(blockers)}.`;
  } else if (isRunDay) {
    status = "due";
    message = "All checks passed. Payroll will run now.";
  } else {
    status = "waiting";
    message = `All checks passed. Payroll will run on ${ymd(plan.runDate)}.`;
  }
  const job = await repo.upsertJob(companyId, {
    establishmentId: settings.establishmentId, establishmentName: establishment.name,
    month: plan.month, year: plan.year, scheduledFor: ymd(plan.runDate), status, blockers, message,
  });
  return { plan, job, blockers };
};

const evaluateCompany = async (companyId) => {
  const list = await repo.listEnabled(companyId);
  for (const settings of list) {
    try {
      await evaluate(companyId, settings);
    } catch (error) {
      console.error("Payroll autopilot check failed", companyId, settings.establishmentId, error);
    }
  }
};

const DEFAULTS = {
  enabled: false, runDay: 26, payrollPeriod: "current", checkDaysBefore: 3,
  blockOnOt: true, blockOnRegularization: true, blockOnLeave: true,
};

export const payrollAutopilotService = {
  DEFAULTS,

  async access(_companyId) {
    // No purchase needed any more; the Payroll page shows its default Autopilot icon (no image).
    return { enabled: true, agent: { id: AUTOPILOT_AGENT_TYPE, name: "Payroll Autopilot", imageUrl: null } };
  },

  /** Pending OT / regularization / leave revoke requests for the chosen month. */
  async pending(companyId, query) {
    await requireAccess(companyId);
    const { establishmentId, month, year } = query || {};
    if (!establishmentId || !MONTHS.includes(month) || !/^\d{4}$/.test(String(year || ""))) {
      throw new AppError("Establishment, month and year are required", 400, "BAD_REQUEST");
    }
    const groups = await repo.pendingDetails(companyId, establishmentId, month, String(year));
    const total = groups.reduce((sum, g) => sum + g.items.length, 0);
    const alreadyRun = await repo.payrollAlreadyRun(companyId, establishmentId, month, String(year));
    return { month, year: String(year), groups, total, ready: total === 0, alreadyRun };
  },

  /** Reminds the employee's reporting manager to act on a pending request. */
  async intimate(companyId, body, sentBy) {
    await requireAccess(companyId);
    const type = String(body?.type || "");
    const label = REQUEST_LABELS[type];
    if (!label || !/^\d+$/.test(String(body?.requestId || ""))) {
      throw new AppError("A valid request is required", 400, "BAD_REQUEST");
    }
    const request = await repo.pendingRequest(companyId, type, body.requestId);
    if (!request) throw new AppError("This request is no longer pending", 409, "NOT_PENDING");
    if (!request.managerId) {
      throw new AppError(`No reporting manager is assigned for ${request.employeeName}`, 422, "NO_MANAGER");
    }
    const last = await repo.lastIntimation(companyId, type, request.id);
    if (last?.last_sent_at) {
      const waitMs = new Date(last.last_sent_at).getTime() + INTIMATE_COOLDOWN_MS - Date.now();
      if (waitMs > 0) {
        throw new AppError(`Already sent. You can send again in ${Math.ceil(waitMs / 60000)} min`, 429, "TOO_SOON");
      }
    }

    const dates = request.toDate && request.toDate !== request.date ? `${request.date} to ${request.toDate}` : request.date;
    const payrollMonth = body?.month && body?.year ? ` ${body.month} ${body.year}` : "";
    const title = "Action needed for payroll";
    const text =
      `Please complete ${request.employeeName}${request.employeeCode ? ` (${request.employeeCode})` : ""}'s pending ` +
      `${label.name}${dates ? ` for ${dates}` : ""}. Payroll${payrollMonth} is waiting on it.`;
    const data = {
      type: "PAYROLL_PENDING_REMINDER",
      requestType: type,
      requestId: request.id,
      employeeId: request.employeeId,
      employeeName: request.employeeName,
      url: label.url,
    };

    await caFcmRepository.saveInAppNotification({
      companyId, targetUserType: "employee", targetUserId: request.managerId, title, body: text, data,
    });
    const tokens = await caFcmRepository.getEmployeeTokens(companyId, request.managerId).catch(() => []);
    if (tokens.length > 0) {
      await caFcmService.sendPushNotification(tokens, { title, body: text, data }).catch(() => {});
    }

    const saved = await repo.recordIntimation(companyId, type, request.id, request.managerId, sentBy);
    return {
      managerName: request.managerName,
      lastIntimatedAt: saved.last_sent_at,
      intimatedCount: Number(saved.sent_count || 1),
    };
  },

  async status(companyId, establishmentId) {
    await requireAccess(companyId);
    if (!establishmentId) throw new AppError("Establishment is required", 400, "BAD_REQUEST");
    const stored = await repo.getSettings(companyId, establishmentId);
    const settings = { establishmentId: String(establishmentId), ...DEFAULTS, ...(stored || {}) };
    let plan = scheduleFor(settings, startOfDay(new Date()));
    let blockers = [];
    if (settings.enabled) {
      const result = await evaluate(companyId, settings);
      plan = result.plan;
      blockers = result.blockers;
    } else {
      blockers = blockerList(settings, await repo.pendingItems(companyId, establishmentId, plan.month, plan.year));
    }
    const jobs = await repo.listJobs(companyId, establishmentId);
    return {
      settings,
      nextRun: { date: ymd(plan.runDate), checkFrom: ymd(plan.checkFrom), month: plan.month, year: plan.year },
      blockers,
      jobs,
    };
  },

  async saveSettings(companyId, establishmentId, body, updatedBy) {
    await requireAccess(companyId);
    if (!establishmentId) throw new AppError("Establishment is required", 400, "BAD_REQUEST");
    const runDay = Number(body.runDay);
    const checkDaysBefore = Number(body.checkDaysBefore);
    if (!Number.isInteger(runDay) || runDay < 1 || runDay > 28) {
      throw new AppError("Run day must be between 1 and 28", 422, "VALIDATION_ERROR");
    }
    if (!Number.isInteger(checkDaysBefore) || checkDaysBefore < 0 || checkDaysBefore > 10) {
      throw new AppError("Check days before must be between 0 and 10", 422, "VALIDATION_ERROR");
    }
    await repo.saveSettings(companyId, establishmentId, {
      enabled: body.enabled === true,
      runDay,
      payrollPeriod: body.payrollPeriod === "previous" ? "previous" : "current",
      checkDaysBefore,
      blockOnOt: body.blockOnOt !== false,
      blockOnRegularization: body.blockOnRegularization !== false,
      blockOnLeave: body.blockOnLeave !== false,
    }, updatedBy);
    return this.status(companyId, establishmentId);
  },

  /** Jobs whose run date has come and that have no blockers (re-checked now). */
  async due(companyId) {
    if (!(await hasAccess(companyId))) return [];
    await evaluateCompany(companyId);
    return repo.dueJobs(companyId);
  },

  async claim(companyId, jobId) {
    await requireAccess(companyId);
    const job = await repo.claimJob(companyId, jobId);
    if (!job) throw new AppError("This payroll run is no longer due", 409, "JOB_NOT_DUE");
    return job;
  },

  async finish(companyId, jobId, body) {
    const job = await repo.finishJob(companyId, jobId, {
      ok: body?.ok === true,
      employees: Number.isFinite(Number(body?.employees)) ? Number(body.employees) : null,
      message: String(body?.message || "").slice(0, 500),
    });
    if (!job) throw new AppError("Payroll run not found", 404, "NOT_FOUND");
    return job;
  },

  async retry(companyId, jobId) {
    await requireAccess(companyId);
    const job = await repo.resetFailedJob(companyId, jobId);
    if (!job) throw new AppError("Only a failed run can be retried", 409, "JOB_NOT_FAILED");
    await evaluateCompany(companyId);
    return job;
  },

  /** Background check of every enabled autopilot (keeps blockers and status current). */
  async tick() {
    const list = await repo.listEnabled();
    const companies = [...new Set(list.map((s) => s.companyId))];
    for (const companyId of companies) {
      if (await hasAccess(companyId)) await evaluateCompany(companyId);
    }
  },
};

let timer = null;

/** Starts the background autopilot check (every 15 minutes). */
export const startPayrollAutopilotScheduler = () => {
  if (timer) return;
  const run = () =>
    payrollAutopilotService.tick().catch((error) => console.error("Payroll autopilot tick failed", error));
  const first = setTimeout(run, 90 * 1000);
  first.unref();
  timer = setInterval(run, 15 * 60 * 1000);
  timer.unref();
};
