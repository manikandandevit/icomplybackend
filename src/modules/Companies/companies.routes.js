import { Router } from "express";
import multer from "multer";
import { authenticateToken } from "../Login/login.middleware.js";
import { companiesController } from "./companies.controller.js";
import { LOGO_MAX_BYTES, LOGO_MIME_TYPES } from "./companies.storage.js";

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: LOGO_MAX_BYTES },
  fileFilter: (_req, file, callback) => {
    // Some browsers send "image/jpg", "image/pjpeg" or an empty type: go by the extension too.
    const byExt = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", svg: "image/svg+xml" };
    const ext = String(file.originalname || "").split(".").pop().toLowerCase();
    const alias = { "image/jpg": "image/jpeg", "image/pjpeg": "image/jpeg", "image/x-png": "image/png" };
    const type = alias[file.mimetype] || file.mimetype;
    if (LOGO_MIME_TYPES.includes(type)) file.mimetype = type;
    else if (byExt[ext]) file.mimetype = byExt[ext];
    callback(null, LOGO_MIME_TYPES.includes(file.mimetype));
  },
});

export const companiesRouter = Router();

companiesRouter.get("/", authenticateToken, companiesController.list);
const logoUpload = (req, res, next) =>
  upload.single("logo")(req, res, (error) => {
    if (!error) return next();
    const tooBig = error instanceof multer.MulterError && error.code === "LIMIT_FILE_SIZE";
    return res.status(400).json({
      success: false,
      message: tooBig ? "Logo must be 2 MB or less" : "Couldn't read the logo file",
      code: tooBig ? "LOGO_TOO_LARGE" : "INVALID_LOGO",
    });
  });

companiesRouter.post("/logo", authenticateToken, logoUpload, companiesController.uploadLogo);
companiesRouter.get("/:id/logo", companiesController.logo);
companiesRouter.get("/:id", authenticateToken, companiesController.get);
companiesRouter.patch("/:id/status", authenticateToken, companiesController.updateStatus);
companiesRouter.patch("/:id/extend-trial", authenticateToken, companiesController.extendTrial);
companiesRouter.patch("/:id/users", authenticateToken, companiesController.addUsers);
companiesRouter.post("/:id/login-as-company", authenticateToken, companiesController.loginAsCompany);
companiesRouter.put("/:id", authenticateToken, companiesController.update);
companiesRouter.post("/", authenticateToken, companiesController.create);
