import { asyncHandler } from "../../core/middleware/asyncHandler.js";
import { createToast } from "../../core/toast/index.js";
import { fail, success } from "../../core/utils/response.js";
import { caLeaveEntitlementsRepository as repo } from "./caLeaveEntitlements.repository.js";
import { caEmployeesRepository } from "../CAEmployees/caEmployees.repository.js";

const toId = (v) => {
  const n = Number.parseInt(String(v ?? ""), 10);
  return Number.isInteger(n) && n > 0 ? n : null;
};

const checkEstablishment = async (req, res) => {
  const estId = toId(req.params.establishmentId);
  if (!estId || !(await repo.establishmentBelongs(req.companyId, estId))) {
    fail(res, { status: 404, message: "Establishment not found", code: "NOT_FOUND" });
    return null;
  }
  return estId;
};

/** levelId from body/query: empty = Common; otherwise it must be a level of this establishment. */
const levelOf = async (req, res, estId, raw) => {
  if (raw == null || raw === "" || raw === "common") return { ok: true, levelId: null };
  const levelId = toId(raw);
  if (!levelId || !(await repo.levelBelongs(req.companyId, estId, levelId))) {
    fail(res, { status: 404, message: "Level not found", code: "NOT_FOUND" });
    return { ok: false };
  }
  return { ok: true, levelId };
};

/** Employee from :employeeId, in this company. */
const employeeOf = async (req, res) => {
  const id = toId(req.params.employeeId);
  const employee = id ? await caEmployeesRepository.findById(id, req.companyId).catch(() => null) : null;
  if (!employee) {
    fail(res, { status: 404, message: "Employee not found", code: "NOT_FOUND" });
    return null;
  }
  return employee;
};

const payload = async (companyId, estId) => {
  const [leaveTypes, data] = await Promise.all([repo.leaveTypes(companyId, estId), repo.get(companyId, estId)]);
  return { leaveTypes, ...data };
};

export const caLeaveEntitlementsController = {
  /** My Profile (employee login): the signed-in employee's establishment + own Extra Leaves, read-only. */
  mine: asyncHandler(async (req, res) => {
    const employee = req.employeeId ? await caEmployeesRepository.findById(req.employeeId, req.companyId).catch(() => null) : null;
    const estId = toId(employee?.establishmentId);
    const extraLeaves = employee ? await repo.listExtra(req.companyId, Number(employee.id)).catch(() => []) : [];
    if (!estId) {
      return success(res, { message: "Leave entitlement loaded", data: { leaveTypes: [], common: [], levels: [], extraLeaves } });
    }
    return success(res, { message: "Leave entitlement loaded", data: { ...(await payload(req.companyId, estId)), extraLeaves } });
  }),

  /** Employee Master → Leave Management → Extra Leaves (admin). */
  listExtra: asyncHandler(async (req, res) => {
    const employee = await employeeOf(req, res);
    if (!employee) return undefined;
    return success(res, { message: "Extra leaves loaded", data: { extraLeaves: await repo.listExtra(req.companyId, Number(employee.id)) } });
  }),

  addExtra: asyncHandler(async (req, res) => {
    const employee = await employeeOf(req, res);
    if (!employee) return undefined;
    const b = req.body || {};
    const name = String(b.name || "").trim().replace(/\s+/g, " ").slice(0, 80);
    const code = String(b.code || "").trim().toUpperCase().slice(0, 12);
    const days = Number(b.days);
    const year = Number.parseInt(String(b.year ?? ""), 10);
    const thisYear = new Date().getFullYear();
    const error = !name
      ? "Enter the leave name"
      : !code
        ? "Enter the code"
        : !Number.isFinite(days) || days <= 0 || days > 366 || Math.round(days * 2) !== days * 2
          ? "Enter the days (0.5 to 366, in half days)"
          : !Number.isInteger(year) || year < thisYear - 1 || year > thisYear + 1
            ? `Choose a year between ${thisYear - 1} and ${thisYear + 1}`
            : "";
    if (error) return fail(res, { status: 400, message: error, code: "VALIDATION_ERROR" });
    const clash = await repo.extraExists(req.companyId, Number(employee.id), { name, code });
    if (clash) {
      return fail(res, { status: 409, message: clash === "name" ? `${name} already added` : `Code ${code} already used`, code: "DUPLICATE" });
    }
    await repo.addExtra(req.companyId, employee, { name, code, days, year });
    return success(res, {
      message: "Extra leave added",
      data: { extraLeaves: await repo.listExtra(req.companyId, Number(employee.id)) },
      toast: createToast({ type: "success", message: `${name} added for ${employee.name || "the employee"}.` }),
    });
  }),

  removeExtra: asyncHandler(async (req, res) => {
    const employee = await employeeOf(req, res);
    if (!employee) return undefined;
    const leaveTypeId = toId(req.params.leaveTypeId);
    if (!leaveTypeId) return fail(res, { status: 404, message: "Extra leave not found", code: "NOT_FOUND" });
    if (await repo.extraInUse(req.companyId, leaveTypeId)) {
      return fail(res, { status: 409, message: "This leave has pending or approved requests, so it can't be removed", code: "IN_USE" });
    }
    if (!(await repo.removeExtra(req.companyId, Number(employee.id), leaveTypeId))) {
      return fail(res, { status: 404, message: "Extra leave not found", code: "NOT_FOUND" });
    }
    return success(res, {
      message: "Extra leave removed",
      data: { extraLeaves: await repo.listExtra(req.companyId, Number(employee.id)) },
      toast: createToast({ type: "success", message: "Extra leave removed." }),
    });
  }),

  /** Every Common / Level leave of the company (Leave Apply and Leave Balance filter by it). */
  index: asyncHandler(async (req, res) => {
    const items = await repo.listAll(req.companyId);
    return success(res, { message: "Leave entitlements loaded", data: { items } });
  }),

  get: asyncHandler(async (req, res) => {
    const estId = await checkEstablishment(req, res);
    if (!estId) return undefined;
    return success(res, { message: "Leave entitlement loaded", data: await payload(req.companyId, estId) });
  }),

  addLevel: asyncHandler(async (req, res) => {
    const estId = await checkEstablishment(req, res);
    if (!estId) return undefined;
    const name = String(req.body?.name || "").trim().replace(/\s+/g, " ").slice(0, 80);
    if (!name) return fail(res, { status: 400, message: "Enter the level name", code: "VALIDATION_ERROR" });
    const level = await repo.addLevel(req.companyId, estId, name);
    if (!level) return fail(res, { status: 409, message: `${name} already exists`, code: "DUPLICATE" });
    return success(res, {
      message: "Level added",
      data: await payload(req.companyId, estId),
      toast: createToast({ type: "success", message: `${name} added.` }),
    });
  }),

  removeLevel: asyncHandler(async (req, res) => {
    const estId = await checkEstablishment(req, res);
    if (!estId) return undefined;
    const levelId = toId(req.params.levelId);
    if (!levelId || !(await repo.removeLevel(req.companyId, estId, levelId))) {
      return fail(res, { status: 404, message: "Level not found", code: "NOT_FOUND" });
    }
    return success(res, {
      message: "Level removed",
      data: await payload(req.companyId, estId),
      toast: createToast({ type: "success", message: "Level removed." }),
    });
  }),

  addLeave: asyncHandler(async (req, res) => {
    const estId = await checkEstablishment(req, res);
    if (!estId) return undefined;
    const level = await levelOf(req, res, estId, req.body?.levelId);
    if (!level.ok) return undefined;
    const leaveTypeId = toId(req.body?.leaveTypeId);
    const types = await repo.leaveTypes(req.companyId, estId);
    const type = types.find((t) => Number(t.id) === leaveTypeId);
    if (!type) return fail(res, { status: 400, message: "Choose a leave type of this establishment", code: "VALIDATION_ERROR" });
    await repo.addLeave(req.companyId, estId, level.levelId, leaveTypeId);
    return success(res, {
      message: "Leave added",
      data: await payload(req.companyId, estId),
      toast: createToast({ type: "success", message: `${type.name} added.` }),
    });
  }),

  removeLeave: asyncHandler(async (req, res) => {
    const estId = await checkEstablishment(req, res);
    if (!estId) return undefined;
    const level = await levelOf(req, res, estId, req.query?.levelId);
    if (!level.ok) return undefined;
    const leaveTypeId = toId(req.params.leaveTypeId);
    if (!leaveTypeId) return fail(res, { status: 400, message: "Leave type not found", code: "VALIDATION_ERROR" });
    await repo.removeLeave(req.companyId, estId, level.levelId, leaveTypeId);
    return success(res, {
      message: "Leave removed",
      data: await payload(req.companyId, estId),
      toast: createToast({ type: "success", message: "Leave removed." }),
    });
  }),

  /**
   * Employee Master → Leave Management: the establishment's leave types, Common leaves
   * and levels with their leaves (read-only, employee-master permission).
   */
  forEmployee: asyncHandler(async (req, res) => {
    const estId = await checkEstablishment(req, res);
    if (!estId) return undefined;
    return success(res, { message: "Leave entitlement loaded", data: await payload(req.companyId, estId) });
  }),
};
