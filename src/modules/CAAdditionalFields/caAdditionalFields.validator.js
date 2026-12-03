import { FIELD_TYPES, MAX_HELP, MAX_LABEL, MAX_OPTIONS, OPTION_TYPES } from "./caAdditionalFields.constants.js";

/** Admin create / update body. */
export const validateFieldBody = (body = {}) => {
  const errors = {};
  const label = String(body.label ?? "").trim();
  const helpText = String(body.helpText ?? "").trim();
  const fieldType = String(body.fieldType ?? "").trim();
  const establishmentId = body.establishmentId ? String(body.establishmentId).trim() : null;
  const status = body.status === "Inactive" ? "Inactive" : "Active";
  const sortOrder = Number.isFinite(Number(body.sortOrder)) ? Math.trunc(Number(body.sortOrder)) : 0;

  const seen = new Set();
  const options = (Array.isArray(body.options) ? body.options : [])
    .map((o) => String(o ?? "").trim())
    .filter((o) => {
      const key = o.toLowerCase();
      if (!o || seen.has(key)) return false;
      seen.add(key);
      return true;
    });

  if (!label) errors.label = "Question / field name is required";
  else if (label.length > MAX_LABEL) errors.label = `Keep the question under ${MAX_LABEL} characters`;
  if (helpText.length > MAX_HELP) errors.helpText = `Keep the description under ${MAX_HELP} characters`;
  if (!FIELD_TYPES.includes(fieldType)) errors.fieldType = "Choose a field type";
  if (OPTION_TYPES.has(fieldType) && options.length < 2) errors.options = "Add at least 2 options";
  if (options.length > MAX_OPTIONS) errors.options = `Up to ${MAX_OPTIONS} options`;

  const keepsOptions = OPTION_TYPES.has(fieldType) || fieldType === "checkbox";
  return {
    isValid: Object.keys(errors).length === 0,
    errors,
    value: {
      label,
      helpText,
      fieldType,
      establishmentId,
      status,
      sortOrder,
      isRequired: Boolean(body.isRequired),
      options: keepsOptions ? options : [],
    },
  };
};
