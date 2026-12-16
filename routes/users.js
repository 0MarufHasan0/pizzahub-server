// ============================================================
//  Routes: Users
//  GET   /api/users/me                 -> নিজের profile দেখা
//  PATCH /api/users/profile            -> নিজের profile update
//  GET   /api/users                    -> [admin] সব user (search/filter)
//  GET   /api/users/:id                -> [admin/self] একটা user
//  PATCH /api/users/:id/block|unblock  -> [admin] block/unblock
// ============================================================
const express = require("express");
const {
  ApiError,
  asyncHandler,
  serializeUser,
  findUserById,
  isValidId,
  pagination,
  escapeRegex,
} = require("../utils/helpers");

const PROFILE_EDITABLE_FIELDS = [
  "name",
  "image",
  "businessName",
  "restaurantDescription",
  "location",
  "phone",
];

function pickProfileFields(body) {
  const out = {};
  for (const field of PROFILE_EDITABLE_FIELDS) {
    if (body[field] !== undefined) out[field] = typeof body[field] === "string" ? body[field].trim() : body[field];
  }
  return out;
}

function createUsersRouter(ctx) {
  const { db, verifyToken, verifyRole } = ctx;
  const router = express.Router();
  const users = () => db.collection("user");

  // GET /api/users/me
  router.get("/me", verifyToken, asyncHandler(async (req, res) => {
    res.json({ success: true, user: serializeUser(req.user, { includeStripeIds: true }) });
  }));

  // PATCH /api/users/profile - allowlisted fields only. Role/subscription
  // fields in the body are deliberately ignored (never trusted).
  router.patch("/profile", verifyToken, asyncHandler(async (req, res) => {
    const updates = pickProfileFields(req.body || {});
    if (updates.name !== undefined && updates.name.length < 2) {
      throw new ApiError(400, "Name is too short");
    }
    if (Object.keys(updates).length) {
      updates.updatedAt = new Date();
      await users().updateOne({ _id: req.user._id }, { $set: updates });
    }
    const fresh = await findUserById(db, req.userId);
    res.json({ success: true, user: serializeUser(fresh, { includeStripeIds: true }) });
  }));

  // GET /api/users (admin only) - search + role filter + pagination
  router.get("/", verifyToken, verifyRole("admin"), asyncHandler(async (req, res) => {
    const filter = {};
    if (req.query.role && ["user", "vendor", "admin"].includes(req.query.role)) {
      filter.role = req.query.role;
    }
    if (req.query.premium === "true") filter.premium = true;
    if (req.query.premium === "false") filter.premium = { $ne: true };
    if (req.query.search) {
      const rx = new RegExp(escapeRegex(req.query.search), "i");
      filter.$or = [{ name: rx }, { email: rx }];
    }
    const { page, limit, skip } = pagination(req, 20);
    const [docs, total] = await Promise.all([
      users().find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(),
      users().countDocuments(filter),
    ]);
    res.json({
      success: true,
      users: docs.map((u) => serializeUser(u)),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    });
  }));

  // GET /api/users/:id (admin, or the user themselves)
  router.get("/:id", verifyToken, asyncHandler(async (req, res) => {
    if (req.user.role !== "admin" && req.params.id !== req.userId) {
      throw new ApiError(403, "Forbidden");
    }
    if (!isValidId(req.params.id) && req.params.id !== req.userId) {
      throw new ApiError(400, "Invalid user id");
    }
    const user = await findUserById(db, req.params.id);
    if (!user) throw new ApiError(404, "User not found");
    res.json({ success: true, user: serializeUser(user) });
  }));

  // PATCH /api/users/:id/block | /unblock (admin only)
  async function setBlocked(req, res, blocked) {
    const user = await findUserById(db, req.params.id);
    if (!user) throw new ApiError(404, "User not found");
    if (user.role === "admin") throw new ApiError(400, "Admin accounts cannot be blocked");
    await users().updateOne({ _id: user._id }, { $set: { isBlocked: blocked, updatedAt: new Date() } });
    const fresh = await findUserById(db, req.params.id);
    res.json({ success: true, user: serializeUser(fresh) });
  }
  router.patch("/:id/block", verifyToken, verifyRole("admin"), asyncHandler((req, res) => setBlocked(req, res, true)));
  router.patch("/:id/unblock", verifyToken, verifyRole("admin"), asyncHandler((req, res) => setBlocked(req, res, false)));

  return router;
}

module.exports = { createUsersRouter, pickProfileFields };
