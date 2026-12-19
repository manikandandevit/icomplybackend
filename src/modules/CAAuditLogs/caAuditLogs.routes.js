import { Router } from "express";
import { authenticateToken, requireCompanyAdmin } from "../Login/login.middleware.js";
import { requireNavPermission } from "../CAPermissions/caPermissions.middleware.js";
import { caAuditLogsController } from "./caAuditLogs.controller.js";

export const caAuditLogsRouter = Router();

caAuditLogsRouter.get("/", authenticateToken, requireCompanyAdmin, requireNavPermission("audit-log", { read: true }), caAuditLogsController.list);
