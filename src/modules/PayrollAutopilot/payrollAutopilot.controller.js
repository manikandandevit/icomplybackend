import { asyncHandler } from "../../core/middleware/asyncHandler.js";
import { success } from "../../core/utils/response.js";
import { payrollAutopilotService } from "./payrollAutopilot.service.js";

export const payrollAutopilotController = {
  access: asyncHandler(async (req, res) => {
    const data = await payrollAutopilotService.access(req.companyId);
    return success(res, { message: "Autopilot access loaded", data });
  }),

  intimate: asyncHandler(async (req, res) => {
    const data = await payrollAutopilotService.intimate(req.companyId, req.body || {}, req.actorName);
    return success(res, { message: `Reminder sent to ${data.managerName || "reporting manager"}`, data });
  }),

  pending: asyncHandler(async (req, res) => {
    const data = await payrollAutopilotService.pending(req.companyId, req.query);
    return success(res, { message: "Pending requests loaded", data });
  }),

  status: asyncHandler(async (req, res) => {
    const data = await payrollAutopilotService.status(req.companyId, req.query.establishmentId);
    return success(res, { message: "Autopilot status loaded", data });
  }),

  saveSettings: asyncHandler(async (req, res) => {
    const data = await payrollAutopilotService.saveSettings(
      req.companyId, req.params.establishmentId, req.body || {}, req.actorName,
    );
    return success(res, { message: "Autopilot settings saved", data });
  }),

  due: asyncHandler(async (req, res) => {
    const jobs = await payrollAutopilotService.due(req.companyId);
    return success(res, { message: "Due payroll runs loaded", data: { jobs } });
  }),

  claim: asyncHandler(async (req, res) => {
    const job = await payrollAutopilotService.claim(req.companyId, req.params.id);
    return success(res, { message: "Payroll run started", data: { job } });
  }),

  retry: asyncHandler(async (req, res) => {
    const job = await payrollAutopilotService.retry(req.companyId, req.params.id);
    return success(res, { message: "Payroll run will be retried", data: { job } });
  }),

  finish: asyncHandler(async (req, res) => {
    const job = await payrollAutopilotService.finish(req.companyId, req.params.id, req.body);
    return success(res, { message: "Payroll run updated", data: { job } });
  }),
};
