import { db } from "../db/pool.js";

/** Table & company ownership column for each API prefix (for before-update/delete snapshots). */
const SNAPSHOT_TABLES = {
  "ca-additional-fields": { table: "ca_additional_fields", companyCol: "company_id" },
  "ca-attendance": { table: "ca_attendance", companyCol: "created_by_company_id" },
  "ca-candidates": { table: "ca_candidates", companyCol: "created_by_company_id" },
  "ca-companies": { table: "ca_companies", companyCol: "created_by_company_id" },
  "ca-ecr-slabs": { table: "ca_ecr_slabs", companyCol: "created_by_company_id" },
  "ca-employees": { table: "ca_employees", companyCol: "created_by_company_id" },
  "ca-establishments": { table: "ca_establishments", companyCol: "created_by_company_id" },
  "ca-filing-documents": { table: "ca_filing_documents", companyCol: "created_by_company_id" },
  "ca-holidays": { table: "ca_holidays", companyCol: "created_by_company_id" },
  "ca-hr-master": { table: "ca_hr_masters", companyCol: "created_by_company_id" },
  "ca-interviews": { table: "ca_interviews", companyCol: "created_by_company_id" },
  "ca-job-requisitions": { table: "ca_job_requisitions", companyCol: "created_by_company_id" },
  "ca-leave-requests": { table: "ca_leave_requests", companyCol: "created_by_company_id" },
  "ca-leave-revokes": { table: "ca_leave_revokes", companyCol: "created_by_company_id" },
  "ca-offboarding": { table: "ca_offboarding_exits", companyCol: "created_by_company_id" },
  "ca-offers": { table: "ca_offers", companyCol: "created_by_company_id" },
  "ca-onboarding": { table: "ca_onboarding", companyCol: "created_by_company_id" },
  "ca-ot-requests": { table: "ca_ot_requests", companyCol: "created_by_company_id" },
  "ca-payroll-master": { table: "ca_payroll_components", companyCol: "created_by_company_id" },
  "ca-payroll-runs": { table: "ca_payroll_runs", companyCol: "created_by_company_id" },
  "ca-separation": { table: "ca_separation_requests", companyCol: "company_id" },
  "ca-statutory-configs": { table: "ca_statutory_configs", companyCol: "created_by_company_id" },
  "ca-users": { table: "ca_users", companyCol: "created_by_company_id" },
  "company-agents": { table: "ca_ai_agents", companyCol: "company_id" },
  "payroll-autopilot": { table: "ca_payroll_autopilot", companyCol: "company_id" },
};

const SENSITIVE_KEY = /(password|secret|token|hash|otp|backup|api_?key|jwt|challenge|signature|photo_?data|buffer)/i;
const SKIP_KEY = new Set([
  "id", "company_id", "companyId", "created_by_company_id", "created_at", "createdAt",
  "updated_at", "updatedAt", "initials", "accent", "must_reset_password", "mustResetPassword",
  "allowed_modules", "allowedModules", "workflow_stages", "workflowStages", "breakdown",
  "documents", "messages", "review_history", "reviewHistory", "feedback_history", "feedbackHistory",
  "two_factor_enabled_at", "twoFactorEnabledAt", "photo_key", "photoKey", "photo_mime",
  "photoMime", "photo_url", "photoUrl", "photo_version", "photoVersion", "attachment_key",
  "attachmentKey", "s3_key", "s3Key", "raw", "sections", "onboarding_data", "onboardingData",
  "candidate_data", "candidateData", "leave_dates", "leaveDates", "sandwich_details", "sandwichDetails",
]);

const LABEL_MAP = {
  employee_name: "Employee", employeeName: "Employee",
  employee_code: "Employee code", employeeCode: "Employee code",
  candidate_name: "Candidate", candidateName: "Candidate",
  legal_name: "Legal name", legalName: "Legal name",
  trade_name: "Trade name", tradeName: "Trade name",
  establishment_name: "Establishment", establishmentName: "Establishment",
  department_name: "Department", departmentName: "Department",
  designation_name: "Designation", designationName: "Designation",
  leave_type_name: "Leave type", leaveTypeName: "Leave type", leaveType: "Leave type",
  holiday_type_name: "Holiday type", holidayTypeName: "Holiday type",
  holiday_date: "Holiday date", holidayDate: "Holiday date",
  start_date: "From date", startDate: "From date", fromDate: "From date",
  end_date: "To date", endDate: "To date", toDate: "To date",
  check_in: "Check-in time", checkIn: "Check-in time", checkInTime: "Check-in time",
  check_out: "Check-out time", checkOut: "Check-out time", checkOutTime: "Check-out time",
  requested_check_in: "Requested check-in", requestedCheckIn: "Requested check-in",
  requested_check_out: "Requested check-out", requestedCheckOut: "Requested check-out",
  total_working_hours: "Working hours", totalWorkingHours: "Working hours",
  ot_hours: "OT hours", otHours: "OT hours",
  run_month: "Payroll month", runMonth: "Payroll month",
  run_year: "Payroll year", runYear: "Payroll year",
  gross_pay: "Gross pay", grossPay: "Gross pay",
  net_pay: "Net pay", netPay: "Net pay",
  joining_date: "Joining date", joiningDate: "Joining date",
  resignation_date: "Resignation date", resignationDate: "Resignation date",
  last_working_day: "Last working day", lastWorkingDay: "Last working day",
  proposed_last_working_day: "Proposed last working day", proposedLastWorkingDay: "Proposed last working day",
  confirmed_last_working_day: "Confirmed last working day", confirmedLastWorkingDay: "Confirmed last working day",
  reject_reason: "Rejection reason", rejectReason: "Rejection reason",
  regularization_reason: "Regularization reason", regularizationReason: "Regularization reason",
  admin_reply: "Admin note", adminReply: "Admin note",
  is_active: "Active", isActive: "Active",
  is_required: "Required", isRequired: "Required",
  field_type: "Field type", fieldType: "Field type",
  compliance_type: "Compliance type", complianceType: "Compliance type",
  filing_month: "Filing month", filingMonth: "Filing month",
  filing_year: "Filing year", filingYear: "Filing year",
  statutory_name: "Statutory", statutoryName: "Statutory",
  master_type: "Master type", masterType: "Master type",
  role_name: "Role", roleName: "Role",
  wage_type: "Wage type", wageType: "Wage type",
  calculation_type: "Calculation type", calculationType: "Calculation type",
  fixed_amount: "Fixed amount", fixedAmount: "Fixed amount",
  fixed_value: "Fixed value", fixedValue: "Fixed value",
};

const toPositiveInt = (v) => {
  const n = Number.parseInt(String(v ?? ""), 10);
  return Number.isInteger(n) && n > 0 ? n : null;
};

const snakeKey = (k) => String(k).replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();

const labelFor = (key) =>
  LABEL_MAP[key] ||
  LABEL_MAP[snakeKey(key)] ||
  String(key)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/_/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());

const isBlank = (v) => v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0);

/** Formats one value safely for storage and UI display (never huge or secret). */
const formatValue = (v) => {
  if (v === null || v === undefined) return null;
  if (Buffer.isBuffer(v)) return null;
  if (typeof v === "boolean") return v ? "Yes" : "No";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : null;
  if (typeof v === "string") {
    const s = v.trim();
    if (!s || /^data:[^;]+;base64,/i.test(s)) return null;
    if (/^\d{4}-\d{2}-\d{2}T00:00:00/.test(s)) return s.slice(0, 10);
    return s.length > 220 ? `${s.slice(0, 217)}...` : s;
  }
  if (Array.isArray(v)) {
    if (v.length === 0) return null;
    const primitives = v.filter((x) => typeof x === "string" || typeof x === "number").map(String);
    if (primitives.length === v.length && v.length <= 6) return primitives.join(", ");
    return `${v.length} items`;
  }
  return null;
};

const resolveSnapshotTarget = (segment, rest, recordId) => {
  if (segment === "hirepilot") {
    if (/^openings\/\d+/.test(rest)) return { table: "hirepilot_openings", companyCol: "created_by_company_id", id: recordId };
    if (/^credentials\/\d+/.test(rest)) return { table: "hirepilot_credentials", companyCol: "created_by_company_id", id: recordId };
    return null;
  }
  const spec = SNAPSHOT_TABLES[segment];
  if (!spec || !recordId) return null;
  return { ...spec, id: recordId };
};

/** Fetch existing record before DELETE / PUT / PATCH so we know what was removed or changed. */
export const snapshotBeforeMutation = async (segment, rest, recordId, companyId) => {
  const id = toPositiveInt(recordId);
  const cid = toPositiveInt(companyId);
  const target = resolveSnapshotTarget(segment, rest, id);
  if (!target || !cid) return null;
  try {
    const { rows } = await db.query(
      `SELECT to_jsonb(t) - 'photo_data' - 'password_hash' - 'two_factor_secret' - 'client_secret'
              - 'documents' - 'messages' - 'breakdown' - 'sections' - 'onboarding_data'
              - 'candidate_data' - 'workflow_stages' - 'review_history' - 'feedback_history' AS row
       FROM public.${target.table} t
       WHERE id = $1 AND ${target.companyCol} = $2
       LIMIT 1`,
      [id, cid],
    );
    return rows[0]?.row || null;
  } catch {
    return null;
  }
};

/** Unwrap the main record object from standard `{ data: { employee } }` or `{ data: ... }` responses. */
const extractResponseEntity = (resBody) => {
  const data = resBody?.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const keys = Object.keys(data);
  if (keys.length === 1 && data[keys[0]] && typeof data[keys[0]] === "object" && !Array.isArray(data[keys[0]])) {
    return data[keys[0]];
  }
  if (data.record && typeof data.record === "object") return data.record;
  if (data.request && typeof data.request === "object") return data.request;
  return data;
};

/** Normalize an object's primitive fields by canonical snake_case key, skipping secrets & noise. */
const extractCleanFields = (obj) => {
  const map = new Map();
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return map;
  for (const [k, raw] of Object.entries(obj)) {
    if (SKIP_KEY.has(k) || SENSITIVE_KEY.test(k)) continue;
    if (/^(.+)_id$/i.test(k) && !/^(employee|req)_id$/i.test(k)) {
      const nameAlias = k.replace(/_id$/i, "_name");
      const camelAlias = nameAlias.replace(/_([a-z])/g, (_, c) => c.toUpperCase());
      if (obj[nameAlias] || obj[camelAlias]) continue;
    }
    if (raw && typeof raw === "object" && !Array.isArray(raw)) continue;
    const val = formatValue(raw);
    if (isBlank(val)) continue;
    const canon = snakeKey(k);
    if (!map.has(canon)) map.set(canon, { label: labelFor(k), value: val });
  }
  return map;
};

const pick = (merged, ...keys) => {
  for (const k of keys) {
    const hit = merged.get(snakeKey(k));
    if (hit?.value) return hit.value;
  }
  return "";
};

/** Build a specific, readable summary for the table description and drawer header. */
export const buildRichDescription = ({ fallbackDescription, segment, action, verb, module, reqBody, resBody, before }) => {
  const resEntity = extractResponseEntity(resBody);
  const resMessage = typeof resBody?.message === "string" ? resBody.message.trim() : "";

  const merged = new Map([
    ...extractCleanFields(before),
    ...extractCleanFields(reqBody),
    ...extractCleanFields(resEntity),
  ]);

  const emp = pick(merged, "employee_name", "candidate_name", "name");
  const code = pick(merged, "employee_code", "code");
  const who = emp ? (code ? `${emp} (${code})` : emp) : "";
  const title = pick(merged, "legal_name", "trade_name", "label", "role_name", "role", "position", "statutory_name", "file_name", "title");

  if (segment === "ca-attendance") {
    const date = pick(merged, "date");
    if (/checked\s*in|check-?in/i.test(verb) || /checked\s*in|check-?in/i.test(fallbackDescription)) {
      const t = pick(merged, "check_in");
      return ["Checked in", who, date ? `on ${date}` : "", t ? `at ${t}` : ""].filter(Boolean).join(" ");
    }
    if (/checked\s*out|check-?out/i.test(verb) || /checked\s*out|check-?out/i.test(fallbackDescription)) {
      const t = pick(merged, "check_out");
      return ["Checked out", who, date ? `on ${date}` : "", t ? `at ${t}` : ""].filter(Boolean).join(" ");
    }
  }

  if (segment === "ca-leave-requests" || segment === "ca-leave-revokes") {
    const leaveType = pick(merged, "leave_type_name", "leave_type");
    const from = pick(merged, "start_date", "from_date");
    const to = pick(merged, "end_date", "to_date");
    const days = pick(merged, "days");
    const range = from && to ? (from === to ? from : `${from} to ${to}`) : from;
    const parts = [verb, leaveType || module, who ? `— ${who}` : "", range ? `(${range}${days ? `, ${days}d` : ""})` : ""].filter(Boolean);
    if (parts.length >= 2) return parts.join(" ");
  }

  if (segment === "ca-ot-requests") {
    const date = pick(merged, "work_date", "date");
    const hrs = pick(merged, "ot_hours", "hours");
    const parts = [verb, module, who ? `— ${who}` : "", date ? `on ${date}` : "", hrs ? `(${hrs}h)` : ""].filter(Boolean);
    if (parts.length >= 2) return parts.join(" ");
  }

  if (segment === "ca-payroll-runs") {
    const month = pick(merged, "run_month", "month");
    const year = pick(merged, "run_year", "year");
    const est = pick(merged, "establishment_name");
    if (month && year) return [verb, module, est ? `— ${est}` : "", `(${month}/${year})`].filter(Boolean).join(" ");
  }

  if (segment === "ca-holidays") {
    const hDate = pick(merged, "holiday_date");
    const hName = pick(merged, "name");
    if (hName) return [verb, module, `“${hName}”`, hDate ? `(${hDate})` : ""].filter(Boolean).join(" ");
  }

  const label = who || title || pick(merged, "email");
  if (label) return [verb, module, `“${label}”`].filter(Boolean).join(" ");
  if (resMessage && resMessage.toLowerCase() !== "success" && !/^(created|updated|deleted)/i.test(resMessage)) {
    return resMessage;
  }
  return fallbackDescription;
};

/** Build structured `details` JSONB saved on ca_audit_logs: `{ summary, targetId, changes, fields }`. */
export const buildAuditDetails = ({ method, reqBody, resBody, before, targetId, summary }) => {
  const resEntity = extractResponseEntity(resBody);
  const beforeFields = extractCleanFields(before);
  const bodyFields = extractCleanFields(reqBody);
  const resFields = extractCleanFields(resEntity);

  // Changes (Before → After) on updates when we have a pre-update DB snapshot.
  const changes = [];
  if ((method === "PUT" || method === "PATCH") && beforeFields.size > 0) {
    const afterMap = resFields.size > 0 ? new Map([...bodyFields, ...resFields]) : bodyFields;
    for (const [canon, nextEntry] of afterMap) {
      const prevEntry = beforeFields.get(canon);
      if (prevEntry && prevEntry.value !== nextEntry.value) {
        changes.push({ label: nextEntry.label, from: prevEntry.value, to: nextEntry.value });
      }
      if (changes.length >= 12) break;
    }
  }

  // Final field snapshot: response truth overrides request body, or pre-delete snapshot for DELETE.
  const combined = method === "DELETE"
    ? beforeFields
    : new Map([...bodyFields, ...resFields]);

  const fields = [];
  for (const [, entry] of combined) {
    fields.push(entry);
    if (fields.length >= 18) break;
  }

  const resolvedId = targetId || (resEntity?.id != null ? String(resEntity.id) : null);
  if (!summary && changes.length === 0 && fields.length === 0 && !resolvedId) return null;

  return {
    summary: summary || null,
    targetId: resolvedId,
    changes,
    fields,
  };
};
