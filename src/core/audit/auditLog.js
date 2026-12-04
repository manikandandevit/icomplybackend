import jwt from "jsonwebtoken";
import { config } from "../../config/index.js";
import { db } from "../db/pool.js";
import { buildAuditDetails, buildRichDescription, snapshotBeforeMutation } from "./auditDetails.js";

/**
 * Audit Log: who did what, from which device / IP / place.
 * Written to public.ca_audit_logs after the response is sent, so it never slows down or breaks a request.
 */

/** API prefix → module name shown in the Audit Log. */
const MODULES = {
  "ca-employees": "Employee",
  "ca-leave-requests": "Leave",
  "ca-leave-revokes": "Leave Revoke",
  "ca-holidays": "Holiday",
  "ca-permissions": "Permission",
  "ca-attendance": "Attendance",
  "ca-ot-requests": "Overtime",
  "ca-payroll-master": "Payroll Master",
  "ca-payroll-runs": "Payroll",
  "ca-statutory-configs": "Statutory",
  "ca-job-requisitions": "Job Requisition",
  "ca-candidates": "Candidate",
  "ca-interviews": "Interview",
  "ca-offers": "Offer",
  "ca-filing-documents": "Filing Document",
  "ca-additional-fields": "Additional Field",
  "ca-onboarding": "Onboarding",
  "ca-offboarding": "Offboarding",
  "ca-separation": "Separation",
  "ca-establishments": "Establishment",
  "ca-users": "User",
  "ca-hr-master": "HR Master",
  "ca-companies": "Company",
  "ca-ecr-slabs": "ECR Slab",
  "company-agents": "AI Agent",
  "payroll-autopilot": "Payroll Autopilot",
  "hirepilot": "HirePilot",
  "login": "Account Security",
};

/** Not worth logging (sign-in itself is logged separately; chat / webhooks / read marks are noise). */
const SKIP = [
  /^\/api\/login\/?$/,
  /^\/api\/login\/(2fa\/verify|2fa\/setup|forgot|reset|request-password)/,
  /^\/api\/signout/,
  /^\/api\/whatsapp/,
  /^\/api\/ai-chat/,
  /^\/api\/ca-notifications/,
  /^\/api\/ca-audit-logs/,
  /^\/api\/ca-offers\/(candidate|public)-/,
];

const VERBS = [
  [/approve/i, "approve", "Approved"],
  [/reject/i, "reject", "Rejected"],
  [/revoke/i, "revoke", "Revoked"],
  [/cancel/i, "cancel", "Cancelled"],
  [/extend/i, "update", "Extended"],
  [/status/i, "status", "Changed status of"],
  [/(import|bulk)/i, "import", "Imported"],
  [/photo/i, "update", "Updated photo of"],
  [/(upload|document)/i, "upload", "Uploaded"],
  [/(send|resend|mail|notify)/i, "send", "Sent"],
  [/change-password/i, "update", "Changed password in"],
  [/2fa\/enable/i, "update", "Enabled 2FA in"],
  [/2fa\/disable/i, "update", "Disabled 2FA in"],
  [/(check-?in|punch-?in)/i, "create", "Checked in —"],
  [/(check-?out|punch-?out)/i, "create", "Checked out —"],
];

const METHOD_VERBS = { POST: ["create", "Created"], PUT: ["update", "Updated"], PATCH: ["update", "Updated"], DELETE: ["delete", "Deleted"] };

/** Safe, readable "what" from the request body (never passwords / tokens). */
const NAME_KEYS = ["name", "employeeName", "label", "title", "position", "leaveType", "fieldName", "employeeCode", "email"];
const subjectOf = (body) => {
  if (!body || typeof body !== "object" || Array.isArray(body)) return "";
  for (const key of NAME_KEYS) {
    const v = body[key];
    if (typeof v === "string" && v.trim() && v.length <= 120) return v.trim();
  }
  return "";
};

/* ---------- device / IP / location ---------- */

export const clientIp = (req) => {
  const fwd = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim();
  const raw = fwd || req.headers["x-real-ip"] || req.socket?.remoteAddress || req.ip || "";
  return String(raw).replace(/^::ffff:/, "").trim();
};

export const deviceOf = (userAgent = "") => {
  const ua = String(userAgent);
  const device = /ipad|tablet/i.test(ua) ? "Tablet" : /mobi|android|iphone/i.test(ua) ? "Mobile" : ua ? "Desktop" : "";
  const browser = /edg\//i.test(ua)
    ? "Edge"
    : /opr\/|opera/i.test(ua)
      ? "Opera"
      : /chrome|crios/i.test(ua)
        ? "Chrome"
        : /firefox|fxios/i.test(ua)
          ? "Firefox"
          : /safari/i.test(ua)
            ? "Safari"
            : /okhttp|dart|expo|reactnative/i.test(ua)
              ? "Mobile App"
              : ua
                ? "Other"
                : "";
  const os = /windows/i.test(ua)
    ? "Windows"
    : /android/i.test(ua)
      ? "Android"
      : /iphone|ipad|ios/i.test(ua)
        ? "iOS"
        : /mac os/i.test(ua)
          ? "macOS"
          : /linux/i.test(ua)
            ? "Linux"
            : ua
              ? "Other"
              : "";
  return { device, browser, os };
};

const isPrivateIp = (ip) =>
  !ip || /^(10\.|127\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|::1$|fc|fd|fe80)/i.test(ip) || ip === "localhost";

const locationCache = new Map(); // ip → { value, at }
const LOCATION_TTL = 24 * 60 * 60 * 1000;
let lookupsThisMinute = 0;
let minuteStart = Date.now();

/** City, region, country from ip-api.com (free, no key; ~45 lookups/min, so we cache and cap). */
const locationOf = async (ip) => {
  if (isPrivateIp(ip)) return "Local network";
  const hit = locationCache.get(ip);
  if (hit && Date.now() - hit.at < LOCATION_TTL) return hit.value;
  if (Date.now() - minuteStart > 60_000) {
    minuteStart = Date.now();
    lookupsThisMinute = 0;
  }
  if (lookupsThisMinute >= 40) return null;
  lookupsThisMinute += 1;
  try {
    const res = await fetch(`http://ip-api.com/json/${encodeURIComponent(ip)}?fields=status,city,regionName,country`, {
      signal: AbortSignal.timeout(2500),
    });
    const data = await res.json();
    const value = data?.status === "success" ? [data.city, data.regionName, data.country].filter(Boolean).join(", ") || null : null;
    locationCache.set(ip, { value, at: Date.now() });
    if (locationCache.size > 5000) locationCache.delete(locationCache.keys().next().value);
    return value;
  } catch {
    return null;
  }
};

/**
 * Local development: the browser and the API are on the same PC, so every request comes from 127.0.0.1.
 * Outside production we then use this PC's public internet IP (and its city) instead, once per 10 minutes.
 * In production a private IP means nginx is not passing X-Forwarded-For / X-Real-IP — fix nginx, never guess.
 */
let publicSelf = null; // { ip, location, at }
const publicIpOfThisMachine = async () => {
  if (publicSelf && Date.now() - publicSelf.at < 10 * 60 * 1000) return publicSelf;
  try {
    const res = await fetch("http://ip-api.com/json/?fields=status,query,city,regionName,country", { signal: AbortSignal.timeout(2500) });
    const data = await res.json();
    if (data?.status !== "success" || !data.query) return null;
    publicSelf = { ip: data.query, location: [data.city, data.regionName, data.country].filter(Boolean).join(", ") || null, at: Date.now() };
    return publicSelf;
  } catch {
    return null;
  }
};

/** IP + location to store for a request. */
const resolveIpAndLocation = async (ip) => {
  if (isPrivateIp(ip) && config.env !== "production") {
    const self = await publicIpOfThisMachine();
    if (self) return { ip: self.ip, location: self.location };
  }
  return { ip: ip || null, location: await locationOf(ip) };
};

/* ---------- exact location (browser GPS, when the user allowed it) ---------- */

/** Coordinates the web app sends in X-Geo-Lat / X-Geo-Lng / X-Geo-Acc headers. */
export const geoFromRequest = (req) => {
  const lat = Number.parseFloat(String(req.headers["x-geo-lat"] ?? ""));
  const lng = Number.parseFloat(String(req.headers["x-geo-lng"] ?? ""));
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) return null;
  if (lat === 0 && lng === 0) return null;
  const acc = Number.parseFloat(String(req.headers["x-geo-acc"] ?? ""));
  return { lat, lng, accuracy: Number.isFinite(acc) && acc >= 0 ? Math.round(acc) : null };
};

const addressCache = new Map(); // "lat,lng" (≈11 m) → address
let lastGeocodeAt = 0;

/** Street-level address from OpenStreetMap (free; max 1 request / second, so we cache and space calls). */
const addressOf = async ({ lat, lng }) => {
  const key = `${lat.toFixed(4)},${lng.toFixed(4)}`;
  if (addressCache.has(key)) return addressCache.get(key);
  const wait = 1100 - (Date.now() - lastGeocodeAt);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastGeocodeAt = Date.now();
  try {
    const res = await fetch(
      `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${lat}&lon=${lng}&zoom=18&addressdetails=1`,
      { headers: { "User-Agent": "iHRConnectz-AuditLog/1.0", "Accept-Language": "en" }, signal: AbortSignal.timeout(4000) },
    );
    const data = await res.json();
    const a = data?.address || {};
    const parts = [
      a.house_number && a.road ? `${a.house_number}, ${a.road}` : a.road,
      a.neighbourhood || a.suburb || a.quarter,
      a.city || a.town || a.village || a.county,
      a.state,
      a.postcode,
      a.country,
    ].filter(Boolean);
    const value = parts.length ? [...new Set(parts)].join(", ") : data?.display_name || null;
    addressCache.set(key, value);
    if (addressCache.size > 5000) addressCache.delete(addressCache.keys().next().value);
    return value;
  } catch {
    return null;
  }
};

/* ---------- establishment names ---------- */

const estCache = new Map();
const establishmentName = async (id) => {
  if (!id) return null;
  const key = String(id);
  if (estCache.has(key)) return estCache.get(key);
  try {
    const { rows } = await db.query(`SELECT name FROM public.ca_establishments WHERE id = $1 LIMIT 1`, [Number.parseInt(key, 10) || null]);
    const name = rows[0]?.name || null;
    estCache.set(key, name);
    return name;
  } catch {
    return null;
  }
};

/* ---------- table (created on first use, so every database has it) ---------- */

let tableReady = null;
export const ensureAuditTable = () => {
  if (!tableReady) {
    tableReady = db
      .query(`
        CREATE TABLE IF NOT EXISTS public.ca_audit_logs (
          id                 BIGSERIAL PRIMARY KEY,
          company_id         INTEGER NOT NULL,
          establishment_id   INTEGER,
          establishment_name TEXT,
          actor_type         TEXT NOT NULL,
          actor_id           TEXT,
          actor_name         TEXT,
          actor_email        TEXT,
          action             TEXT NOT NULL,
          module             TEXT,
          description        TEXT,
          method             TEXT,
          path               TEXT,
          status_code        INTEGER,
          ip_address         TEXT,
          user_agent         TEXT,
          device             TEXT,
          browser            TEXT,
          os                 TEXT,
          location           TEXT,
          created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_ca_audit_logs_company_time
          ON public.ca_audit_logs (company_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_ca_audit_logs_company_est_time
          ON public.ca_audit_logs (company_id, establishment_id, created_at DESC);
        ALTER TABLE public.ca_audit_logs ADD COLUMN IF NOT EXISTS latitude DOUBLE PRECISION;
        ALTER TABLE public.ca_audit_logs ADD COLUMN IF NOT EXISTS longitude DOUBLE PRECISION;
        ALTER TABLE public.ca_audit_logs ADD COLUMN IF NOT EXISTS location_accuracy INTEGER;
        ALTER TABLE public.ca_audit_logs ADD COLUMN IF NOT EXISTS location_source TEXT;
        ALTER TABLE public.ca_audit_logs ADD COLUMN IF NOT EXISTS details JSONB;
      `)
      .catch((error) => {
        tableReady = null;
        throw error;
      });
  }
  return tableReady;
};

/** Establishment (and name) of an employee, cached briefly. */
const empEstCache = new Map(); // employeeId → { id, name, empName, at }
const establishmentOfEmployee = async (employeeId, companyId) => {
  const id = toInt(employeeId);
  if (!id) return null;
  const hit = empEstCache.get(id);
  if (hit && Date.now() - hit.at < 5 * 60 * 1000) return hit;
  try {
    const { rows } = await db.query(
      `SELECT name AS emp_name, establishment_id, establishment_name FROM public.ca_employees WHERE id = $1 AND created_by_company_id = $2 LIMIT 1`,
      [id, toInt(companyId)],
    );
    const value = rows[0] ? { id: rows[0].establishment_id, name: rows[0].establishment_name, empName: rows[0].emp_name, at: Date.now() } : null;
    if (value) empEstCache.set(id, value);
    return value;
  } catch {
    return null;
  }
};

const caUserNameOf = async (caUserId) => {
  const id = toInt(caUserId);
  if (!id) return null;
  try {
    const { rows } = await db.query(`SELECT name FROM public.ca_users WHERE id = $1 LIMIT 1`, [id]);
    return rows[0]?.name || null;
  } catch {
    return null;
  }
};

/* ---------- write ---------- */

const toInt = (v) => {
  const n = Number.parseInt(String(v ?? ""), 10);
  return Number.isInteger(n) && n > 0 ? n : null;
};

export const writeAuditLog = async (entry) => {
  try {
    const companyId = toInt(entry.companyId);
    if (!companyId) return;
    await ensureAuditTable();
    let establishmentId = toInt(entry.establishmentId);
    let estName = entry.establishmentName || null;
    let actorName = entry.actorName || null;
    const actorType = entry.actorType || "company_admin";
    const actorId = entry.actorId ? String(entry.actorId) : null;
    const targetEmpId = entry.targetEmployeeId || (actorType === "employee" ? actorId : null);
    if ((!establishmentId || (actorType === "employee" && (!actorName || actorName === entry.actorEmail))) && targetEmpId) {
      const target = await establishmentOfEmployee(targetEmpId, companyId);
      if (target) {
        if (!establishmentId && target.id) {
          establishmentId = toInt(target.id);
          estName = target.name || null;
        }
        if (actorType === "employee" && (!actorName || actorName === entry.actorEmail) && target.empName) {
          actorName = target.empName;
        }
      }
    }
    if (actorType === "ca_user" && (!actorName || actorName === entry.actorEmail) && actorId) {
      actorName = (await caUserNameOf(actorId)) || actorName;
    }
    if (!estName && establishmentId) estName = await establishmentName(establishmentId);
    const { device, browser, os } = deviceOf(entry.userAgent);
    const { ip, location: ipLocation } = await resolveIpAndLocation(entry.ip);
    const geo = entry.geo || null;
    const gpsAddress = geo ? await addressOf(geo) : null;
    const location = geo ? gpsAddress || `${geo.lat.toFixed(5)}, ${geo.lng.toFixed(5)}` : ipLocation;
    await db.query(
      `INSERT INTO public.ca_audit_logs
         (company_id, establishment_id, establishment_name, actor_type, actor_id, actor_name, actor_email,
          action, module, description, method, path, status_code, ip_address, user_agent, device, browser, os, location,
          latitude, longitude, location_accuracy, location_source, details)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24::jsonb)`,
      [
        companyId,
        establishmentId,
        estName,
        actorType,
        actorId,
        actorName,
        entry.actorEmail || null,
        entry.action,
        entry.module || null,
        entry.description || null,
        entry.method || null,
        entry.path ? String(entry.path).slice(0, 300) : null,
        entry.statusCode ?? null,
        ip,
        entry.userAgent ? String(entry.userAgent).slice(0, 500) : null,
        device || null,
        browser || null,
        os || null,
        location,
        geo ? geo.lat : null,
        geo ? geo.lng : null,
        geo ? geo.accuracy : null,
        geo ? "gps" : location ? "ip" : null,
        entry.details ? JSON.stringify(entry.details) : null,
      ],
    );
  } catch (error) {
    console.warn("[audit] not saved:", error?.message || error);
  }
};

/* ---------- who is acting ---------- */

const COMPANY_ACTOR_TYPES = new Set(["company", "ca_user", "employee"]);

const companyIdFromRequest = (req) => {
  if (req.companyId) return req.companyId;
  if (COMPANY_ACTOR_TYPES.has(req.user?.type) && req.user?.companyId) return req.user.companyId;
  return null;
};

const actorFromRequest = (req) => {
  const userType = req.user?.type;
  const sub = String(req.user?.sub || "");
  const employeeId = req.employeeId || (userType === "employee" ? req.user?.employeeId || sub.replace(/^employee:/, "") : null);
  const caUserId = req.caUserId || (userType === "ca_user" ? req.user?.caUserId || sub.replace(/^causer:/, "") : null);
  const isEmployee = Boolean(employeeId) && !caUserId;
  const actorType = isEmployee ? "employee" : caUserId ? "ca_user" : "company_admin";
  const actorName =
    actorType === "company_admin"
      ? req.user?.name || req.user?.companyName || req.user?.email || "Company Admin"
      : req.actorName || req.user?.name || req.user?.email || "";
  return {
    actorType,
    actorId: employeeId || caUserId || req.companyId || req.user?.companyId || null,
    actorName,
    actorEmail: req.user?.email || null,
  };
};

const companyIdFromToken = (req) => {
  try {
    const header = req.headers.authorization || "";
    const [scheme, headerToken] = header.split(" ");
    const token = scheme === "Bearer" && headerToken ? headerToken : req.query?.token;
    if (!token) return null;
    const decoded = jwt.verify(token, config.jwt.secret);
    return COMPANY_ACTOR_TYPES.has(decoded?.type) && decoded?.companyId ? decoded.companyId : null;
  } catch {
    return null;
  }
};

/** Express middleware (mount once, before the API routes): logs successful create / update / delete calls. */
export const auditTrail = async (req, res, next) => {
  const method = req.method.toUpperCase();
  if (!METHOD_VERBS[method]) return next();
  const path = String(req.originalUrl || "").split("?")[0];
  if (!path.startsWith("/api/") || SKIP.some((re) => re.test(path))) return next();

  const segment = path.split("/")[2] || "";
  const rest = path.split("/").slice(3).join("/");
  const recordId = (rest.match(/(?:^|\/)(\d+)(?:\/|$)/) || [])[1] || null;

  // Capture existing record before DELETE or JSON PUT/PATCH so the log knows what was removed/changed.
  let before = null;
  const shouldSnapshot = recordId && (method === "DELETE" || ((method === "PUT" || method === "PATCH") && !req.is("multipart/form-data")));
  if (shouldSnapshot) {
    const earlyCid = companyIdFromRequest(req) || companyIdFromToken(req);
    if (earlyCid) before = await snapshotBeforeMutation(segment, rest, recordId, earlyCid);
  }

  // Capture controller JSON response (`message`, `data`) to record saved times, leave dates, etc.
  const origJson = res.json.bind(res);
  res.json = (body) => {
    res.locals.__auditResBody = body;
    return origJson(body);
  };

  res.on("finish", () => {
    const companyId = companyIdFromRequest(req);
    if (res.statusCode >= 400 || !companyId) return;
    const module = MODULES[segment] || segment.replace(/^ca-/, "").replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
    const special = VERBS.find(([re]) => re.test(rest));
    const [action, verb] = special ? [special[1], special[2]] : METHOD_VERBS[method];
    const subject = subjectOf(req.body);
    const fallbackDescription = [verb, module, subject ? `“${subject}”` : recordId ? `#${recordId}` : ""].filter(Boolean).join(" ");
    const resBody = res.locals.__auditResBody || null;
    const description = buildRichDescription({ fallbackDescription, segment, action, verb, module, reqBody: req.body, resBody, before });
    const details = buildAuditDetails({ method, reqBody: req.body, resBody, before, targetId: recordId, summary: description });

    // Admin working on an employee: use that employee's establishment.
    const targetEmployeeId =
      req.body?.employeeId || req.body?.employee_id || (segment === "ca-employees" && recordId ? recordId : null) || before?.employee_id || null;

    void writeAuditLog({
      targetEmployeeId,
      companyId,
      establishmentId: req.establishmentId || req.body?.establishmentId || req.body?.details?.establishmentId || before?.establishment_id || null,
      establishmentName: req.establishmentName || before?.establishment_name || null,
      ...actorFromRequest(req),
      action,
      module,
      description,
      details,
      method,
      path,
      statusCode: res.statusCode,
      ip: clientIp(req),
      userAgent: req.headers["user-agent"],
      geo: geoFromRequest(req),
    });
  });
  return next();
};

/** Sign-in / sign-out events, from the user's token. Super Admin (no company) is not logged. */
export const auditAuthEvent = async (req, token, action, nameHint = "") => {
  try {
    const user = typeof token === "string" ? jwt.verify(token, config.jwt.secret) : token;
    const companyId = user?.companyId;
    if (!companyId || !["company", "ca_user", "employee"].includes(user?.type)) return;

    let establishmentId = null;
    let establishmentName = null;
    let actorName = nameHint || user?.name || user?.email || "";
    const actorType = user.type === "company" ? "company_admin" : user.type;
    const actorId = user.employeeId || user.caUserId || (user.type === "company" ? companyId : null) || String(user.sub || "").split(":").pop();

    if (user.type === "employee" && actorId) {
      const { rows } = await db.query(
        `SELECT name, establishment_id, establishment_name FROM public.ca_employees WHERE id = $1 LIMIT 1`,
        [toInt(actorId)],
      );
      if (rows[0]) {
        actorName = rows[0].name || actorName;
        establishmentId = rows[0].establishment_id;
        establishmentName = rows[0].establishment_name;
      }
    }

    await writeAuditLog({
      companyId,
      establishmentId,
      establishmentName,
      actorType,
      actorId,
      actorName: actorName || (actorType === "company_admin" ? "Company Admin" : ""),
      actorEmail: user?.email || null,
      action,
      module: "Account",
      description: action === "login" ? "Signed in" : "Signed out",
      method: req.method,
      path: String(req.originalUrl || "").split("?")[0],
      statusCode: 200,
      ip: clientIp(req),
      userAgent: req.headers["user-agent"],
      geo: geoFromRequest(req),
    });
  } catch (error) {
    console.warn("[audit] auth event not saved:", error?.message || error);
  }
};
