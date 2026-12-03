import { AppError } from "../../core/errors/AppError.js";
import { MAX_TEXT_ANSWER } from "./caAdditionalFields.constants.js";
import { caAdditionalFieldsRepository as repo } from "./caAdditionalFields.repository.js";

const notFound = () => new AppError("Field not found", 404, "FIELD_NOT_FOUND");

/** Turns one raw answer into the stored value (null = no answer). Throws on a bad value. */
const normalizeAnswer = (field, raw) => {
  const bad = (msg) => new AppError(`${field.label}: ${msg}`, 422, "VALIDATION_ERROR");
  const isEmpty = raw === undefined || raw === null || raw === "" || (Array.isArray(raw) && raw.length === 0);
  if (isEmpty) return null;

  switch (field.fieldType) {
    case "text":
    case "textarea": {
      const v = String(raw).trim();
      if (v.length > MAX_TEXT_ANSWER) throw bad(`keep it under ${MAX_TEXT_ANSWER} characters`);
      return v || null;
    }
    case "number": {
      const n = Number(raw);
      if (!Number.isFinite(n)) throw bad("enter a valid number");
      return n;
    }
    case "date": {
      const v = String(raw).trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(new Date(v).getTime())) throw bad("enter a valid date");
      return v;
    }
    case "yes_no":
      if (raw === true || raw === "yes" || raw === "true") return true;
      if (raw === false || raw === "no" || raw === "false") return false;
      throw bad("choose Yes or No");
    case "single_choice": {
      const v = String(raw);
      if (!field.options.includes(v)) throw bad("choose one of the options");
      return v;
    }
    case "multi_choice":
    case "checkbox": {
      if (field.fieldType === "checkbox" && field.options.length === 0) {
        // Single tick box ("I agree"): only true is stored.
        return raw === true || raw === "true" ? true : null;
      }
      const list = (Array.isArray(raw) ? raw : [raw]).map(String);
      if (list.some((v) => !field.options.includes(v))) throw bad("choose from the options");
      const picked = field.options.filter((o) => list.includes(o)); // keep admin's order, no duplicates
      return picked.length ? picked : null;
    }
    default:
      throw bad("unsupported field");
  }
};

export const caAdditionalFieldsService = {
  /* ----- Company Admin ----- */
  list: (companyId, filter) => repo.list(companyId, filter),
  counts: (companyId) => repo.countsByEstablishment(companyId),

  create: (companyId, value, actorName) => repo.create(companyId, value, actorName),

  async update(id, companyId, value) {
    const updated = await repo.update(id, companyId, value);
    if (!updated) throw notFound();
    return updated;
  },

  async setStatus(id, companyId, status) {
    const updated = await repo.setStatus(id, companyId, status === "Inactive" ? "Inactive" : "Active");
    if (!updated) throw notFound();
    return updated;
  },

  async remove(id, companyId) {
    if (!(await repo.remove(id, companyId))) throw notFound();
    return true;
  },

  async responses(id, companyId) {
    const field = await repo.findById(id, companyId);
    if (!field) throw notFound();
    return { field, responses: await repo.responses(id, companyId) };
  },

  /* ----- Employee (My Profile) ----- */
  async myFields(companyId, employeeId, establishmentId) {
    const [fields, answers] = await Promise.all([
      repo.listForEmployee(companyId, establishmentId),
      repo.answersForEmployee(employeeId),
    ]);
    return fields.map((f) => ({
      ...f,
      answer: answers[f.id]?.value ?? null,
      answeredAt: answers[f.id]?.updatedAt ?? null,
    }));
  },

  /* ----- Employee Master (admin fills it for an employee) ----- */
  async forEstablishment(companyId, establishmentId) {
    return repo.listForEmployee(companyId, establishmentId);
  },

  async forEmployee(companyId, employeeId) {
    const scope = await repo.employeeScope(employeeId, companyId);
    if (!scope) throw new AppError("Employee not found", 404, "EMPLOYEE_NOT_FOUND");
    return this.myFields(companyId, scope.id, scope.establishmentId);
  },

  /** Admin save: same checks, but required questions can stay empty (the employee may answer later). */
  async saveForEmployee(companyId, employeeId, answers) {
    const scope = await repo.employeeScope(employeeId, companyId);
    if (!scope) throw new AppError("Employee not found", 404, "EMPLOYEE_NOT_FOUND");
    return this.saveMyAnswers(companyId, scope.id, scope.establishmentId, answers, { enforceRequired: false });
  },

  /** answers: [{ fieldId, value }]. Only the employee's own active fields; required ones must be filled. */
  async saveMyAnswers(companyId, employeeId, establishmentId, answers, { enforceRequired = true } = {}) {
    const fields = await repo.listForEmployee(companyId, establishmentId);
    const byId = new Map(fields.map((f) => [f.id, f]));
    const given = new Map((Array.isArray(answers) ? answers : []).map((a) => [String(a?.fieldId ?? ""), a?.value]));

    for (const id of given.keys()) {
      if (!byId.has(id)) throw new AppError("One of the questions is no longer available. Refresh and try again.", 422, "FIELD_NOT_AVAILABLE");
    }

    const rows = [];
    for (const field of fields) {
      if (!given.has(field.id)) continue;
      const value = normalizeAnswer(field, given.get(field.id));
      if (enforceRequired && field.isRequired && value === null) {
        throw new AppError(`${field.label} is required`, 422, "VALIDATION_ERROR");
      }
      rows.push({ fieldId: field.id, value });
    }

    const existing = await repo.answersForEmployee(employeeId);
    const missing = enforceRequired ? fields.filter((f) => f.isRequired && !given.has(f.id) && existing[f.id] == null) : [];
    if (missing.length) throw new AppError(`${missing[0].label} is required`, 422, "VALIDATION_ERROR");

    await repo.saveAnswers(companyId, employeeId, rows);
    return this.myFields(companyId, employeeId, establishmentId);
  },
};
