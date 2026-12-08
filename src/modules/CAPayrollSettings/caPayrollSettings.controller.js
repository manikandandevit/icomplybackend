import { asyncHandler } from "../../core/middleware/asyncHandler.js";
import { createToast } from "../../core/toast/index.js";
import { fail, success } from "../../core/utils/response.js";
import { caPayrollSettingsRepository as repo } from "./caPayrollSettings.repository.js";

const toId = (v) => {
  const n = Number.parseInt(String(v ?? ""), 10);
  return Number.isInteger(n) && n > 0 ? n : null;
};
const intIn = (v, min, max) => {
  const n = Number.parseInt(String(v ?? ""), 10);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
};

/** Bi-Weekly end day: 1–28, or 31 for "Last day of the month". */
const endDayOf = (v) => {
  const n = intIn(v, 1, 31);
  return n != null && (n <= 28 || n === 31) ? n : null;
};

const checkEstablishment = async (req, res) => {
  const estId = toId(req.params.establishmentId);
  if (!estId || !(await repo.establishmentBelongs(req.companyId, estId))) {
    fail(res, { status: 404, message: "Establishment not found", code: "NOT_FOUND" });
    return null;
  }
  return estId;
};

export const caPayrollSettingsController = {
  get: asyncHandler(async (req, res) => {
    const estId = await checkEstablishment(req, res);
    if (!estId) return undefined;
    const setting = await repo.get(req.companyId, estId);
    return success(res, { message: "Payroll setting loaded", data: { setting } });
  }),

  save: asyncHandler(async (req, res) => {
    const estId = await checkEstablishment(req, res);
    if (!estId) return undefined;
    const b = req.body || {};
    const value = {
      monthlyStartDay: intIn(b.monthlyStartDay, 1, 28),
      monthlyRunDay: intIn(b.monthlyRunDay, 1, 31),
      biWeeklyPeriods: (Array.isArray(b.biWeeklyPeriods) ? b.biWeeklyPeriods : []).map((p) => ({
        // Start 1st–29th (29th only right after a period ending on the 28th).
        startDay: intIn(p?.startDay, 1, 29),
        // End 1st–28th, or 31 = last day of the month.
        endDay: endDayOf(p?.endDay),
        // Run payroll on the end date.
        runDay: endDayOf(p?.endDay),
      })),
    };
    const periodMissing = () => {
      if (value.biWeeklyPeriods.length === 0) return "Bi-Weekly period";
      for (const [i, p] of value.biWeeklyPeriods.entries()) {
        const prev = value.biWeeklyPeriods[i - 1];
        // Period 2+ starts the day after the previous end (no overlap, no gap).
        if (p.startDay == null || (i === 0 && p.startDay > 28) || (prev && (prev.endDay === 31 || p.startDay !== prev.endDay + 1)))
          return `Bi-Weekly period ${i + 1} start date`;
        if (p.endDay == null || p.endDay < p.startDay) return `Bi-Weekly period ${i + 1} end date`;
      }
      return "";
    };
    const missing =
      value.monthlyStartDay == null
        ? "Monthly start date"
        : value.monthlyRunDay == null
          ? "Monthly run payroll date"
          : periodMissing();
    if (missing) return fail(res, { status: 422, message: `Choose the ${missing}`, code: "VALIDATION_ERROR" });
    const setting = await repo.save(req.companyId, estId, value);
    const message = "Payroll setting saved";
    return success(res, { message, data: { setting }, toast: createToast({ type: "success", message }) });
  }),
};
