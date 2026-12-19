import bcrypt from "bcryptjs";
import nodemailer from "nodemailer";
import { config } from "../../config/index.js";
import { db } from "../../core/db/pool.js";
import { askAi } from "./aiChat.provider.js";
import { caEmployeesRepository } from "../CAEmployees/caEmployees.repository.js";

/**
 * Employee agent (Employee Master from the AI chat).
 *  - Understands: add, edit, deactivate, reactivate, change reporting manager, change password, upload document.
 *  - Finds the employee by code (or name) inside the company and returns an action card.
 *  - The browser card does the change through the normal Employee Master APIs (same validation),
 *    except the password, which has its own endpoint here (never sent to the AI, never saved in chat).
 */

const ACTIONS = ["add", "edit", "deactivate", "reactivate", "change_manager", "change_password", "upload_document", "add_detail"];
const DETAIL_TYPES = ["bank", "education", "family", "referral"];
const DETAIL_NAMES = { bank: "bank account", education: "education", family: "family member", referral: "referral" };

const T = {
  en: {
    whichEmployee: (list) => `Which employee do you mean: ${list}? Please reply with the employee code.`,
    needEmployee: "Which employee? Please give the employee code (e.g. EMP0012).",
    notFound: (q) => `I couldn't find an employee with code or name "${q}".`,
    managerNotFound: (q) => `I couldn't find "${q}" to set as reporting manager. Please pick the manager below.`,
    sameManager: "An employee can't report to themselves.",
    add: "Sure. I've filled in what you gave me; please complete the rest and create the employee.",
    edit: (e) => `Here are the changes for ${e}. Please check and approve.`,
    editNothing: (e) => `What would you like to change for ${e}? Pick the fields below.`,
    editAsk: (e) => `Sure. Enter the new value for ${e} below and approve.`,
    deactivate: (e) => `Deactivate ${e}? They won't be able to log in or be included in payroll.`,
    alreadyInactive: (e) => `${e} is already inactive.`,
    reactivate: (e) => `Reactivate ${e}? This uses one licence seat.`,
    alreadyActive: (e) => `${e} is already active.`,
    manager: (e) => `Change the reporting manager of ${e}.`,
    password: (e) => `Set a new password for ${e}. Type it in the card below (it isn't saved in this chat).`,
    document: (e) => `Upload a document to ${e}'s profile.`,
    detail: (e, k) => `Add ${k} details for ${e}. Check the details and save.`,
  },
  ms: {
    whichEmployee: (list) => `Pekerja yang mana: ${list}? Sila balas dengan kod pekerja.`,
    needEmployee: "Pekerja yang mana? Sila berikan kod pekerja (cth. EMP0012).",
    notFound: (q) => `Pekerja dengan kod atau nama "${q}" tidak dijumpai.`,
    managerNotFound: (q) => `"${q}" tidak dijumpai sebagai pengurus. Sila pilih pengurus di bawah.`,
    sameManager: "Pekerja tidak boleh melapor kepada dirinya sendiri.",
    add: "Baik. Saya telah isi maklumat yang diberi; sila lengkapkan selebihnya dan cipta pekerja.",
    edit: (e) => `Ini perubahan untuk ${e}. Sila semak dan luluskan.`,
    editNothing: (e) => `Apa yang ingin diubah untuk ${e}? Pilih medan di bawah.`,
    editAsk: (e) => `Baik. Masukkan nilai baharu untuk ${e} di bawah dan luluskan.`,
    deactivate: (e) => `Nyahaktifkan ${e}? Mereka tidak boleh log masuk atau dimasukkan dalam gaji.`,
    alreadyInactive: (e) => `${e} sudah tidak aktif.`,
    reactivate: (e) => `Aktifkan semula ${e}? Ini menggunakan satu lesen.`,
    alreadyActive: (e) => `${e} sudah aktif.`,
    manager: (e) => `Tukar pengurus pelaporan untuk ${e}.`,
    password: (e) => `Tetapkan kata laluan baharu untuk ${e}. Taip dalam kad di bawah (ia tidak disimpan dalam sembang ini).`,
    document: (e) => `Muat naik dokumen ke profil ${e}.`,
    detail: (e, k) => `Tambah butiran ${k} untuk ${e}. Semak dan simpan.`,
  },
  zh: {
    whichEmployee: (list) => `您指的是哪位员工：${list}？请回复员工编号。`,
    needEmployee: "哪位员工？请提供员工编号（例如 EMP0012）。",
    notFound: (q) => `找不到编号或姓名为"${q}"的员工。`,
    managerNotFound: (q) => `找不到"${q}"作为汇报经理，请在下方选择。`,
    sameManager: "员工不能向自己汇报。",
    add: "好的，我已填写您提供的信息，请补全其余内容并创建员工。",
    edit: (e) => `以下是 ${e} 的更改，请确认并批准。`,
    editNothing: (e) => `您想为 ${e} 修改什么？请在下方选择字段。`,
    editAsk: (e) => `好的，请在下方输入 ${e} 的新值并批准。`,
    deactivate: (e) => `停用 ${e}？停用后将无法登录，也不会计入薪资。`,
    alreadyInactive: (e) => `${e} 已经是停用状态。`,
    reactivate: (e) => `重新启用 ${e}？这将占用一个许可席位。`,
    alreadyActive: (e) => `${e} 已经是启用状态。`,
    manager: (e) => `更改 ${e} 的汇报经理。`,
    password: (e) => `为 ${e} 设置新密码。请在下方卡片中输入（不会保存在聊天记录中）。`,
    document: (e) => `上传文件到 ${e} 的档案。`,
    detail: (e, k) => `为 ${e} 添加${k}信息。请检查后保存。`,
  },
};

/* ───────────── Helpers ───────────── */

const codeTokens = (text) => String(text || "").match(/[A-Za-z]*[-_]?\d{2,}[A-Za-z0-9-_]*/g) || [];

const employeesOf = (companyId) => caEmployeesRepository.list(companyId).catch(() => []);

/* ───────────── AI reads the request (no data sent, just the words) ───────────── */

const PARSE_PROMPT = (today) =>
  [
    "You read a company admin's message to an HRMS and decide if it asks to CHANGE employee master data. Reply with ONE JSON object only.",
    "The user may write in any language or style (English, Malay, Chinese, Tamil, Tanglish, short commands, casual words, typos). Understand the meaning, not exact words.",
    `Today is ${today}.`,
    'Decide from the LAST message. Earlier messages are context only (e.g. the last message is just an employee code answering "which employee?").',
    'Requests phrased as questions or wishes are still actions: "can I add employee?", "I want to add a new joiner", "how do I change EMP001 mobile?" → the matching action.',
    'Keys: "action": one of "add" (create/add/hire/onboard a new employee), "edit" (change/update fields of an existing employee, incl. promote, transfer department, change shift/mobile/email/DOB/CTC), "deactivate", "reactivate", "change_manager" (change reporting manager / reports to), "change_password" (change/reset/set password), "upload_document" (upload/attach a document/file to an employee), "add_detail" (add a bank account, education / qualification, family member or referral details to an existing employee), or "none" (a question, a list/count request, payroll, or anything else).',
    '"employee": the existing employee\'s code or name being changed, exactly as written; null for "add" or if not given.',
    '"manager": for change_manager, the new manager\'s code or name; else null.',
    '"document_name": for upload_document, the document type/name (e.g. "Passport"); else null.',
    '"fields": only fields the user actually stated (omit others): "name", "email", "mobile", "employee_code" (only for add), "establishment", "department", "designation", "employment_type", "shift", "gender", "marital_status", "payment_method", "date_of_birth" (YYYY-MM-DD), "join_date" (YYYY-MM-DD), "confirmation_date" (YYYY-MM-DD), "yearly_ctc" (number, yearly; if the user gives a monthly salary multiply by 12), "residential_status" ("Citizen"|"PR"|"Foreigner"), "nric_number", "fin_number", "ot_applicable" (true/false — eligible for overtime), "statutory_applicable" (true/false — eligible for statutory deductions such as CPF / EPF / SOCSO), "personal_email", "father_name", "blood_group", "present_address", "emergency_name", "emergency_relationship", "emergency_phone", "week_off_day" (e.g. "Sunday"), "notice_period_days" (number), "passport_number", "ic_number", "epf_number" (EPF / KWSP), "socso_number", "eis_number", "tax_number", "pan_number", "aadhar_number", "uan_number"; for "add" also the first bank account if given: "bank_name", "branch_name", "account_number", "bank_code" (IFSC / SWIFT / bank code).',
    '"change_fields": for "edit": the keys (same names as in "fields") of EVERY field the user wants to change, whether or not they gave the new value (e.g. "change EMP001 official mail" → ["email"]; "update his mobile and designation" → ["mobile", "designation"]; official / work mail = "email", personal mail = "personal_email"). [] when no field is named.',
    '"detail_type": for add_detail: "bank", "education", "family" or "referral"; else null.',
    '"detail": for add_detail, only values the user stated: bank → "bank_name", "branch_name", "account_number", "bank_code" (IFSC / SWIFT / bank code), "account_type"; education → "qualification", "course_name", "institute_name", "university_board", "year_of_passing", "percentage"; family → "name", "relationship", "occupation", "contact_number", "dob" (YYYY-MM-DD); referral → "name", "email", "contact_number", "company_name", "designation".',
    "Never invent values. Never include passwords.",
  ].join("\n");

const parseJson = (text) => {
  const s = String(text || "");
  const a = s.indexOf("{");
  const b = s.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  try {
    return JSON.parse(s.slice(a, b + 1));
  } catch {
    return null;
  }
};

const FIELD_KEYS = [
  "name", "email", "mobile", "employee_code", "establishment", "department", "designation", "employment_type", "shift",
  "gender", "marital_status", "payment_method", "date_of_birth", "join_date", "confirmation_date", "yearly_ctc",
  "residential_status", "nric_number", "fin_number", "ot_applicable", "statutory_applicable",
  "personal_email", "father_name", "blood_group", "present_address", "emergency_name", "emergency_relationship", "emergency_phone",
  "week_off_day", "notice_period_days", "passport_number", "ic_number", "epf_number", "socso_number", "eis_number", "tax_number",
  "pan_number", "aadhar_number", "uan_number", "bank_name", "branch_name", "account_number", "bank_code",
];
const cleanFields = (raw) => {
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  for (const key of FIELD_KEYS) {
    const v = raw[key];
    if (v === null || v === undefined || v === "") continue;
    if (key === "ot_applicable" || key === "statutory_applicable") {
      const t = String(v).trim().toLowerCase();
      if (v === true || ["true", "yes", "y", "1"].includes(t)) out[key] = "yes";
      else if (v === false || ["false", "no", "n", "0"].includes(t)) out[key] = "no";
      continue;
    }
    if (key === "yearly_ctc") {
      const n = Number(String(v).replace(/[^\d.]/g, ""));
      if (Number.isFinite(n) && n >= 0 && String(v).trim() !== "") out[key] = n;
      continue;
    }
    if (/_date$|^date_of_birth$/.test(key)) {
      if (/^\d{4}-\d{2}-\d{2}$/.test(String(v))) out[key] = String(v);
      continue;
    }
    out[key] = String(v).trim().slice(0, 120);
  }
  return out;
};

const DETAIL_KEYS = [
  "bank_name", "branch_name", "account_number", "bank_code", "account_type", "qualification", "course_name", "institute_name",
  "university_board", "year_of_passing", "percentage", "name", "relationship", "occupation", "contact_number", "dob", "email",
  "company_name", "designation",
];
const cleanDetail = (raw) => {
  const out = {};
  if (!raw || typeof raw !== "object") return out;
  for (const key of DETAIL_KEYS) {
    const v = raw[key];
    if (v === null || v === undefined || v === "") continue;
    if (key === "dob" && !/^\d{4}-\d{2}-\d{2}$/.test(String(v))) continue;
    out[key] = String(v).trim().slice(0, 120);
  }
  return out;
};

const parseRequest = async (history) => {
  const today = new Date().toISOString().slice(0, 10);
  const questions = history.filter((m) => m.role === "user").slice(-4);
  const opts = { temperature: 0, maxTokens: 1200, reasoningEffort: "low" };
  let raw = parseJson(await askAi(PARSE_PROMPT(today), questions, opts).catch(() => ""));
  if (!raw) raw = parseJson(await askAi(PARSE_PROMPT(today), questions.slice(-1), opts).catch(() => ""));
  if (!raw || !ACTIONS.includes(raw.action)) return null;
  const str = (v) => (typeof v === "string" && v.trim() ? v.trim().slice(0, 120) : null);
  return {
    action: raw.action,
    employee: str(raw.employee),
    manager: str(raw.manager),
    documentName: str(raw.document_name),
    fields: cleanFields(raw.fields),
    changeFields: (Array.isArray(raw.change_fields) ? raw.change_fields : []).filter((k) => FIELD_KEYS.includes(k)),
    detailType: DETAIL_TYPES.includes(raw.detail_type) ? raw.detail_type : null,
    detail: cleanDetail(raw.detail),
  };
};

/* ───────────── Finding employees ───────────── */

const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9一-鿿]+/g, " ").trim();

/** { match } | { many } | {} for a code or name. */
const findEmployee = (list, query) => {
  if (!query) return {};
  const q = String(query).trim().toLowerCase();
  const byCode = list.filter((e) => String(e.employeeCode).toLowerCase() === q);
  if (byCode.length === 1) return { match: byCode[0] };
  const n = norm(query);
  if (!n) return {};
  const exact = list.filter((e) => norm(e.name) === n);
  if (exact.length === 1) return { match: exact[0] };
  if (exact.length > 1) return { many: exact };
  const partial = list.filter((e) => norm(e.name).includes(n) || n.includes(norm(e.name)));
  if (partial.length === 1) return { match: partial[0] };
  if (partial.length > 1) return { many: partial.slice(0, 6) };
  return {};
};

const label = (e) => `${e.name} (${e.employeeCode})`;
const brief = (e) => ({
  id: e.id,
  code: e.employeeCode,
  name: e.name,
  email: e.email,
  status: e.status,
  establishmentName: e.establishmentName,
  designationName: e.designationName,
  departmentName: e.departmentName,
  reportingToId: e.details?.reportingToId || "",
  reportingToName: e.details?.reportingToName || "",
});

/**
 * Handles employee-master requests in the chat. Returns null when the message isn't one.
 * The reply carries an "action" the browser shows as a card (nothing is changed here).
 */
export const answerEmployeeRequest = async (companyId, history, lang) => {
  const t = T[lang] || T.en;
  const last = [...history].reverse().find((m) => m.role === "user");
  if (!last) return null;
  // The AI decides from the meaning (no keyword list), so any wording works.
  const req = await parseRequest(history);
  if (!req) return null;

  if (req.action === "add") {
    return { reply: t.add, action: { type: "employee_add", prefill: req.fields } };
  }

  const list = await employeesOf(companyId);
  // The employee may be given only as a code token in the message.
  let query = req.employee;
  if (!query) {
    const codes = codeTokens(last.content).map((x) => x.toLowerCase());
    query = list.find((e) => codes.includes(String(e.employeeCode).toLowerCase()))?.employeeCode || null;
  }
  if (!query) return { reply: t.needEmployee };
  const found = findEmployee(list, query);
  if (found.many) return { reply: t.whichEmployee(found.many.map(label).join(", ")) };
  if (!found.match) return { reply: t.notFound(query) };
  const emp = found.match;
  const who = label(emp);
  const employee = brief(emp);

  switch (req.action) {
    case "edit": {
      const { employee_code, establishment, bank_name, branch_name, account_number, bank_code, ...changes } = req.fields;
      const NOT_EDITABLE = ["employee_code", "establishment", "bank_name", "branch_name", "account_number", "bank_code"];
      // Fields the user named without a new value: opened in the card, ready to type.
      const focus = req.changeFields.filter((k) => !NOT_EDITABLE.includes(k) && changes[k] === undefined);
      return {
        reply: Object.keys(changes).length ? t.edit(who) : focus.length ? t.editAsk(who) : t.editNothing(who),
        action: { type: "employee_edit", employee, changes, focus },
      };
    }
    case "deactivate":
      if (emp.status === "Inactive") return { reply: t.alreadyInactive(who) };
      return { reply: t.deactivate(who), action: { type: "employee_status", employee, status: "Inactive" } };
    case "reactivate":
      if (emp.status === "Active") return { reply: t.alreadyActive(who) };
      return { reply: t.reactivate(who), action: { type: "employee_status", employee, status: "Active" } };
    case "change_manager": {
      const mgr = req.manager ? findEmployee(list.filter((e) => e.status === "Active"), req.manager) : {};
      if (mgr.match && mgr.match.id === emp.id) return { reply: t.sameManager };
      return {
        reply: req.manager && !mgr.match ? t.managerNotFound(req.manager) : t.manager(who),
        action: { type: "employee_manager", employee, managerId: mgr.match?.id || "" },
      };
    }
    case "change_password":
      return { reply: t.password(who), action: { type: "employee_password", employee } };
    case "upload_document":
      return { reply: t.document(who), action: { type: "employee_document", employee, documentName: req.documentName || "" } };
    case "add_detail": {
      const kind = req.detailType || "bank";
      return { reply: t.detail(who, DETAIL_NAMES[kind]), action: { type: "employee_detail", employee, kind, values: req.detail || {} } };
    }
    default:
      return null;
  }
};

/* ───────────── Password (own endpoint: never through the AI or the chat history) ───────────── */

export const passwordProblem = (password) => {
  const p = String(password || "");
  if (p.length < 8) return "Password must be at least 8 characters.";
  if (p.length > 64) return "Password must be 64 characters or fewer.";
  if (!/[A-Za-z]/.test(p) || !/\d/.test(p)) return "Password must contain letters and numbers.";
  return null;
};

const sendMail = async (to, subject, html) => {
  if (!config.smtp?.host || !config.smtp?.email || !config.smtp?.password) {
    return { ok: false, message: "Email isn't set up on the server (SMTP settings in .env)" };
  }
  try {
    const transporter = nodemailer.createTransport({
      host: config.smtp.host,
      port: config.smtp.port,
      secure: Number(config.smtp.port) === 465,
      auth: { user: config.smtp.email, pass: config.smtp.password },
    });
    await transporter.sendMail({ from: `"${config.smtp.fromName}" <${config.smtp.email}>`, to, subject, html });
    return { ok: true };
  } catch (error) {
    console.error("[AI agent] email failed", error?.message || error);
    return { ok: false, message: error?.message || "SMTP error" };
  }
};

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/** Sets a new password (bcrypt) and emails the employee that it was changed. */
export const changeEmployeePassword = async (companyId, employee, password) => {
  const hash = await bcrypt.hash(String(password), 10);
  const { rows } = await db.query(
    `UPDATE public.ca_employees SET password_hash = $1, must_reset_password = FALSE
      WHERE id = $2 AND created_by_company_id = $3 RETURNING id`,
    [hash, Number(employee.id), Number(companyId)],
  );
  if (!rows?.length) return { reply: "❌ Employee not found." };
  const to = employee.details?.officialEmail || employee.email;
  const who = label(employee);
  if (!to) return { reply: `✅ Password changed for ${who}. No email address on file, so no email was sent.` };
  const mail = await sendMail(
    to,
    "Your password was changed",
    `<div style="font-family:Arial,Helvetica,sans-serif;color:#0c2340;max-width:520px">
      <p>Hi ${esc(employee.name)},</p>
      <p>Your iHRConnectz login password was changed by your administrator on ${esc(new Date().toLocaleString("en-GB"))}.</p>
      <p>Please contact your administrator for the new password. If you didn't expect this, tell them right away.</p>
      <p style="color:#94a3b8;font-size:12px">Employee code: ${esc(employee.employeeCode)}</p>
    </div>`,
  );
  return {
    reply: mail.ok
      ? `✅ Password changed for ${who}. Email sent to ${to}.`
      : `✅ Password changed for ${who}. ❌ Couldn't send the email: ${mail.message}.`,
  };
};

/* ───────────── Result line after the browser made a change ───────────── */

export const resultReply = (kind, employee, detail) => {
  const who = label(employee);
  const changed = Array.isArray(detail) ? detail.map((d) => String(d).slice(0, 40)).slice(0, 12).join(", ") : "";
  switch (kind) {
    case "created":
      return `✅ ${who} added to ${employee.establishmentName}. A login was created; they'll set their own password at first login.`;
    case "updated":
      return `✅ Updated ${who}${changed ? `: ${changed}` : ""}.`;
    case "deactivated":
      return `✅ ${who} is now inactive.`;
    case "reactivated":
      return `✅ ${who} is active again.`;
    case "manager_changed":
      return `✅ ${who} now reports to ${employee.details?.reportingToName || "the selected manager"}.`;
    case "detail_added":
      return `✅ Added ${changed || "the details"} to ${who}'s profile.`;
    case "document_uploaded":
      return `✅ Uploaded ${changed || "the document"} to ${who}'s profile.`;
    default:
      return null;
  }
};
