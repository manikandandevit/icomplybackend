import { AppError } from "../../core/errors/AppError.js";
import { calculateSandwichLeave } from "../../core/leave/sandwichLeave.js";
import { countSessionDays, isWorkingDay, normalizeSession, SESSION_FULL } from "../../core/leave/workingDays.js";
import { bridgedOffDays, firstOverlap, formatLeaveDates, leaveDatesOf, slotsOf, totalUnits } from "../../core/leave/leaveDates.js";
import { notifyLeaveStatus, notifyLeaveSubmitted } from "../../core/mail/leaveMail.js";
import { caEmployeesRepository } from "../CAEmployees/caEmployees.repository.js";
import { caEstablishmentsRepository } from "../CAEstablishments/caEstablishments.repository.js";
import { caHrMasterRepository } from "../CAHrMaster/caHrMaster.repository.js";
import { caPermissionsService } from "../CAPermissions/caPermissions.service.js";
import { caLeaveRequestsRepository } from "./caLeaveRequests.repository.js";
import { leaveCalendarFor } from "./leaveCalendar.js";
import { caLeaveYearBalancesService } from "../CALeaveYearBalances/caLeaveYearBalances.service.js";
import { caFcmService } from "../CANotifications/caFcm.service.js";
import { caLeaveEntitlementsRepository } from "../CALeaveEntitlements/caLeaveEntitlements.repository.js";

const leaveTypeName = (item) => {
  const name = item?.values?.name || "Leave";
  return item?.values?.code ? `${name} (${item.values.code})` : name;
};

export const leaveActorFromReq = (req) => ({
  employeeId: req.employeeId ? String(req.employeeId) : null,
  isOwner: Boolean(req.isCompanyOwner),
  isCaUser: Boolean(req.caUserId),
  actorName: req.actorName || "",
  departmentId: req.departmentId ? String(req.departmentId) : null,
  departmentName: req.departmentName || null,
  designationId: req.designationId ? String(req.designationId) : null,
  designationName: req.designationName || null,
  allowedModules: req.allowedModules || [],
});

/**
 * Rejects when any date + half of `request` is already taken by another
 * Pending / Approved request (works for day-line and range requests).
 */
const assertNoOverlap = async (companyId, employeeId, request, excludeId = null) => {
  const existing = await caLeaveRequestsRepository.findInRange(
    companyId,
    employeeId,
    request.startDate,
    request.endDate,
    ["Pending", "Approved"],
    excludeId,
  );
  if (!existing.length) return;
  const mine = slotsOf(request);
  for (const other of existing) {
    const date = firstOverlap(mine, slotsOf(other));
    if (date) {
      throw new AppError(`Leave already applied for ${date}`, 422, "LEAVE_DATES_OVERLAP");
    }
  }
};

export const isCompanyPrivileged = (actor) => Boolean(actor?.isOwner || actor?.isCaUser || !actor?.employeeId);

const reportingIdOf = (request, employee) =>
  String(request?.reportingToId || employee?.details?.reportingToId || "").trim();

export const assertCanReviewLeave = async (request, actor, employee, companyId) => {
  // 1. SOX Maker-Checker: Absolutely no self-approval under any circumstances
  if (actor.employeeId && String(request.employeeId) === String(actor.employeeId)) {
    throw new AppError("You cannot review or approve your own leave request", 403, "SELF_APPROVAL_FORBIDDEN");
  }

  // 2. Privileged owner or full-admin
  if (actor.isOwner || actor.allowedModules?.includes("all")) {
    return;
  }

  if (!actor?.employeeId) {
    throw new AppError("You cannot review this leave request", 403, "FORBIDDEN");
  }

  // 3. Direct reporting manager hierarchy
  if (reportingIdOf(request, employee) === String(actor.employeeId)) {
    return;
  }

  // 4. Dynamic designation permission scope
  const designationScope = await caPermissionsService.getScope(companyId, actor, "leave-requests");
  if (designationScope === "all") {
    return;
  }

  if (designationScope === "department") {
    const reqDeptId = String(employee?.departmentId || employee?.department_id || "");
    const actorDeptId = String(actor?.departmentId || "");
    if (reqDeptId && actorDeptId && reqDeptId === actorDeptId) {
      return;
    }
    throw new AppError("You can only review leave requests in your department", 403, "DEPARTMENT_MISMATCH");
  }

  throw new AppError("You can only review your team's leave requests", 403, "FORBIDDEN");
};

export const caLeaveRequestsService = {
  async list(companyId, actor, scope, companyAccess) {
    let designationScope = "self";
    if (isCompanyPrivileged(actor)) {
      designationScope = "all";
    } else {
      designationScope = await caPermissionsService.getScope(companyId, actor, "leave-requests");
    }

    const rows = await caLeaveRequestsRepository.list(companyId, { scope, actor, designationScope });
    const { isAllCompanyAccess, matchesCompanyAccess } = await import("../../core/access/companyAccess.js");
    return rows.filter((row) => 
      isAllCompanyAccess(companyAccess) || 
      matchesCompanyAccess(companyAccess, row.companyName, row.establishmentName)
    );
  },

  balances: (companyId, year, actor, companyAccess) => caLeaveYearBalancesService.listYear(companyId, year, actor, companyAccess),

  async create(companyId, payload, actor = {}) {
    const next = { ...payload };
    if (!isCompanyPrivileged(actor) && actor.employeeId) {
      next.employeeId = String(actor.employeeId);
    }

    const employee = await caEmployeesRepository.findById(next.employeeId, companyId);
    if (!employee) {
      throw new AppError("Employee not found", 404, "EMPLOYEE_NOT_FOUND");
    }
    if (String(employee.establishmentId) !== String(next.establishmentId)) {
      throw new AppError("Employee does not belong to this establishment", 422, "EMPLOYEE_ESTABLISHMENT_MISMATCH");
    }

    const establishment = await caEstablishmentsRepository.findById(next.establishmentId);
    if (!establishment) {
      throw new AppError("Establishment not found", 404, "ESTABLISHMENT_NOT_FOUND");
    }

    const leaveType = await caHrMasterRepository.findById(next.leaveTypeId, companyId, "leave-types");
    if (!leaveType) {
      throw new AppError("Leave type not found", 404, "LEAVE_TYPE_NOT_FOUND");
    }

    const leaveTypeEstId = leaveType.values?.establishmentId;
    if (
      leaveTypeEstId &&
      String(leaveTypeEstId).toLowerCase() !== "all" &&
      String(leaveTypeEstId) !== String(next.establishmentId)
    ) {
      throw new AppError("Selected leave type is not applicable to this establishment", 422, "LEAVE_TYPE_ESTABLISHMENT_MISMATCH");
    }

    // Employee Master → Leave Management: only the employee's Common / Level leaves.
    const isEntitled = await caLeaveEntitlementsRepository.allowedChecker(companyId);
    if (!isEntitled(employee, leaveType.id)) {
      throw new AppError("This leave type is not in the employee's leave entitlement", 422, "LEAVE_NOT_ENTITLED");
    }

    const calendar = await leaveCalendarFor(companyId, employee, establishment);
    next.session = normalizeSession(next.session);

    const dayLines = leaveDatesOf(next);
    if (dayLines.length) {
      // Day lines: separate dates, each with its own session, in one request.
      for (const item of dayLines) {
        const holiday = calendar.holidayMap?.get(item.date);
        if (holiday) {
          throw new AppError(
            `${item.date} is a declared Holiday: ${holiday}. Leave is not required on holidays.`,
            422,
            "LEAVE_ON_HOLIDAY",
          );
        }
        if (!isWorkingDay(item.date, calendar)) {
          throw new AppError(
            `${item.date} is a weekly off (${calendar.weekOffDay}). Leave is not required.`,
            422,
            "LEAVE_ON_WEEKOFF",
          );
        }
      }

      await assertNoOverlap(companyId, employee.id, next);

      const year = Number(String(next.startDate).slice(0, 4)) || new Date().getFullYear();
      const entitled = await caLeaveYearBalancesService.entitledFor(companyId, employee, leaveType, year);
      const used = await caLeaveRequestsRepository.usedDays(companyId, employee.id, leaveType.id, year);
      const remaining = Math.max(entitled - used, 0);

      const units = totalUnits(dayLines);
      const isSandwichEnabled = String(leaveType?.values?.sandwich || "no").toLowerCase() === "yes";
      // Sandwich rule: week offs / holidays between two picked full days are charged too.
      const sandwichDates = isSandwichEnabled ? bridgedOffDays(dayLines, calendar) : [];
      const totalDays = units + sandwichDates.length;
      if (!isSandwichEnabled && units > remaining) {
        throw new AppError(`Only ${remaining} days available`, 422, "LEAVE_BALANCE_EXCEEDED");
      }
      const paidDays = isSandwichEnabled ? Math.min(remaining, totalDays) : units;
      const lopDays = Math.max(totalDays - paidDays, 0);

      next.days = totalDays;
      next.sandwichDays = sandwichDates.length;
      next.paidDays = paidDays;
      next.lopDays = lopDays;
      next.isSandwich = sandwichDates.length > 0;
      next.sandwichDetails = {
        workingDays: units,
        sandwichDays: sandwichDates.length,
        sandwichDates,
        paidDays,
        lopDays,
        deductions: [{ leaveTypeId: String(leaveType.id), leaveTypeName: leaveTypeName(leaveType), days: paidDays }],
      };
      next.session = SESSION_FULL;
      next.leaveDates = dayLines;
    } else {
      // 1. Holiday boundary check: Leave cannot start or end on declared holiday
      const startHoliday = calendar.holidayMap?.get(next.startDate);
      if (startHoliday) {
        throw new AppError(
          `Leave cannot start on a declared Holiday: ${startHoliday} (${next.startDate}). Leave is not required on holidays.`,
          422,
          "LEAVE_ON_HOLIDAY"
        );
      }
      const endHoliday = calendar.holidayMap?.get(next.endDate);
      if (endHoliday) {
        throw new AppError(
          `Leave cannot end on a declared Holiday: ${endHoliday} (${next.endDate}). Leave is not required on holidays.`,
          422,
          "LEAVE_ON_HOLIDAY"
        );
      }

      // 2. Single-day week-off check
      if (next.startDate === next.endDate && !isWorkingDay(next.startDate, calendar)) {
        throw new AppError(
          `Selected date (${next.startDate}) is a weekly off (${calendar.weekOffDay}). Leave is not required.`,
          422,
          "LEAVE_ON_WEEKOFF"
        );
      }

      await assertNoOverlap(companyId, employee.id, next);

      const year = Number(String(next.startDate).slice(0, 4)) || new Date().getFullYear();
      const entitled = await caLeaveYearBalancesService.entitledFor(companyId, employee, leaveType, year);
      const used = await caLeaveRequestsRepository.usedDays(companyId, employee.id, leaveType.id, year);
      const remaining = Math.max(entitled - used, 0);

      const allLeaveTypes = await caHrMasterRepository.list(companyId, "leave-types");
      const otherSandwichBalances = [];
      for (const lt of allLeaveTypes) {
        const isSand = String(lt.values?.sandwich || "no").toLowerCase() === "yes";
        if (isSand && String(lt.id) !== String(leaveType.id) && isEntitled(employee, lt.id)) {
          const ent = await caLeaveYearBalancesService.entitledFor(companyId, employee, lt, year);
          const u = await caLeaveRequestsRepository.usedDays(companyId, employee.id, lt.id, year);
          otherSandwichBalances.push({
            leaveTypeId: String(lt.id),
            leaveTypeName: leaveTypeName(lt),
            remaining: Math.max(ent - u, 0),
          });
        }
      }

      const existingLeaves = await caLeaveRequestsRepository.list(companyId, {
        scope: "mine",
        actor: { employeeId: employee.id },
      });

      const sandwichCalc = calculateSandwichLeave({
        startDate: next.startDate,
        endDate: next.endDate,
        session: next.session,
        leaveType,
        calendar,
        existingLeaves,
        primaryBalance: remaining,
        otherSandwichBalances,
      });

      if (sandwichCalc.workingDays <= 0 && !sandwichCalc.isSandwich) {
        throw new AppError("Selected dates are week off or holidays. Choose working days.", 422, "LEAVE_NO_WORKING_DAYS");
      }

      const isSandwichEnabled = String(leaveType?.values?.sandwich || "no").toLowerCase() === "yes";
      if (!isSandwichEnabled && sandwichCalc.workingDays > remaining) {
        throw new AppError(`Only ${remaining} days available`, 422, "LEAVE_BALANCE_EXCEEDED");
      }

      next.days = sandwichCalc.totalDays;
      next.sandwichDays = sandwichCalc.sandwichDays;
      next.paidDays = sandwichCalc.paidDays;
      next.lopDays = sandwichCalc.lopDays;
      next.isSandwich = sandwichCalc.isSandwich;
      next.sandwichDetails = {
        workingDays: sandwichCalc.workingDays,
        sandwichDays: sandwichCalc.sandwichDays,
        sandwichDates: sandwichCalc.sandwichDates,
        paidDays: sandwichCalc.paidDays,
        lopDays: sandwichCalc.lopDays,
        deductions: sandwichCalc.deductions,
      };

    }

    const reportingToId = employee.details?.reportingToId || employee.reporting_to_id || employee.reportingToId || "";
    const approverName = employee.details?.reportingToName || employee.reporting_to_name || employee.reportingToName || "";

    const created = await caLeaveRequestsRepository.create(companyId, {
      ...next,
      establishmentName: establishment.name,
      employeeName: employee.name,
      employeeCode: employee.employeeCode,
      leaveTypeName: leaveTypeName(leaveType),
      approverName,
      reportingToId,
    });
    if (!created) {
      throw new AppError("Unable to create leave request", 500, "LEAVE_REQUEST_CREATE_FAILED");
    }
    void notifyLeaveSubmitted({ companyId, employee, request: created, kind: "leave" });
    void caFcmService.notifyApproversOfLeaveRequest({ companyId, employee, request: created });
    return created;
  },

  async approve(id, companyId, reviewedByName = "", actor = {}) {
    const request = await caLeaveRequestsRepository.findById(id, companyId);
    if (!request) {
      throw new AppError("Leave request not found", 404, "LEAVE_REQUEST_NOT_FOUND");
    }
    if (request.status !== "Pending") {
      throw new AppError("Only pending requests can be approved", 422, "LEAVE_REQUEST_NOT_PENDING");
    }

    const employee = await caEmployeesRepository.findById(request.employeeId, companyId);
    await assertCanReviewLeave(request, actor, employee, companyId);

    const leaveType = await caHrMasterRepository.findById(request.leaveTypeId, companyId, "leave-types");
    if (!employee || !leaveType) {
      throw new AppError("Leave request data is incomplete", 422, "LEAVE_REQUEST_INVALID");
    }

    await assertNoOverlap(companyId, request.employeeId, request, request.id);

    const year = Number(String(request.startDate).slice(0, 4)) || new Date().getFullYear();
    const entitled = await caLeaveYearBalancesService.entitledFor(companyId, employee, leaveType, year);
    // Approved requests + Pending requests applied before this one (first applied gets priority).
    const used = await caLeaveRequestsRepository.usedDaysBefore(companyId, employee.id, leaveType.id, year, request.id);
    const remaining = Math.max(entitled - used, 0);
    const totalDays = Number(request.days) || 0;
    const paidNeeded = request.paidDays != null ? Number(request.paidDays) || 0 : totalDays;
    const sandwichEnabled = String(leaveType?.values?.sandwich || "no").toLowerCase() === "yes";
    // Requests that took days from other leave types keep their saved split
    // (a deduction from the request's own leave type doesn't count).
    const crossType =
      Array.isArray(request.sandwichDetails?.deductions) &&
      request.sandwichDetails.deductions.some((d) => String(d?.leaveTypeId) !== String(request.leaveTypeId));

    if (sandwichEnabled && !crossType) {
      // Re-split with today's balance: paid days first, the rest LOP. A balance freed since the
      // request was made (e.g. another request rejected) turns LOP back into paid days.
      const paid = Math.min(remaining, totalDays);
      const lop = Math.max(totalDays - paid, 0);
      if (paid !== paidNeeded || lop !== (Number(request.lopDays) || 0)) {
        await caLeaveRequestsRepository.updatePaidLop(request.id, companyId, paid, lop);
      }
    } else if (!sandwichEnabled && paidNeeded > remaining) {
      // Paid days (not the LOP part) must fit in the balance.
      throw new AppError(`Only ${remaining} days available`, 422, "LEAVE_BALANCE_EXCEEDED");
    }

    const updated = await caLeaveRequestsRepository.updateStatus(id, companyId, {
      status: "Approved",
      reviewedByName,
    });
    if (!updated) {
      throw new AppError("Unable to approve leave request", 500, "LEAVE_REQUEST_UPDATE_FAILED");
    }
    void notifyLeaveStatus({
      companyId,
      employee,
      request: updated,
      action: "approved",
      reviewedByName,
    });
    void caFcmService.notifyEmployeeOfLeaveStatus({
      companyId,
      employeeId: request.employeeId,
      status: "Approved",
      leaveTypeName: request.leaveTypeName,
      startDate: request.startDate,
      endDate: request.endDate,
      datesText: formatLeaveDates(request),
      reviewedByName,
    });
    return updated;
  },

  async reject(id, companyId, rejectReason, reviewedByName = "", actor = {}) {
    const request = await caLeaveRequestsRepository.findById(id, companyId);
    if (!request) {
      throw new AppError("Leave request not found", 404, "LEAVE_REQUEST_NOT_FOUND");
    }
    if (request.status !== "Pending") {
      throw new AppError("Only pending requests can be rejected", 422, "LEAVE_REQUEST_NOT_PENDING");
    }

    const employee = await caEmployeesRepository.findById(request.employeeId, companyId);
    await assertCanReviewLeave(request, actor, employee, companyId);

    const reason = String(rejectReason || "").trim();
    if (!reason) {
      throw new AppError("Enter reject reason", 422, "REJECT_REASON_REQUIRED");
    }

    const updated = await caLeaveRequestsRepository.updateStatus(id, companyId, {
      status: "Rejected",
      rejectReason: reason,
      reviewedByName,
    });
    if (!updated) {
      throw new AppError("Unable to reject leave request", 500, "LEAVE_REQUEST_UPDATE_FAILED");
    }
    void notifyLeaveStatus({
      companyId,
      employee,
      request: updated,
      action: "rejected",
      reviewedByName,
    });
    void caFcmService.notifyEmployeeOfLeaveStatus({
      companyId,
      employeeId: request.employeeId,
      status: "Rejected",
      leaveTypeName: request.leaveTypeName,
      startDate: request.startDate,
      endDate: request.endDate,
      datesText: formatLeaveDates(request),
      reviewedByName,
      rejectReason: reason,
    });
    return updated;
  },

  async cancel(id, companyId, actor = {}) {
    const request = await caLeaveRequestsRepository.findById(id, companyId);
    if (!request) {
      throw new AppError("Leave request not found", 404, "LEAVE_REQUEST_NOT_FOUND");
    }
    if (request.status !== "Pending" && request.status !== "Approved") {
      throw new AppError("Only pending or approved leave can be cancelled/revoked", 422, "LEAVE_REQUEST_NOT_CANCELLABLE");
    }
    if (!isCompanyPrivileged(actor) && String(request.employeeId) !== String(actor.employeeId)) {
      throw new AppError("You can only cancel your own leave request", 403, "FORBIDDEN");
    }
    
    const updated = await caLeaveRequestsRepository.updateStatus(id, companyId, {
      status: "Cancelled",
      reviewedByName: actor.name || "Company Admin",
    });

    if (!updated) {
      throw new AppError("Unable to cancel leave request", 500, "LEAVE_REQUEST_CANCEL_FAILED");
    }
    return updated;
  },
};
