import express from "express";
import cors from "cors";
import helmet from "helmet";
import { config } from "./config/index.js";
import { requestLogger } from "./core/middleware/requestLogger.js";
import { errorHandler, notFoundHandler } from "./core/middleware/errorHandler.js";
import { success } from "./core/utils/response.js";
import { rememberPublicUrls } from "./core/utils/publicUrls.js";


import { loginRouter } from "./modules/Login/index.js";
import { brandingRouter } from "./modules/Branding/index.js";
import { signOutRouter } from "./modules/SignOut/index.js";
import { companiesRouter } from "./modules/Companies/index.js";
import { caCompaniesRouter } from "./modules/CACompanies/index.js";
import { caEstablishmentsRouter } from "./modules/CAEstablishments/index.js";
import { countryRouter } from "./modules/Country/index.js";
import { pricingRouter } from "./modules/Pricing/index.js";
import { onboardRouter } from "./modules/Onboard/index.js";
import { caUsersRouter } from "./modules/CAUsers/index.js";
import { caHrMasterRouter } from "./modules/CAHrMaster/index.js";
import { caEmployeesRouter } from "./modules/CAEmployees/index.js";
import { caLeaveRequestsRouter } from "./modules/CALeaveRequests/index.js";
import { caLeaveRevokesRouter } from "./modules/CALeaveRevokes/index.js";
import { caHolidaysRouter } from "./modules/CAHolidays/index.js";
import { caPermissionsRouter } from "./modules/CAPermissions/index.js";
import { caAttendanceRouter } from "./modules/CAAttendance/index.js";
import { caPayrollMasterRouter } from "./modules/CAPayrollMaster/index.js";
import { caOtRequestsRouter } from "./modules/CAOvertime/index.js";
import { caPayrollRunsRouter } from "./modules/CAPayrollRuns/index.js";
import { caStatutoryConfigRouter } from "./modules/CAStatutoryConfig/index.js";
import { caRecruitmentDashboardRoutes } from "./modules/CARecruitmentDashboard/index.js";
import { caJobRequisitionsRouter } from "./modules/CAJobRequisitions/index.js";
import { caCandidatesRouter } from "./modules/CACandidates/index.js";
import { caInterviewsRouter } from "./modules/CAInterviews/index.js";
import { caOffersRouter } from "./modules/CAOffers/index.js";
import { caEcrSlabsRouter } from "./modules/CAEcrSlabs/index.js";
import { caOnboardingRouter } from "./modules/CAOnboarding/index.js";
import { caOffboardingRouter } from "./modules/CAOffboarding/index.js";
import { caSeparationRouter } from "./modules/CASeparation/index.js";
import { hirePilotRouter } from "./modules/HirePilot/index.js";
import { caNotificationsRouter } from "./modules/CANotifications/index.js";
import { caDashboardRouter } from "./modules/CADashboard/index.js";
import { caFilingDocumentsRouter } from "./modules/CAFilingDocuments/index.js";
import { caAdditionalFieldsRouter } from "./modules/CAAdditionalFields/index.js";
import { caAuditLogsRouter } from "./modules/CAAuditLogs/index.js";
import { auditTrail } from "./core/audit/auditLog.js";
import { whatsappRouter } from "./modules/WhatsApp/index.js";
import { payrollAutopilotRouter } from "./modules/PayrollAutopilot/index.js";
import { aiChatRouter } from "./modules/AiChat/index.js";
import { companyAgentsRouter } from "./modules/CompanyAgents/index.js";

export const createApp = () => {
  const app = express();

  app.disable("x-powered-by");
  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: "cross-origin" },
    })
  );
  app.use(
    cors({
      origin: config.clientOrigins,
      credentials: true,
    })
  );
  app.use(
    express.json({
      limit: "50mb",
      // Keep the raw body so the WhatsApp webhook can verify Meta's signature.
      verify: (req, _res, buf) => {
        if (req.originalUrl?.startsWith("/api/whatsapp")) req.rawBody = buf;
      },
    })
  );
  app.use(express.urlencoded({ limit: "50mb", extended: true }));
  app.use(requestLogger);
  // Public host / web origin for links in emails (offer accept, task links …), never localhost on a live server.
  app.use(rememberPublicUrls);
  // Audit Log: records successful create / update / delete calls of company users (after the response).
  app.use(auditTrail);

  app.get("/api/health", (_req, res) => {
    return success(res, {
      message: "iComply API is healthy",
      data: { service: "icomply-backend", env: config.env },
    });
  });

  app.use("/api/login", loginRouter);
  app.use("/api/signout", signOutRouter);
  app.use("/api/companies", companiesRouter);
  app.use("/api/ca-companies", caCompaniesRouter);
  app.use("/api/ca-establishments", caEstablishmentsRouter);
  app.use("/api/ca-users", caUsersRouter);
  app.use("/api/ca-hr-master", caHrMasterRouter);
  app.use("/api/ca-employees", caEmployeesRouter);
  app.use("/api/ca-leave-requests", caLeaveRequestsRouter);
  app.use("/api/ca-leave-revokes", caLeaveRevokesRouter);
  app.use("/api/ca-holidays", caHolidaysRouter);
  app.use("/api/ca-permissions", caPermissionsRouter);
  app.use("/api/ca-attendance", caAttendanceRouter);
  app.use("/api/ca-ot-requests", caOtRequestsRouter);
  app.use("/api/ca-payroll-master", caPayrollMasterRouter);
  app.use("/api/ca-payroll-runs", caPayrollRunsRouter);
  app.use("/api/ca-statutory-configs", caStatutoryConfigRouter);
  app.use("/api/ca-recruitment-dashboard", caRecruitmentDashboardRoutes);
  app.use("/api/ca-job-requisitions", caJobRequisitionsRouter);
  app.use("/api/ca-candidates", caCandidatesRouter);
  app.use("/api/ca-interviews", caInterviewsRouter);
  app.use("/api/ca-offers", caOffersRouter);
  app.use("/api/ca-notifications", caNotificationsRouter);
  app.use("/api/ca-dashboard", caDashboardRouter);
  app.use("/api/ca-filing-documents", caFilingDocumentsRouter);
  app.use("/api/ca-additional-fields", caAdditionalFieldsRouter);
  app.use("/api/ca-audit-logs", caAuditLogsRouter);
  app.use("/api/whatsapp", whatsappRouter);
  app.use("/api/payroll-autopilot", payrollAutopilotRouter);
  app.use("/api/ai-chat", aiChatRouter);
  app.use("/api/company-agents", companyAgentsRouter);
  app.use("/api/ca-onboarding", caOnboardingRouter);
  app.use("/api/ca-ecr-slabs", caEcrSlabsRouter);
  app.use("/api/ca-offboarding", caOffboardingRouter);
  app.use("/api/ca-separation", caSeparationRouter);
  app.use("/api/hirepilot", hirePilotRouter);
  app.use("/api/countries", countryRouter);
  app.use("/api/pricing", pricingRouter);
  app.use("/api/onboard", onboardRouter);
  app.use("/api/branding", brandingRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
};
