import { Router } from "express";
import rateLimit from "express-rate-limit";
import multer from "multer";
import { authenticateToken, validateLoginRequest } from "./login.middleware.js";
import { loginController } from "./login.controller.js";
import { SUPER_ADMIN_LOGO_MAX_BYTES, SUPER_ADMIN_LOGO_MIME_TYPES } from "./login.storage.js";

const logoUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: SUPER_ADMIN_LOGO_MAX_BYTES },
  fileFilter: (_req, file, callback) => {
    callback(null, SUPER_ADMIN_LOGO_MIME_TYPES.includes(file.mimetype));
  },
});

const tooMany = (message) => ({ success: false, message, code: "RATE_LIMITED" });
const emailOf = (req) => String(req.body?.email || "").trim().toLowerCase();

/**
 * Sign-in: 10 wrong attempts per IP + email in 15 minutes. Successful sign-ins don't count,
 * and one user's mistakes never block anyone else.
 */
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => `${req.ip}|${emailOf(req)}`,
  standardHeaders: true,
  legacyHeaders: false,
  message: tooMany("Too many wrong sign-in attempts. Try again in 15 minutes."),
});

/** 2FA codes: 10 wrong codes per IP in 15 minutes. */
const twoFactorLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  skipSuccessfulRequests: true,
  standardHeaders: true,
  legacyHeaders: false,
  message: tooMany("Too many wrong codes. Try again in 15 minutes."),
});

/** Forgot / reset password: 5 requests per IP + email in 15 minutes. */
const passwordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  keyGenerator: (req) => `${req.ip}|${emailOf(req)}`,
  standardHeaders: true,
  legacyHeaders: false,
  message: tooMany("Too many password reset requests. Try again in 15 minutes."),
});

/** Change password (signed in): 10 wrong tries per account in 15 minutes. */
const changePasswordLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  skipSuccessfulRequests: true,
  keyGenerator: (req) => String(req.user?.sub || req.ip),
  standardHeaders: true,
  legacyHeaders: false,
  message: tooMany("Too many attempts. Try again in 15 minutes."),
});

export const loginRouter = Router();

loginRouter.post("/", loginLimiter, validateLoginRequest, loginController.login);
loginRouter.get("/profile", authenticateToken, loginController.profile);
loginRouter.get("/super-admin/:id/logo", loginController.superAdminLogo);
loginRouter.post("/profile/logo", authenticateToken, logoUpload.single("logo"), loginController.uploadSuperAdminLogo);
loginRouter.post("/reset-password", authenticateToken, loginController.resetPassword);
loginRouter.post("/change-password", authenticateToken, changePasswordLimiter, loginController.changePassword);
// Two-Factor Authentication
loginRouter.post("/2fa/verify", twoFactorLimiter, loginController.verifyTwoFactorLogin);
loginRouter.get("/2fa/status", authenticateToken, loginController.twoFactorStatus);
loginRouter.post("/2fa/setup", authenticateToken, loginController.twoFactorSetup);
loginRouter.post("/2fa/enable", authenticateToken, twoFactorLimiter, loginController.twoFactorEnable);
loginRouter.post("/2fa/disable", authenticateToken, twoFactorLimiter, loginController.twoFactorDisable);
loginRouter.post("/forgot-password", passwordLimiter, loginController.forgotPassword);
loginRouter.post("/reset-password-with-token", passwordLimiter, loginController.resetPasswordWithToken);
