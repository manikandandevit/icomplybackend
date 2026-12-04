import { asyncHandler } from "../../core/middleware/asyncHandler.js";
import { success } from "../../core/utils/response.js";
import { caAuditLogsRepository } from "./caAuditLogs.repository.js";

const PAGE_SIZES = [8, 10, 25, 50, 100];

export const caAuditLogsController = {
  /** GET /api/ca-audit-logs?page&pageSize&establishmentId&actorType&module&action&from&to&search */
  list: asyncHandler(async (req, res) => {
    const q = req.query || {};
    const page = Math.max(1, Number.parseInt(String(q.page || "1"), 10) || 1);
    const sizeAsked = Number.parseInt(String(q.pageSize || "8"), 10);
    const pageSize = PAGE_SIZES.includes(sizeAsked) ? sizeAsked : 8;
    const filters = {
      establishmentId: q.establishmentId,
      actorType: q.actorType,
      designationId: q.designationId,
      module: q.module,
      action: q.action,
      from: q.from,
      to: q.to,
      search: q.search,
    };
    const [{ items, total }, options] = await Promise.all([
      caAuditLogsRepository.list(req.companyId, filters, { page, pageSize }),
      caAuditLogsRepository.options(req.companyId),
    ]);
    return success(res, {
      message: "Audit log loaded",
      data: { items, total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)), options },
    });
  }),
};
