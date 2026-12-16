// ============================================================
//  Routes: Admin panel (সব route verifyAdmin দিয়ে protect করা)
//  GET    /api/admin/menu-items            -> সব products (filter সহ)
//  GET    /api/admin/menu-items/pending    -> approval queue
//  PATCH  /api/admin/menu-items/:id/approve|reject|status
//  DELETE /api/admin/menu-items/:id
//  GET    /api/admin/orders|transactions|vendors|customers|settings
// ============================================================
const express = require("express");
const {
  ApiError,
  asyncHandler,
  isValidId,
  toObjectId,
  escapeRegex,
  serializeUser,
  findUserById,
  isPremiumUser,
  assertCanActivate,
  CATEGORIES,
} = require("../utils/helpers");
const { enrichItems } = require("./menuItems");
const { enrichOrders, ORDER_STATUSES } = require("./orders");

const ITEM_STATUSES = ["pending", "approved", "rejected", "inactive"];

function createAdminRouter(ctx) {
  const { db, verifyAdmin } = ctx;
  const router = express.Router();
  const guard = [verifyAdmin];
  const items = () => db.collection("menuItems");

  // GET /api/admin/menu-items - all items with search/filter
  router.get("/menu-items", ...guard, asyncHandler(async (req, res) => {
    const filter = {};
    if (req.query.status && ITEM_STATUSES.includes(req.query.status)) filter.status = req.query.status;
    if (req.query.category && CATEGORIES.includes(req.query.category)) filter.category = req.query.category;
    if (req.query.vendorId && isValidId(req.query.vendorId)) filter.vendorId = req.query.vendorId;
    if (req.query.search) {
      const rx = new RegExp(escapeRegex(req.query.search), "i");
      filter.$or = [{ itemName: rx }, { description: rx }, { location: rx }];
    }
    const docs = await items().find(filter).sort({ createdAt: -1 }).limit(300).toArray();
    res.json({ success: true, items: await enrichItems(db, docs) });
  }));

  // GET /api/admin/menu-items/pending
  router.get("/menu-items/pending", ...guard, asyncHandler(async (req, res) => {
    const docs = await items().find({ status: "pending" }).sort({ createdAt: -1 }).limit(300).toArray();
    res.json({ success: true, items: await enrichItems(db, docs) });
  }));

  async function loadItem(req) {
    if (!isValidId(req.params.id)) throw new ApiError(400, "Invalid item id");
    const item = await items().findOne({ _id: toObjectId(req.params.id) });
    if (!item) throw new ApiError(404, "Menu item not found");
    return item;
  }

  // PATCH /api/admin/menu-items/:id/approve
  router.patch("/menu-items/:id/approve", ...guard, asyncHandler(async (req, res) => {
    const item = await loadItem(req);
    if (item.status === "approved") throw new ApiError(400, "Item is already approved");
    const vendor = await findUserById(db, item.vendorId);
    await assertCanActivate(db, vendor, item._id.toString());
    const updates = {
      status: "approved",
      updatedAt: new Date(),
      isFeatured: vendor && isPremiumUser(vendor) ? true : Boolean(item.isFeatured),
    };
    await items().updateOne({ _id: item._id }, { $set: updates });
    const [enriched] = await enrichItems(db, [await items().findOne({ _id: item._id })]);
    res.json({ success: true, item: enriched });
  }));

  // PATCH /api/admin/menu-items/:id/reject
  router.patch("/menu-items/:id/reject", ...guard, asyncHandler(async (req, res) => {
    const item = await loadItem(req);
    if (item.status === "rejected") throw new ApiError(400, "Item is already rejected");
    await items().updateOne(
      { _id: item._id },
      { $set: { status: "rejected", isFeatured: false, updatedAt: new Date() } }
    );
    const [enriched] = await enrichItems(db, [await items().findOne({ _id: item._id })]);
    res.json({ success: true, item: enriched });
  }));

  // PATCH /api/admin/menu-items/:id/status - admin oversight status change
  router.patch("/menu-items/:id/status", ...guard, asyncHandler(async (req, res) => {
    const item = await loadItem(req);
    const updates = { updatedAt: new Date() };
    if (req.body?.status !== undefined) {
      if (!ITEM_STATUSES.includes(req.body.status)) throw new ApiError(400, "Invalid status");
      updates.status = req.body.status;
    }
    if (req.body?.isAvailable !== undefined) updates.isAvailable = Boolean(req.body.isAvailable);
    if (req.body?.isFeatured !== undefined) updates.isFeatured = Boolean(req.body.isFeatured);
    if (updates.status === "approved" && item.status !== "approved") {
      const vendor = await findUserById(db, item.vendorId);
      await assertCanActivate(db, vendor, item._id.toString());
    }
    await items().updateOne({ _id: item._id }, { $set: updates });
    const [enriched] = await enrichItems(db, [await items().findOne({ _id: item._id })]);
    res.json({ success: true, item: enriched });
  }));

  // DELETE /api/admin/menu-items/:id
  router.delete("/menu-items/:id", ...guard, asyncHandler(async (req, res) => {
    const item = await loadItem(req);
    await items().deleteOne({ _id: item._id });
    res.json({ success: true, message: "Menu item deleted" });
  }));

  // GET /api/admin/orders
  router.get("/orders", ...guard, asyncHandler(async (req, res) => {
    const filter = {};
    if (req.query.status && ORDER_STATUSES.includes(req.query.status)) filter.status = req.query.status;
    const docs = await db.collection("orders").find(filter).sort({ createdAt: -1 }).limit(300).toArray();
    res.json({ success: true, orders: await enrichOrders(db, docs) });
  }));

  // GET /api/admin/transactions (read-only; admins can never edit payments)
  router.get("/transactions", ...guard, asyncHandler(async (req, res) => {
    const docs = await db.collection("transactions").find({}).sort({ createdAt: -1 }).limit(300).toArray();
    const vendorIds = [...new Set(docs.map((t) => t.vendorId).filter(isValidId))].map(toObjectId);
    const vendors = await db.collection("user").find({ _id: { $in: vendorIds } }).toArray();
    const byId = new Map(vendors.map((v) => [v._id.toString(), v]));
    res.json({
      success: true,
      transactions: docs.map((t) => ({
        ...t,
        id: t._id.toString(),
        vendor: byId.has(String(t.vendorId)) ? serializeUser(byId.get(String(t.vendorId))) : null,
      })),
    });
  }));

  // GET /api/admin/vendors - vendors with plan + item counts
  router.get("/vendors", ...guard, asyncHandler(async (req, res) => {
    const vendors = await db.collection("user").find({ role: "vendor" }).sort({ createdAt: -1 }).limit(300).toArray();
    const counts = await items().aggregate([{ $group: { _id: "$vendorId", count: { $sum: 1 } } }]).toArray();
    const map = Object.fromEntries(counts.map((c) => [String(c._id), c.count]));
    res.json({
      success: true,
      vendors: vendors.map((v) => ({ ...serializeUser(v), menuItemCount: map[v._id.toString()] || 0 })),
    });
  }));

  // GET /api/admin/customers
  router.get("/customers", ...guard, asyncHandler(async (req, res) => {
    const docs = await db.collection("user").find({ role: "customer" }).sort({ createdAt: -1 }).limit(300).toArray();
    res.json({ success: true, customers: docs.map((u) => serializeUser(u)) });
  }));

  // GET /api/admin/settings - implemented settings: live config status
  // (booleans only, never secret values)
  router.get("/settings", ...guard, asyncHandler(async (req, res) => {
    res.json({
      success: true,
      settings: {
        stripeConfigured: Boolean(process.env.STRIPE_SECRET_KEY && process.env.STRIPE_PRICE_ID),
        googleOAuthConfigured: Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET),
        imgbbConfigured: Boolean(process.env.IMGBB_API_KEY),
        database: process.env.MONGODB_URI ? "external (MONGODB_URI)" : "in-memory dev fallback",
        nodeEnv: process.env.NODE_ENV || "development",
      },
    });
  }));

  return router;
}

module.exports = { createAdminRouter };
