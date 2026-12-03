import { config } from "../../config/index.js";

/**
 * Public links used in emails (never "localhost" on a live server).
 *
 *  frontendUrl(): the web app (login, reset password, candidate / task pages) — every SMTP mail link.
 *    .env FRONTEND_URL (then APP_URL / CLIENT_URL) always wins. A localhost value is used only
 *    outside production. Without it: the browser's Origin seen on API calls → the first
 *    non-localhost CLIENT_ORIGIN → https://ihrconnectz.com.
 *
 *  backendUrl(): the API host for public links (offer accept / reject / PDF).
 *    .env BACKEND_URL / API_URL → else FRONTEND_URL (API on the same domain under /api)
 *    → the public host seen on incoming API requests → frontendUrl().
 *    Links add "/api/..." themselves, so BACKEND_URL must NOT end with /api.
 */

const clean = (value) => String(value || "").trim().replace(/\/+$/, "").replace(/\/api$/i, "");
export const isLocalUrl = (value) => /localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]/i.test(String(value || ""));
const LIVE_FRONTEND_DEFAULT = "https://ihrconnectz.com";

let seenOrigin = "";
let seenApiBase = "";

/** Express middleware: remembers the public origin / API host from real (non-local) requests. */
export const rememberPublicUrls = (req, _res, next) => {
  try {
    const origin = clean(req.headers.origin);
    if (origin && !isLocalUrl(origin) && /^https?:\/\//i.test(origin)) seenOrigin = origin;

    const proto = String(req.headers["x-forwarded-proto"] || req.protocol || "http").split(",")[0].trim();
    const host = String(req.headers["x-forwarded-host"] || req.headers.host || "").split(",")[0].trim();
    if (host && !isLocalUrl(host)) seenApiBase = `${proto}://${host}`;
  } catch {
    // never block a request
  }
  next();
};

/** FRONTEND_URL from .env (or APP_URL / CLIENT_URL), or "" when not usable. */
export const envFrontendUrl = () => {
  const fromEnv = clean(process.env.FRONTEND_URL || process.env.APP_URL || process.env.CLIENT_URL);
  if (!fromEnv) return "";
  if (isLocalUrl(fromEnv) && config.env === "production") return ""; // never mail localhost links from the live server
  return fromEnv;
};

export const frontendUrl = () => {
  const fromEnv = envFrontendUrl();
  if (fromEnv) return fromEnv;
  if (seenOrigin) return seenOrigin;
  const origins = (config.clientOrigins || []).map(clean).filter(Boolean);
  return (
    origins.find((o) => !isLocalUrl(o) && !/vercel\.app/i.test(o)) ||
    origins.find((o) => !isLocalUrl(o)) ||
    LIVE_FRONTEND_DEFAULT
  );
};

export const backendUrl = () => {
  const fromEnv = clean(process.env.BACKEND_URL || process.env.API_URL || process.env.PUBLIC_API_URL);
  if (fromEnv && !isLocalUrl(fromEnv)) return fromEnv;
  // No BACKEND_URL: the API is served on the same domain under /api (nginx), so use FRONTEND_URL.
  const front = envFrontendUrl();
  if (front) return front;
  if (seenApiBase) return seenApiBase;
  return frontendUrl();
};
