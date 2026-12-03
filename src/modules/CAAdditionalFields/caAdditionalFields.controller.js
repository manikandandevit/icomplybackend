import { asyncHandler } from "../../core/middleware/asyncHandler.js";
import { AppError } from "../../core/errors/AppError.js";
import { createToast } from "../../core/toast/index.js";
import { fail, success } from "../../core/utils/response.js";
import { caAdditionalFieldsService as service } from "./caAdditionalFields.service.js";
import { validateFieldBody } from "./caAdditionalFields.validator.js";

/** Wraps a handler: AppError → clean API error. */
const handle = (fn) =>
  asyncHandler(async (req, res) => {
    try {
      return await fn(req, res);
    } catch (error) {
      if (error instanceof AppError) {
        return fail(res, { status: error.statusCode, message: error.message, code: error.code });
      }
      throw error;
    }
  });

const parsed = (req, res) => {
  const { isValid, errors, value } = validateFieldBody(req.body);
  if (!isValid) {
    fail(res, { status: 422, message: Object.values(errors)[0] || "Validation failed", code: "VALIDATION_ERROR", errors });
    return null;
  }
  return value;
};

const isEmployeeUser = (req) => Boolean(req.employeeId && !req.caUserId && !req.isCompanyOwner);

const ok = (res, message, data, toast = true) =>
  success(res, { message, data, ...(toast ? { toast: createToast({ type: "success", message }) } : {}) });

export const caAdditionalFieldsController = {
  list: handle(async (req, res) => {
    const [fields, counts] = await Promise.all([
      service.list(req.companyId, { establishmentId: req.query?.establishmentId || undefined }),
      service.counts(req.companyId),
    ]);
    return ok(res, "Additional fields loaded", { fields, counts }, false);
  }),

  create: handle(async (req, res) => {
    const value = parsed(req, res);
    if (!value) return undefined;
    const field = await service.create(req.companyId, value, req.actorName);
    return ok(res, "Field added", { field });
  }),

  update: handle(async (req, res) => {
    const value = parsed(req, res);
    if (!value) return undefined;
    const field = await service.update(req.params.id, req.companyId, value);
    return ok(res, "Field updated", { field });
  }),

  setStatus: handle(async (req, res) => {
    const field = await service.setStatus(req.params.id, req.companyId, req.body?.status);
    return ok(res, `Field ${field.status === "Active" ? "activated" : "deactivated"}`, { field });
  }),

  remove: handle(async (req, res) => {
    await service.remove(req.params.id, req.companyId);
    return ok(res, "Field deleted", {});
  }),

  responses: handle(async (req, res) => {
    const data = await service.responses(req.params.id, req.companyId);
    return ok(res, "Responses loaded", data, false);
  }),

  /* Employee Master */
  forEstablishment: handle(async (req, res) => {
    const fields = await service.forEstablishment(req.companyId, req.params.establishmentId);
    return ok(res, "Additional fields loaded", { fields }, false);
  }),

  forEmployee: handle(async (req, res) => {
    const fields = await service.forEmployee(req.companyId, req.params.employeeId);
    return ok(res, "Additional fields loaded", { fields }, false);
  }),

  saveForEmployee: handle(async (req, res) => {
    const fields = await service.saveForEmployee(req.companyId, req.params.employeeId, req.body?.answers);
    return ok(res, "Additional details saved", { fields }, false);
  }),

  /* Employee self-service */
  myFields: handle(async (req, res) => {
    if (!isEmployeeUser(req)) return ok(res, "No additional fields", { fields: [] }, false);
    const fields = await service.myFields(req.companyId, req.employeeId, req.establishmentId);
    return ok(res, "Additional fields loaded", { fields }, false);
  }),

  saveMyAnswers: handle(async (req, res) => {
    if (!isEmployeeUser(req)) {
      return fail(res, { status: 403, message: "Only employees can answer these questions", code: "FORBIDDEN" });
    }
    const fields = await service.saveMyAnswers(req.companyId, req.employeeId, req.establishmentId, req.body?.answers);
    return ok(res, "Additional details saved", { fields });
  }),
};
