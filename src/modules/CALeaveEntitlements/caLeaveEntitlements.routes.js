import { Router } from "express";
import { authenticateToken, requireCompanyAdmin } from "../Login/login.middleware.js";
import { requireNavPermission } from "../CAPermissions/caPermissions.middleware.js";
import { caLeaveEntitlementsController as c } from "./caLeaveEntitlements.controller.js";

export const caLeaveEntitlementsRouter = Router();

const auth = [authenticateToken, requireCompanyAdmin];
const read = requireNavPermission("leave-entitlement", { read: true });
const write = requireNavPermission("leave-entitlement");

// Company-wide list for Leave Apply / Leave Balance (any signed-in company user; registered before "/:establishmentId").
caLeaveEntitlementsRouter.get("/index", ...auth, c.index);
// My Profile: the signed-in employee's own establishment (read-only).
caLeaveEntitlementsRouter.get("/mine", ...auth, c.mine);

// Employee Master → Leave Management → Extra Leaves (only for that employee).
const empRead = requireNavPermission("employee-master", { read: true });
const empWrite = requireNavPermission("employee-master");
caLeaveEntitlementsRouter.get("/employees/:employeeId/extra-leaves", ...auth, empRead, c.listExtra);
caLeaveEntitlementsRouter.post("/employees/:employeeId/extra-leaves", ...auth, empWrite, c.addExtra);
caLeaveEntitlementsRouter.delete("/employees/:employeeId/extra-leaves/:leaveTypeId", ...auth, empWrite, c.removeExtra);

// Read-only view for Employee Master → Leave Management (employee-master permission).
caLeaveEntitlementsRouter.get("/:establishmentId/for-employee", ...auth, requireNavPermission("employee-master", { read: true }), c.forEmployee);

caLeaveEntitlementsRouter.get("/:establishmentId", ...auth, read, c.get);
caLeaveEntitlementsRouter.post("/:establishmentId/levels", ...auth, write, c.addLevel);
caLeaveEntitlementsRouter.delete("/:establishmentId/levels/:levelId", ...auth, write, c.removeLevel);
caLeaveEntitlementsRouter.post("/:establishmentId/leaves", ...auth, write, c.addLeave);
caLeaveEntitlementsRouter.delete("/:establishmentId/leaves/:leaveTypeId", ...auth, write, c.removeLeave);
