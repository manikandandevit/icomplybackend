import { sendMail } from "./mailer.js";
import { frontendUrl } from "../utils/publicUrls.js";
import { companiesRepository } from "../../modules/Companies/companies.repository.js";
import { companiesStorage, LOGO_KEY_PATTERN } from "../../modules/Companies/companies.storage.js";
import { caCompaniesRepository } from "../../modules/CACompanies/caCompanies.repository.js";

/**
 * Welcome mail for a new employee: login link, login email and the first-time password.
 * Sent to the official (login) email and the personal email (if different).
 * The employee must change the password on first login (must_reset_password).
 */

const escapeHtml = (value) =>
  String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const isEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(v || "").trim());

/** Login page on the live web app (see core/utils/publicUrls.js). */
const loginUrl = () => `${frontendUrl()}/login`;

const storageKeyFrom = (stored) => {
  const value = String(stored || "");
  if (LOGO_KEY_PATTERN.test(value)) return value;
  const match = value.match(/(ca-companies|companies)\/[0-9a-f-]{36}\.(png|jpg|jpeg|webp|svg)/i);
  return match ? match[0] : null;
};

const streamToBuffer = async (stream) => {
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
};

const brandOf = async (employee, fallbackCompanyId) => {
  const source = employee?.companySource === "ca" ? "ca" : "parent";
  const companyId = employee?.companyId || fallbackCompanyId;
  const repo = source === "ca" ? caCompaniesRepository : companiesRepository;
  const company = await repo.findById(companyId).catch(() => null);
  const stored = await repo.findLogoKey(companyId).catch(() => null);
  return {
    name: company?.tradeName || company?.name || company?.legalName || employee?.companyName || "Your Company",
    initials: company?.initials || "CO",
    accent: company?.accent || "#0c2340",
    logoKey: storageKeyFrom(stored),
  };
};

const logoAttachment = async (logoKey) => {
  if (!logoKey) return null;
  try {
    const file = await companiesStorage.get(logoKey);
    const ext = String(logoKey).split(".").pop() || "png";
    return { filename: `logo.${ext}`, content: await streamToBuffer(file.body), contentType: file.contentType || "image/png", cid: "company-logo" };
  } catch {
    return null;
  }
};

const row = (label, value) => `
  <tr>
    <td style="padding:10px 0;border-bottom:1px solid #eef2f7;width:38%;font-size:13px;color:#64748b;font-weight:600;">${label}</td>
    <td style="padding:10px 0;border-bottom:1px solid #eef2f7;font-size:13px;color:#0c2340;font-weight:700;">${value}</td>
  </tr>`;

const buildHtml = ({ brand, hasLogo, employee, loginEmail, password, url }) => {
  const accent = brand.accent || "#0c2340";
  const logo = hasLogo
    ? `<img src="cid:company-logo" alt="${escapeHtml(brand.name)}" width="52" height="52" style="display:block;width:52px;height:52px;object-fit:contain;border-radius:8px;background:#ffffff;padding:4px;" />`
    : `<div style="width:52px;height:52px;border-radius:8px;background:#ffffff;color:${accent};font-weight:800;font-size:16px;line-height:52px;text-align:center;">${escapeHtml(brand.initials)}</div>`;
  return `<!DOCTYPE html>
<html>
  <body style="margin:0;padding:0;background:#f1f5f9;font-family:Segoe UI,Roboto,Helvetica,Arial,sans-serif;">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f1f5f9;padding:24px 12px;">
      <tr><td align="center">
        <table role="presentation" width="560" cellspacing="0" cellpadding="0" style="max-width:560px;width:100%;background:#ffffff;border-radius:16px;overflow:hidden;box-shadow:0 8px 30px rgba(12,35,64,0.08);">
          <tr><td style="background:${accent};padding:20px 24px;">
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0"><tr>
              <td width="64" valign="middle">${logo}</td>
              <td valign="middle" style="color:#ffffff;">
                <div style="font-size:17px;font-weight:800;">${escapeHtml(brand.name)}</div>
                <div style="font-size:12px;opacity:0.85;">Employee Self Service</div>
              </td>
            </tr></table>
          </td></tr>
          <tr><td style="padding:28px 24px 8px;">
            <span style="display:inline-block;padding:5px 10px;border-radius:999px;background:#dcfce7;color:#166534;font-size:11px;font-weight:800;letter-spacing:0.4px;text-transform:uppercase;">Welcome</span>
            <h1 style="margin:12px 0 0;font-size:22px;line-height:1.3;color:#0c2340;">Welcome to ${escapeHtml(brand.name)}!</h1>
          </td></tr>
          <tr><td style="padding:8px 24px 0;font-size:14px;line-height:1.6;color:#334155;">
            Dear ${escapeHtml(employee.name || "Team member")},
            <p style="margin:10px 0 0;">Your employee account has been created. Use the details below to log in to the employee portal, where you can view payslips, apply for leave, mark attendance and more.</p>
          </td></tr>
          <tr><td style="padding:20px 24px 8px;">
            <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f8fafc;border:1px solid #e8edf2;border-radius:12px;padding:4px 16px;">
              ${row("Employee", `${escapeHtml(employee.name)}${employee.employeeCode ? ` · ${escapeHtml(employee.employeeCode)}` : ""}`)}
              ${employee.designationName ? row("Designation", escapeHtml(employee.designationName)) : ""}
              ${employee.establishmentName ? row("Establishment", escapeHtml(employee.establishmentName)) : ""}
              ${row("Login email", escapeHtml(loginEmail))}
              ${row("Temporary password", `<span style="font-family:Consolas,Menlo,monospace;background:#fff7ed;color:#c2410c;padding:2px 8px;border-radius:6px;">${escapeHtml(password)}</span>`)}
            </table>
          </td></tr>
          <tr><td align="center" style="padding:18px 24px 4px;">
            <a href="${escapeHtml(url)}" style="display:inline-block;background:${accent};color:#ffffff;text-decoration:none;font-size:14px;font-weight:700;padding:12px 28px;border-radius:10px;">Log in now</a>
            <div style="margin-top:8px;font-size:11.5px;color:#94a3b8;">or open ${escapeHtml(url)}</div>
          </td></tr>
          <tr><td style="padding:16px 24px 28px;font-size:13px;line-height:1.6;color:#64748b;">
            <strong style="color:#b45309;">For your security:</strong> you'll be asked to set a new password the first time you log in. Please don't share your password with anyone.
          </td></tr>
          <tr><td style="background:#f8fafc;padding:16px 24px;border-top:1px solid #e8edf2;font-size:11px;color:#94a3b8;">
            This is an automated message from ${escapeHtml(brand.name)}. Please do not reply to this email.
          </td></tr>
        </table>
      </td></tr>
    </table>
  </body>
</html>`;
};

/** Sends the welcome mail. Never throws: a mail problem must not block creating the employee. */
export const sendEmployeeWelcomeMail = async ({ companyId, employee, password }) => {
  try {
    const loginEmail = String(employee?.email || "").trim();
    const personal = String(employee?.details?.personalEmail || "").trim();
    const official = String(employee?.details?.officialEmail || "").trim();
    const to = [...new Set([loginEmail, official, personal].filter(isEmail).map((e) => e.toLowerCase()))];
    if (!to.length || !loginEmail) {
      console.warn("[welcome mail] no email address for employee", employee?.employeeCode || employee?.id);
      return false;
    }
    const brand = await brandOf(employee, companyId);
    const logo = await logoAttachment(brand.logoKey);
    const url = loginUrl();
    const sent = await sendMail({
      to,
      subject: `Welcome to ${brand.name} · Your login details`,
      html: buildHtml({ brand, hasLogo: Boolean(logo), employee, loginEmail, password, url }),
      text: `Welcome to ${brand.name}!\n\nLogin: ${url}\nEmail: ${loginEmail}\nTemporary password: ${password}\n\nYou'll be asked to set a new password on first login.`,
      attachments: logo ? [logo] : [],
      fromName: brand.name,
    });
    if (sent) console.log(`[welcome mail] sent to ${to.join(", ")}`);
    return sent;
  } catch (error) {
    console.error("[welcome mail] failed:", error?.message || error);
    return false;
  }
};
