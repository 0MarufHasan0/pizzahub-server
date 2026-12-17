// ============================================================
//  Routes: Products (menu items)
//  GET    /api/menu-items              -> public list (approved only)
//  GET    /api/menu-items/my           -> [vendor] নিজের products
//  GET    /api/menu-items/:id          -> public detail
//  POST   /api/menu-items              -> [vendor+premium] product তৈরি
//  PATCH  /api/menu-items/:id          -> [vendor owner] edit
//  DELETE /api/menu-items/:id          -> [vendor owner] delete
// ============================================================
const express = require("express");
const { ObjectId } = require("mongodb");
const {
  ApiError,
  asyncHandler,
  isValidId,
  toObjectId,
  pagination,
  escapeRegex,
  CATEGORIES,
  isPremiumUser,
  assertCanActivate,
  assertCanCreate,
} = require("../utils/helpers");

const PUBLIC_ITEM_FILTER = { status: "approved", isAvailable: true };

async function enrichItems(db, items) {
  if (!items.length) return items;
  const vendorIds = [...new Set(items.map((i) => String(i.vendorId)))];
  const vendors = await db
    .collection("user")
    .find({ _id: { $in: vendorIds.filter(isValidId).map(toObjectId) } })
    .toArray();
  const byId = new Map(vendors.map((v) => [v._id.toString(), v]));

  return items.map((item) => {
    const vendor = byId.get(String(item.vendorId));
    return {
      id: item._id.toString(),
      vendorId: String(item.vendorId),
      itemName: item.itemName,
      category: item.category,
      description: item.description,
      price: item.price,
      location: item.location,
      images: item.images || [],
      status: item.status,
      isAvailable: Boolean(item.isAvailable),
      isFeatured: Boolean(item.isFeatured),
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      vendor: vendor
        ? {
            id: vendor._id.toString(),
            name: vendor.name || "",
            businessName: vendor.businessName || vendor.name || "",
            image: vendor.image || null,
            location: vendor.location || "",
            premium: isPremiumUser(vendor),
          }
        : null,
      vendorName: vendor ? vendor.businessName || vendor.name || "" : "",
      restaurantName: vendor ? vendor.businessName || vendor.name || "" : "",
      isPremiumVendor: vendor ? isPremiumUser(vendor) : false,
    };
  });
}

function validateItemPayload(body, { partial = false } = {}) {
  const out = {};
  const has = (k) => body[k] !== undefined;

  if (!partial || has("itemName")) {
    const v = String(body.itemName || "").trim();
    if (v.length < 2) throw new ApiError(400, "Item name is required (min 2 characters)");
    out.itemName = v;
  }
  if (!partial || has("category")) {
    if (!CATEGORIES.includes(body.category)) {
      throw new ApiError(400, `Category must be one of: ${CATEGORIES.join(", ")}`);
    }
    out.category = body.category;
  }
  if (!partial || has("description")) {
    const v = String(body.description || "").trim();
    if (v.length < 5) throw new ApiError(400, "Description is required (min 5 characters)");
    out.description = v;
  }
  if (!partial || has("price")) {
    const price = Number(body.price);
    if (!Number.isFinite(price) || price <= 0) throw new ApiError(400, "Price must be a positive number");
    out.price = Math.round(price * 100) / 100;
  }
  if (!partial || has("location")) {
    const v = String(body.location || "").trim();
    if (!v) throw new ApiError(400, "Location is required");
    out.location = v;
  }
  if (!partial || has("images")) {
    const images = Array.isArray(body.images) ? body.images.filter((u) => typeof u === "string" && u.trim()) : [];
    if (!images.length) throw new ApiError(400, "At least one item image is required (upload via ImgBB first)");
    out.images = images;
  }
  if (has("isAvailable")) out.isAvailable = Boolean(body.isAvailable);
  return out;
}

function createMenuItemsRouter(ctx) {
  const { db, verifyToken, verifyRole } = ctx;
  const router = express.Router();
  const items = () => db.collection("menuItems");

  // GET /api/menu-items - public, approved+available only.
  // Query: search, category, location, minPrice, maxPrice, sort
  //        (newest | price-asc | price-desc), featured=true, page, limit
  router.get("/", asyncHandler(async (req, res) => {
    const filter = { ...PUBLIC_ITEM_FILTER };
    const q = req.query;

    if (q.category && CATEGORIES.includes(q.category)) filter.category = q.category;
    if (q.location) filter.location = new RegExp(escapeRegex(q.location), "i");
    const minPrice = Number(q.minPrice);
    const maxPrice = Number(q.maxPrice);
    if (Number.isFinite(minPrice) && q.minPrice !== undefined) {
      filter.price = { ...filter.price, $gte: minPrice };
    }
    if (Number.isFinite(maxPrice) && q.maxPrice !== undefined) {
      filter.price = { ...filter.price, $lte: maxPrice };
    }
    if (q.search) {
      const rx = new RegExp(escapeRegex(q.search), "i");
      filter.$or = [
        { itemName: rx },
        { description: rx },
        { category: rx },
        { location: rx },
      ];
    }

    let sort = { createdAt: -1 };
    if (q.sort === "price-asc") sort = { price: 1, createdAt: -1 };
    if (q.sort === "price-desc") sort = { price: -1, createdAt: -1 };
    if (q.sort === "newest") sort = { createdAt: -1 };

    const { page, limit, skip } = pagination(req, 12);
    if (q.featured === "true") {
      // Homepage featured rail: premium vendors first, then newest.
      const docs = await items()
        .aggregate([
          { $match: filter },
          { $addFields: { _vendorObjectId: { $toObjectId: "$vendorId" } } },
          {
            $lookup: {
              from: "user",
              localField: "_vendorObjectId",
              foreignField: "_id",
              as: "_vendor",
            },
          },
          {
            $addFields: {
              _premiumRank: {
                $cond: [{ $eq: [{ $first: "$_vendor.premium" }, true] }, 0, 1],
              },
            },
          },
          { $sort: { _premiumRank: 1, createdAt: -1 } },
          { $skip: skip },
          { $limit: limit },
          { $unset: "_vendor" },
          { $unset: "_premiumRank" },
          { $unset: "_vendorObjectId" },
        ])
        .toArray();
      const total = await items().countDocuments(filter);
      return res.json({
        success: true,
        items: await enrichItems(db, docs),
        pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
      });
    }

    const [docs, total] = await Promise.all([
      items().find(filter).sort(sort).skip(skip).limit(limit).toArray(),
      items().countDocuments(filter),
    ]);
    res.json({
      success: true,
      items: await enrichItems(db, docs),
      pagination: { page, limit, total, totalPages: Math.ceil(total / limit) },
    });
  }));

  // GET /api/menu-items/my - vendor's own items (registered before /:id)
  async function listMine(req, res) {
    const filter = { vendorId: req.userId };
    if (req.query.status) filter.status = req.query.status;
    const docs = await items().find(filter).sort({ createdAt: -1 }).limit(200).toArray();
    res.json({ success: true, items: await enrichItems(db, docs) });
  }
  router.get("/my", verifyToken, verifyRole("vendor"), asyncHandler(listMine));

  // GET /api/menu-items/categories - dynamic category counts (public)
  // Homepage "Pizza Categories" section uses this for live item counts.
  router.get("/categories", asyncHandler(async (req, res) => {
    const counts = await items()
      .aggregate([
        { $match: PUBLIC_ITEM_FILTER },
        { $group: { _id: "$category", count: { $sum: 1 } } },
      ])
      .toArray();
    const byCategory = Object.fromEntries(counts.map((c) => [c._id, c.count]));
    res.json({
      success: true,
      categories: CATEGORIES.map((name) => ({ name, count: byCategory[name] || 0 })),
      total: counts.reduce((sum, c) => sum + c.count, 0),
    });
  }));

  // GET /api/menu-items/:id - public detail (approved+available only)
  router.get("/:id", asyncHandler(async (req, res) => {
    if (!isValidId(req.params.id)) throw new ApiError(400, "Invalid item id");
    const item = await items().findOne({ _id: toObjectId(req.params.id), ...PUBLIC_ITEM_FILTER });
    if (!item) throw new ApiError(404, "Menu item not found");
    const [enriched] = await enrichItems(db, [item]);
    res.json({ success: true, item: enriched });
  }));

  // POST /api/menu-items - vendor creates (starts as pending)
  router.post("/", verifyToken, verifyRole("vendor"), asyncHandler(async (req, res) => {
    const data = validateItemPayload(req.body || {});
    // Free-plan gate (3 free posts): Premium vendors are unlimited; Free
    // vendors may own at most 3 pending+approved items in total.
    // Enforced here on the server — never trust a frontend premium flag.
    await assertCanCreate(db, req.user);
    const now = new Date();
    const doc = {
      vendorId: req.userId,
      ...data,
      isAvailable: data.isAvailable !== undefined ? data.isAvailable : true,
      isFeatured: false,
      status: "pending",
      createdAt: now,
      updatedAt: now,
    };
    const result = await items().insertOne(doc);
    const [enriched] = await enrichItems(db, [{ _id: result.insertedId, ...doc }]);
    res.status(201).json({ success: true, item: enriched });
  }));

  async function loadOwnedItem(req, res) {
    if (!isValidId(req.params.id)) throw new ApiError(400, "Invalid item id");
    const item = await items().findOne({ _id: toObjectId(req.params.id) });
    if (!item) throw new ApiError(404, "Menu item not found");
    if (String(item.vendorId) !== req.userId && req.user.role !== "admin") {
      throw new ApiError(403, "You can only manage your own menu items");
    }
    return item;
  }

  // PATCH /api/menu-items/:id - vendor (owner) edits; public-field edits
  // on an approved item send it back to pending for re-approval.
  router.patch("/:id", verifyToken, verifyRole("vendor"), asyncHandler(async (req, res) => {
    const item = await loadOwnedItem(req, res);
    const data = validateItemPayload(req.body || {}, { partial: true });
    if (!Object.keys(data).length) throw new ApiError(400, "No editable fields provided");

    const now = new Date();
    const updates = { ...data, updatedAt: now };

    const togglingAvailable = data.isAvailable === true && item.isAvailable !== true;
    if (togglingAvailable && item.status === "approved") {
      await assertCanActivate(db, req.user, item._id.toString());
    }

    const publicFields = ["itemName", "category", "description", "price", "location", "images"];
    const changedPublic = publicFields.some((f) => data[f] !== undefined && String(data[f]) !== String(item[f]));
    if (item.status === "approved" && changedPublic) {
      updates.status = "pending";
      updates.isFeatured = false;
    }

    await items().updateOne({ _id: item._id }, { $set: updates });
    const fresh = await items().findOne({ _id: item._id });
    const [enriched] = await enrichItems(db, [fresh]);
    res.json({ success: true, item: enriched });
  }));

  // DELETE /api/menu-items/:id - vendor (owner)
  router.delete("/:id", verifyToken, verifyRole("vendor"), asyncHandler(async (req, res) => {
    const item = await loadOwnedItem(req, res);
    await items().deleteOne({ _id: item._id });
    res.json({ success: true, message: "Menu item deleted" });
  }));

  return { router, listMine, enrichItems };
}

module.exports = { createMenuItemsRouter, validateItemPayload, enrichItems, PUBLIC_ITEM_FILTER };
