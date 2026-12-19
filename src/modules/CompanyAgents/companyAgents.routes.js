import { Router } from "express";
import { authenticateToken, requireCompanyAdmin } from "../Login/login.middleware.js";
import { companyAgentsController } from "./companyAgents.controller.js";

export const companyAgentsRouter = Router();

companyAgentsRouter.use(authenticateToken, requireCompanyAdmin);

companyAgentsRouter.get("/", companyAgentsController.list);
companyAgentsRouter.get("/summary", companyAgentsController.summary);
companyAgentsRouter.post("/", companyAgentsController.create);
companyAgentsRouter.put("/:id", companyAgentsController.update);
companyAgentsRouter.patch("/:id/active", companyAgentsController.setActive);
companyAgentsRouter.post("/:id/greet", companyAgentsController.greet);
companyAgentsRouter.post("/:id/chat", companyAgentsController.chat);
companyAgentsRouter.post("/:id/leave-action", companyAgentsController.leaveAction);
companyAgentsRouter.post("/:id/payroll-run", companyAgentsController.payrollRun);
companyAgentsRouter.post("/:id/employee-result", companyAgentsController.employeeResult);
companyAgentsRouter.get("/:id/chats", companyAgentsController.chats);
companyAgentsRouter.put("/:id/chats/:sessionId", companyAgentsController.saveChat);
companyAgentsRouter.delete("/:id/chats/:sessionId", companyAgentsController.deleteChat);
companyAgentsRouter.get("/:id/actions", companyAgentsController.actions);
companyAgentsRouter.delete("/:id", companyAgentsController.remove);
