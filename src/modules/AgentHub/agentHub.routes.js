import { Router } from "express";
import multer from "multer";
import { AppError } from "../../core/errors/AppError.js";
import { fail } from "../../core/utils/response.js";
import { authenticateToken, requireCompanyAdmin } from "../Login/login.middleware.js";
import { loginRepository } from "../Login/login.repository.js";
import { agentHubController } from "./agentHub.controller.js";
import { AGENT_IMAGE_MAX_BYTES, AGENT_IMAGE_MIME_TYPES } from "./agentHub.storage.js";

/** Super admin tokens carry the numeric super_Admin id as `sub` and no `type`. */
const requireSuperAdmin = async (req, _res, next) => {
  try {
    const sub = String(req.user?.sub ?? "");
    const superAdmin = !req.user?.type && /^\d+$/.test(sub) ? await loginRepository.findSuperAdminById(sub) : null;
    if (!superAdmin) return next(new AppError("Super admin access is required", 403, "FORBIDDEN"));
    return next();
  } catch (error) {
    return next(error);
  }
};

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: AGENT_IMAGE_MAX_BYTES, files: 1 },
  fileFilter: (_req, file, callback) => callback(null, AGENT_IMAGE_MIME_TYPES.includes(file.mimetype)),
});

const receiveImage = (req, res, next) => {
  upload.single("image")(req, res, (error) => {
    if (!error) return next();
    const message = error.code === "LIMIT_FILE_SIZE" ? "Image must be 2 MB or smaller" : "Could not read the uploaded image";
    return fail(res, { status: 400, message, code: "UPLOAD_ERROR" });
  });
};

export const agentHubRouter = Router();

agentHubRouter.get("/types", authenticateToken, requireSuperAdmin, agentHubController.types);
agentHubRouter.get("/countries", authenticateToken, requireSuperAdmin, agentHubController.countries);
agentHubRouter.get("/agents", authenticateToken, requireSuperAdmin, agentHubController.list);
agentHubRouter.post("/agents", authenticateToken, requireSuperAdmin, receiveImage, agentHubController.create);
agentHubRouter.put("/agents/:id", authenticateToken, requireSuperAdmin, receiveImage, agentHubController.update);
agentHubRouter.delete("/agents/:id", authenticateToken, requireSuperAdmin, agentHubController.remove);
agentHubRouter.patch("/agents/:id/status", authenticateToken, requireSuperAdmin, agentHubController.setStatus);
agentHubRouter.get("/catalog", authenticateToken, requireCompanyAdmin, agentHubController.catalog);
agentHubRouter.post("/orders", authenticateToken, requireCompanyAdmin, agentHubController.createOrder);
agentHubRouter.post("/payments/verify", authenticateToken, requireCompanyAdmin, agentHubController.verifyPayment);
agentHubRouter.patch("/purchases/:agentId/status", authenticateToken, requireCompanyAdmin, agentHubController.togglePurchaseStatus);
agentHubRouter.get("/agents/:id/image", agentHubController.image);
