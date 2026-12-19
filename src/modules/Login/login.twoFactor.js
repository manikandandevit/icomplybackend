import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import { config } from "../../config/index.js";
import { AppError } from "../../core/errors/AppError.js";
import { loginRepository } from "./login.repository.js";
import { qrSvgDataUrl } from "./login.qr.js";

/**
 * Two-Factor Authentication (TOTP, RFC 6238 — Google Authenticator / Microsoft Authenticator).
 * .env: TOTP_ISSUER (name shown in the app), TOTP_ENCRYPTION_KEY (secrets are AES-256-GCM encrypted in the DB).
 * TOTP is computed with node:crypto and the QR image is drawn by login.qr.js, so no extra npm package is needed.
 */

const STEP_SECONDS = 30;
const DIGITS = 6;
/** Accept the previous / next 30-second code too (phone clock drift). */
const DRIFT_STEPS = 1;
const CHALLENGE_TTL = "5m";
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

const issuer = () => String(process.env.TOTP_ISSUER || "").trim() || "iHRConnectz";
const rawKey = () => String(process.env.TOTP_ENCRYPTION_KEY || "").trim();
export const isTwoFactorConfigured = () => Boolean(rawKey());

const encryptionKey = () => {
  const key = rawKey();
  if (!key) {
    throw new AppError("Two-factor authentication is not configured on the server", 503, "TWO_FACTOR_NOT_CONFIGURED");
  }
  // Any length / format of key in .env → a fixed 32-byte AES key.
  return crypto.createHash("sha256").update(key).digest();
};

const encrypt = (plain) => {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey(), iv);
  const data = Buffer.concat([cipher.update(String(plain), "utf8"), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map((b) => b.toString("base64url")).join(".");
};

const decrypt = (packed) => {
  const [iv, tag, data] = String(packed || "").split(".").map((p) => Buffer.from(p, "base64url"));
  if (!iv?.length || !tag?.length || !data) {
    throw new AppError("Two-factor data is invalid. Disable and set it up again.", 500, "TWO_FACTOR_INVALID");
  }
  const decipher = crypto.createDecipheriv("aes-256-gcm", encryptionKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString("utf8");
};

const base32Encode = (buf) => {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
};

const base32Decode = (text) => {
  const clean = String(text || "").toUpperCase().replace(/[^A-Z2-7]/g, "");
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    value = (value << 5) | BASE32.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
};

const codeAt = (secretBuf, counter) => {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const hmac = crypto.createHmac("sha1", secretBuf).update(msg).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const bin = (hmac.readUInt32BE(offset) & 0x7fffffff) % 10 ** DIGITS;
  return String(bin).padStart(DIGITS, "0");
};

const verifyCode = (secretBase32, code) => {
  const given = String(code || "").replace(/\s+/g, "");
  if (!new RegExp(`^\\d{${DIGITS}}$`).test(given)) return false;
  const secret = base32Decode(secretBase32);
  const counter = Math.floor(Date.now() / 1000 / STEP_SECONDS);
  for (let d = -DRIFT_STEPS; d <= DRIFT_STEPS; d += 1) {
    const expected = codeAt(secret, counter + d);
    if (crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(given))) return true;
  }
  return false;
};

/** Which account a login token belongs to: super admin, company admin, CA user or employee. */
export const accountFromToken = (userPayload) => {
  const sub = String(userPayload?.sub ?? "");
  const type = String(userPayload?.type ?? "");
  if (type === "employee" || sub.startsWith("employee:")) {
    return { kind: "employee", id: String(userPayload?.employeeId || sub.replace(/^employee:/, "")) };
  }
  if (type === "ca_user" || sub.startsWith("causer:") || sub.startsWith("ca_user:")) {
    return { kind: "ca_user", id: String(userPayload?.caUserId || sub.replace(/^(causer:|ca_user:)/, "")) };
  }
  if (type === "company" || sub.startsWith("company:")) {
    return { kind: "company", id: String(userPayload?.companyId || sub.replace(/^company:/, "")) };
  }
  if (!type && sub) return { kind: "superadmin", id: sub };
  return null;
};

const requireAccount = (userPayload) => {
  const account = accountFromToken(userPayload);
  if (!account?.id) throw new AppError("Unable to identify your account", 401, "UNAUTHORIZED");
  return account;
};

const loadState = async ({ kind, id }) => {
  const row = await loginRepository.getTwoFactor(kind, id);
  if (!row) throw new AppError("Account not found", 404, "USER_NOT_FOUND");
  return row;
};

/** QR image for the authenticator app (built in-house, no npm package needed). */
const qrDataUrl = (text) => {
  try {
    return qrSvgDataUrl(text);
  } catch {
    return null; // the page still shows the setup key
  }
};

const invalidCode = () => new AppError("Invalid or expired code. Check your authenticator app and try again.", 422, "INVALID_2FA_CODE");

export const twoFactorService = {
  async status(userPayload) {
    const state = await loadState(requireAccount(userPayload));
    return { enabled: Boolean(state.enabled), configured: isTwoFactorConfigured() };
  },

  /** New secret (saved encrypted, not active yet) + QR for the authenticator app. */
  async setup(userPayload) {
    const account = requireAccount(userPayload);
    const state = await loadState(account);
    if (state.enabled) throw new AppError("Two-factor authentication is already enabled", 409, "TWO_FACTOR_ENABLED");

    const secret = base32Encode(crypto.randomBytes(20));
    await loginRepository.saveTwoFactor(account.kind, account.id, { secret: encrypt(secret), enabled: false });

    const label = encodeURIComponent(`${issuer()}:${state.email || account.id}`);
    const otpauthUrl = `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer())}&algorithm=SHA1&digits=${DIGITS}&period=${STEP_SECONDS}`;
    return { secret, otpauthUrl, qrDataUrl: qrDataUrl(otpauthUrl) };
  },

  /** First code from the app turns 2FA on. */
  async enable(userPayload, code) {
    const account = requireAccount(userPayload);
    const state = await loadState(account);
    if (state.enabled) throw new AppError("Two-factor authentication is already enabled", 409, "TWO_FACTOR_ENABLED");
    if (!state.secret) throw new AppError("Start the setup again to get a new QR code", 422, "TWO_FACTOR_NOT_SETUP");
    if (!verifyCode(decrypt(state.secret), code)) throw invalidCode();
    await loginRepository.saveTwoFactor(account.kind, account.id, { secret: state.secret, enabled: true });
    return { enabled: true };
  },

  /** Turning it off needs a current code too. */
  async disable(userPayload, code) {
    const account = requireAccount(userPayload);
    const state = await loadState(account);
    if (!state.enabled) return { enabled: false };
    if (!verifyCode(decrypt(state.secret), code)) throw invalidCode();
    await loginRepository.saveTwoFactor(account.kind, account.id, { secret: null, enabled: false });
    return { enabled: false };
  },

  /**
   * After the password is correct: users with 2FA on get a short-lived challenge instead of the session.
   * The session is encrypted inside the challenge, so it can't be read without the code step.
   */
  async gateSession(session) {
    let payload;
    try {
      payload = jwt.verify(session?.token, config.jwt.secret);
    } catch {
      return session;
    }
    const account = accountFromToken(payload);
    if (!account) return session;
    const state = await loginRepository.getTwoFactor(account.kind, account.id);
    if (!state?.enabled) return session;

    const challengeToken = jwt.sign(
      { purpose: "2fa_login", k: account.kind, i: account.id, s: encrypt(JSON.stringify(session)) },
      config.jwt.secret,
      { expiresIn: CHALLENGE_TTL },
    );
    return { twoFactorRequired: true, challengeToken };
  },

  /** Login step 2: challenge + authenticator code → the real session. */
  async verifyLogin({ challengeToken, code }) {
    let decoded;
    try {
      decoded = jwt.verify(String(challengeToken || ""), config.jwt.secret);
    } catch {
      throw new AppError("Sign-in session expired. Please sign in again.", 401, "TWO_FACTOR_EXPIRED");
    }
    if (decoded?.purpose !== "2fa_login" || !decoded.k || !decoded.i || !decoded.s) {
      throw new AppError("Invalid sign-in session. Please sign in again.", 401, "TWO_FACTOR_EXPIRED");
    }
    const state = await loginRepository.getTwoFactor(decoded.k, decoded.i);
    if (!state?.enabled || !state.secret) {
      throw new AppError("Invalid sign-in session. Please sign in again.", 401, "TWO_FACTOR_EXPIRED");
    }
    if (!verifyCode(decrypt(state.secret), code)) throw invalidCode();
    return JSON.parse(decrypt(decoded.s));
  },
};
