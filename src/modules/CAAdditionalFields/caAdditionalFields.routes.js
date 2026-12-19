import { Router } from "express";
import { authenticateToken, requireCompanyAdmin } from "../Login/login.middleware.js";
import { requireNavPermission } from "../CAPermissions/caPermissions.middleware.js";
import { caAdditionalFieldsController as c } from "./caAdditionalFields.controller.js";

export const caAdditionalFieldsRouter = Router();

const auth = [authenticateToken, requireCompanyAdmin];
const NAV = "additional-field";

// Employee (My Profile → Additional Details). Declared before "/:id" routes.
caAdditionalFieldsRouter.get("/my", ...auth, c.myFields);
caAdditionalFieldsRouter.put("/my", ...auth, c.saveMyAnswers);

// Employee Master step "Additional Details": the employee themself or a user with Employee Master permission.
const selfOrEmployeeMaster = (req, res, next) => {
  if (req.employeeId && String(req.employeeId) === String(req.params.employeeId)) return next();
  return requireNavPermission("employee-master", { read: true })(req, res, next);
};
caAdditionalFieldsRouter.get("/establishment/:establishmentId", ...auth, requireNavPermission("employee-master", { read: true }), c.forEstablishment);
caAdditionalFieldsRouter.get("/employee/:employeeId", ...auth, selfOrEmployeeMaster, c.forEmployee);
caAdditionalFieldsRouter.put("/employee/:employeeId", ...auth, selfOrEmployeeMaster, c.saveForEmployee);

// Company Admin (HRMS → Master → Additional Field)
caAdditionalFieldsRouter.get("/", ...auth, requireNavPermission(NAV, { read: true }), c.list);
caAdditionalFieldsRouter.post("/", ...auth, requireNavPermission(NAV), c.create);
caAdditionalFieldsRouter.put("/:id", ...auth, requireNavPermission(NAV), c.update);
caAdditionalFieldsRouter.patch("/:id/status", ...auth, requireNavPermission(NAV), c.setStatus);
caAdditionalFieldsRouter.delete("/:id", ...auth, requireNavPermission(NAV), c.remove);
caAdditionalFieldsRouter.get("/:id/responses", ...auth, requireNavPermission(NAV, { read: true }), c.responses);
