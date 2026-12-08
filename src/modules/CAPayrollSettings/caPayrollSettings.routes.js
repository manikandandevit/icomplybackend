import { Router } from "express";
import { authenticateToken, requireCompanyAdmin } from "../Login/login.middleware.js";
import { requireNavPermission } from "../CAPermissions/caPermissions.middleware.js";
import { caPayrollSettingsController as c } from "./caPayrollSettings.controller.js";

export const caPayrollSettingsRouter = Router();

const auth = [authenticateToken, requireCompanyAdmin];
caPayrollSettingsRouter.get("/:establishmentId", ...auth, requireNavPermission("payroll-setting", { read: true }), c.get);
caPayrollSettingsRouter.put("/:establishmentId", ...auth, requireNavPermission("payroll-setting"), c.save);
