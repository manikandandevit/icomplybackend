import { Router } from "express";
import { authenticateToken, requireCompanyAdmin } from "../Login/login.middleware.js";
import { payrollAutopilotController } from "./payrollAutopilot.controller.js";

export const payrollAutopilotRouter = Router();

payrollAutopilotRouter.use(authenticateToken, requireCompanyAdmin);

payrollAutopilotRouter.get("/access", payrollAutopilotController.access);
payrollAutopilotRouter.get("/pending", payrollAutopilotController.pending);
payrollAutopilotRouter.post("/intimate", payrollAutopilotController.intimate);
payrollAutopilotRouter.get("/status", payrollAutopilotController.status);
payrollAutopilotRouter.put("/settings/:establishmentId", payrollAutopilotController.saveSettings);
payrollAutopilotRouter.get("/due", payrollAutopilotController.due);
payrollAutopilotRouter.post("/jobs/:id/claim", payrollAutopilotController.claim);
payrollAutopilotRouter.post("/jobs/:id/retry", payrollAutopilotController.retry);
payrollAutopilotRouter.post("/jobs/:id/finish", payrollAutopilotController.finish);
