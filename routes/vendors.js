// ============================================================
//  Routes: Vendors
//  GET|POST|PATCH /api/vendors/profile   -> restaurant profile
//  GET            /api/vendors/my-menu-items -> নিজের products
//  GET            /api/vendors             -> [admin] সব vendor
//  GET            /api/vendors/:id         -> [admin/self] একটা vendor
// ============================================================
const express = require("express");
const {
  ApiError,
  asyncHandler,
  serializeUser,
  findUserById,
} = require("../utils/helpers");
const { pickProfileFields } = require("./users");

function createVendorsRouter(ctx, menuHandlers) {
  const { db, verifyToken, verifyRole } = ctx;
  const router = express.Router();
  const users = () => db.collection("user");

  function restaurantProfile(user) {
    return {
      id: user._id.toString(),
      userId: user._id.toString(),
      ownerName: user.name || "",
      businessName: user.businessName || "",
      description: user.restaurantDescription || "",
      location: user.location || "",
      phone: user.phone || "",
      image: user.image || null,
      premium: Boolean(user.premium),
      premiumActivatedAt: user.premiumActivatedAt || null,
    };
  }

  async function upsertProfile(req, res) {
    const updates = pickProfileFields(req.body || {});
    // Map frontend-friendly names onto stored user fields.
    if (req.body?.description !== undefined) updates.restaurantDescription = String(req.body.description).trim();
    if (req.body?.ownerName !== undefined) updates.name = String(req.body.ownerName).trim();
    updates.updatedAt = new Date();
    await users().updateOne({ _id: req.user._id }, { $set: updates });
    const fresh = await findUserById(db, req.userId);
    res.json({ success: true, profile: restaurantProfile(fresh), user: serializeUser(fresh) });
  }

  // GET /api/vendors/profile (vendor-only)
  router.get("/profile", verifyToken, verifyRole("vendor"), asyncHandler(async (req, res) => {
    res.json({ success: true, profile: restaurantProfile(req.user) });
  }));

  // POST/PATCH /api/vendors/profile - create or update own profile only.
  // Role/subscription fields are ignored (see pickProfileFields allowlist).
  router.post("/profile", verifyToken, verifyRole("vendor"), asyncHandler(upsertProfile));
  router.patch("/profile", verifyToken, verifyRole("vendor"), asyncHandler(upsertProfile));

  // GET /api/vendors/my-menu-items (vendor-only, own items)
  router.get("/my-menu-items", verifyToken, verifyRole("vendor"), menuHandlers.listMine);

  // GET /api/vendors (admin-only list with subscription info + item counts)
  router.get("/", verifyToken, verifyRole("admin"), asyncHandler(async (req, res) => {
    const vendors = await users().find({ role: "vendor" }).sort({ createdAt: -1 }).limit(200).toArray();
    const counts = await db
      .collection("menuItems")
      .aggregate([
        { $group: { _id: "$vendorId", count: { $sum: 1 } } },
      ])
      .toArray();
    const countMap = Object.fromEntries(counts.map((c) => [String(c._id), c.count]));
    res.json({
      success: true,
      vendors: vendors.map((v) => ({
        ...serializeUser(v),
        menuItemCount: countMap[v._id.toString()] || 0,
      })),
    });
  }));

  // GET /api/vendors/:id (admin, or the vendor themselves)
  router.get("/:id", verifyToken, asyncHandler(async (req, res) => {
    if (req.user.role !== "admin" && req.params.id !== req.userId) {
      throw new ApiError(403, "Forbidden");
    }
    const vendor = await findUserById(db, req.params.id);
    if (!vendor || vendor.role !== "vendor") throw new ApiError(404, "Vendor not found");
    res.json({ success: true, vendor: serializeUser(vendor), profile: restaurantProfile(vendor) });
  }));

  return router;
}

module.exports = { createVendorsRouter };
