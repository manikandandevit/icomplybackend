/** Additional Field master: question types an admin can create. */
export const FIELD_TYPES = ["text", "textarea", "number", "date", "yes_no", "checkbox", "single_choice", "multi_choice"];

/** Types that need a list of options. Checkbox works with options (tick many) or without (single tick). */
export const OPTION_TYPES = new Set(["single_choice", "multi_choice"]);

export const MAX_LABEL = 300;
export const MAX_HELP = 500;
export const MAX_OPTIONS = 50;
export const MAX_TEXT_ANSWER = 2000;

export const mapField = (row) => ({
  id: String(row.id),
  companyId: String(row.company_id),
  establishmentId: row.establishment_id != null ? String(row.establishment_id) : null,
  label: row.label,
  helpText: row.help_text || "",
  fieldType: row.field_type,
  options: Array.isArray(row.options) ? row.options : [],
  isRequired: Boolean(row.is_required),
  sortOrder: Number(row.sort_order) || 0,
  status: row.status === "Inactive" ? "Inactive" : "Active",
  answerCount: row.answer_count != null ? Number(row.answer_count) : undefined,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});
