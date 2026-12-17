// ============================================================
//  Routes: Image upload (ImgBB)
//  POST /api/upload/image -> [authenticated] file upload, URL return করে
// ============================================================
const express = require("express");
const multer = require("multer");
const { ApiError, asyncHandler } = require("../utils/helpers");

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const ALLOWED_MIME_TYPES = ["image/jpeg", "image/png", "image/webp", "image/gif"];

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_IMAGE_BYTES },
  fileFilter: (req, file, cb) => {
    if (!ALLOWED_MIME_TYPES.includes(file.mimetype)) {
      cb(new ApiError(400, "Invalid file type. Upload a JPG, PNG, WebP or GIF image."));
      return;
    }
    cb(null, true);
  },
});

function createUploadRouter({ verifyToken }) {
  const router = express.Router();

  // POST /api/upload/image - server-side ImgBB upload (key never leaves server)
  router.post(
    "/image",
    verifyToken,
    (req, res, next) => {
      upload.single("image")(req, res, (err) => {
        if (err instanceof multer.MulterError) {
          if (err.code === "LIMIT_FILE_SIZE") {
            return next(new ApiError(400, "Image is too large. Maximum size is 5 MB."));
          }
          return next(new ApiError(400, `Upload error: ${err.message}`));
        }
        next(err);
      });
    },
    asyncHandler(async (req, res) => {
      if (!req.file) throw new ApiError(400, "No image file provided");
      const apiKey = process.env.IMGBB_API_KEY?.trim();
      if (!apiKey) {
        throw new ApiError(503, "Image upload is not configured on the server (IMGBB_API_KEY missing)");
      }

      const form = new FormData();
      const blob = new Blob([req.file.buffer], { type: req.file.mimetype });
      form.append("image", blob, req.file.originalname || "image.jpg");
      if (req.file.originalname) form.append("name", req.file.originalname);

      let response;
      try {
        response = await fetch(`https://api.imgbb.com/1/upload?key=${encodeURIComponent(apiKey)}`, {
          method: "POST",
          body: form,
        });
      } catch {
        throw new ApiError(502, "Image upload service is unreachable");
      }

      const data = await response.json().catch(() => null);
      if (!response.ok || !data?.data?.url) {
        const message = data?.error?.message || "ImgBB upload failed";
        throw new ApiError(502, message);
      }

      res.status(201).json({
        success: true,
        url: data.data.url,
        displayUrl: data.data.display_url || data.data.url,
        thumbUrl: data.data.thumb?.url || null,
      });
    })
  );

  return router;
}

module.exports = { createUploadRouter };
