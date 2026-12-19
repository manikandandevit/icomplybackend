import { randomUUID } from "crypto";
import { GetObjectCommand, PutObjectCommand } from "@aws-sdk/client-s3";
import { config } from "../../config/index.js";
import { s3Client } from "../../core/storage/s3.client.js";
import { AppError } from "../../core/errors/AppError.js";

const MIME_TO_EXT = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/svg+xml": "svg",
};

export const AGENT_IMAGE_MIME_TYPES = Object.keys(MIME_TO_EXT);
export const AGENT_IMAGE_MAX_BYTES = 2 * 1024 * 1024;

export const agentHubStorage = {
  async upload(file) {
    if (!config.s3.bucket) {
      throw new AppError("Image storage is not configured", 500, "STORAGE_NOT_CONFIGURED");
    }
    const ext = MIME_TO_EXT[file?.mimetype];
    if (!file?.buffer || !ext) {
      throw new AppError("Use a PNG, JPG, SVG or WebP image", 400, "INVALID_IMAGE_TYPE");
    }
    const key = `agent-hub/${randomUUID()}.${ext}`;
    await s3Client.send(
      new PutObjectCommand({ Bucket: config.s3.bucket, Key: key, Body: file.buffer, ContentType: file.mimetype }),
    );
    return { key, mime: file.mimetype };
  },

  async get(key) {
    const response = await s3Client.send(new GetObjectCommand({ Bucket: config.s3.bucket, Key: key }));
    return { body: response.Body, contentType: response.ContentType || "image/png" };
  },
};
