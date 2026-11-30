import { Router } from "express";
import { authenticateToken, requireCompanyAdmin } from "../Login/login.middleware.js";
import { requireNavPermission } from "../CAPermissions/caPermissions.middleware.js";
import { aiChatController } from "./aiChat.controller.js";

export const aiChatRouter = Router();

aiChatRouter.use(authenticateToken, requireCompanyAdmin);

aiChatRouter.post("/", aiChatController.chat);
aiChatRouter.post("/agent/run-result", aiChatController.runResult);
// Employee master actions from the chat (same permission as the Employee Master page).
aiChatRouter.post("/agent/employee/password", requireNavPermission("employee-master"), aiChatController.employeePassword);
aiChatRouter.post("/agent/employee/result", requireNavPermission("employee-master"), aiChatController.employeeResult);
aiChatRouter.get("/sessions", aiChatController.sessions);
aiChatRouter.get("/sessions/:id", aiChatController.session);
aiChatRouter.delete("/sessions/:id", aiChatController.remove);
