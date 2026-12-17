// ============================================================
//  Routes: Image upload (ImgBB)
//  POST /api/upload/image -> [authenticated] file upload, URL return করে
// ============================================================
const express = require("express");
const multer = require("multer");
const { ObjectId } = require("mongodb");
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

function createUploadRouter({ verifyToken, db }) {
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

      // Primary path: ImgBB (key never leaves the server).
      let imgbbData = null;
      let imgbbError = null;
      if (apiKey) {
        try {
          const form = new FormData();
          const blob = new Blob([req.file.buffer], { type: req.file.mimetype });
          form.append("image", blob, req.file.originalname || "image.jpg");
          if (req.file.originalname) form.append("name", req.file.originalname);
          const response = await fetch(
            `https://api.imgbb.com/1/upload?key=${encodeURIComponent(apiKey)}`,
            { method: "POST", body: form }
          );
          const data = await response.json().catch(() => null);
          if (response.ok && data?.data?.url) {
            imgbbData = data.data;
          } else {
            imgbbError = data?.error?.message || `ImgBB HTTP ${response.status}`;
          }
        } catch (err) {
          imgbbError = err.message || "ImgBB upload service is unreachable";
        }
      } else {
        imgbbError = "IMGBB_API_KEY is not configured";
      }

      if (imgbbData) {
        return res.status(201).json({
          success: true,
          source: "imgbb",
          url: imgbbData.url,
          displayUrl: imgbbData.display_url || imgbbData.url,
          thumbUrl: imgbbData.thumb?.url || null,
        });
      }

      // Fallback: ImgBB unavailable/rejecting — store the (browser-compressed)
      // image in MongoDB so uploads keep working, served by GET below.
      // ImgBB is tried again on every upload, so this only applies while
      // ImgBB itself is down or the key is rejected.
      console.warn(`[upload] ImgBB unavailable (${imgbbError}) — storing image in database instead`);
      const inserted = await db.collection("images").insertOne({
        data: req.file.buffer,
        mime: req.file.mimetype,
        size: req.file.buffer.length,
        ownerId: req.userId,
        createdAt: new Date(),
      });
      const base = (process.env.BETTER_AUTH_URL || `http://${req.get("host")}`).replace(/\/$/, "");
      const url = `${base}/api/upload/image/${inserted.insertedId}`;
      return res.status(201).json({
        success: true,
        source: "database-fallback",
        url,
        displayUrl: url,
        thumbUrl: null,
        warning: "ImgBB is currently unavailable — image stored on this server instead",
      });
    })
  );

  // GET /api/upload/image/:id - serve a fallback-stored image (public photos)
  router.get(
    "/image/:id",
    asyncHandler(async (req, res) => {
      if (!ObjectId.isValid(req.params.id)) throw new ApiError(404, "Image not found");
      const doc = await db.collection("images").findOne({ _id: new ObjectId(req.params.id) });
      if (!doc) throw new ApiError(404, "Image not found");
      res.set("Content-Type", doc.mime || "image/jpeg");
      res.set("Cache-Control", "public, max-age=31536000, immutable");
      res.send(doc.data?.buffer || doc.data);
    })
  );

  return router;
}

module.exports = { createUploadRouter };
