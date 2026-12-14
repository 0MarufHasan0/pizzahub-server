// ============================================================
//  Routes: Orders
//  POST  /api/orders                   -> [user] নতুন order (quantity)
//  GET   /api/orders/my-orders         -> [user] নিজের orders
//  GET   /api/orders/vendor-orders     -> [vendor] incoming orders
//  GET   /api/orders/:id               -> owner customer/vendor/admin
//  PATCH /api/orders/:id/cancel        -> customer(pending)/vendor(pending+accepted)
//  PATCH /api/orders/:id/accept        -> [vendor] pending -> accepted
//  PATCH /api/orders/:id/complete      -> [vendor] accepted -> completed
// ============================================================
const express = require("express");
const {
  ApiError,
  asyncHandler,
  isValidId,
  toObjectId,
  serializeUser,
} = require("../utils/helpers");
const { PUBLIC_ITEM_FILTER } = require("./menuItems");

// Order lifecycle: pending -> accepted -> completed
//                  pending -> cancelled (customer or vendor)
//                  accepted -> cancelled (vendor only)
const ORDER_STATUSES = ["pending", "accepted", "cancelled", "completed"];

async function enrichOrders(db, orders) {
  if (!orders.length) return orders;
  const userIds = [...new Set([...orders.map((o) => o.customerId), ...orders.map((o) => o.vendorId)])]
    .filter(isValidId)
    .map(toObjectId);
  const users = await db.collection("user").find({ _id: { $in: userIds } }).toArray();
  const byId = new Map(users.map((u) => [u._id.toString(), u]));
  return orders.map((o) => ({
    id: o._id.toString(),
    itemId: String(o.itemId),
    vendorId: String(o.vendorId),
    customerId: String(o.customerId),
    itemName: o.itemName,
    itemImage: o.itemImage,
    itemPrice: o.itemPrice,
    quantity: o.quantity || 1,
    totalAmount: o.totalAmount != null ? o.totalAmount : (o.itemPrice || 0) * (o.quantity || 1),
    deliveryDate: o.deliveryDate,
    deliveryAddress: o.deliveryAddress,
    message: o.message || "",
    status: o.status,
    statusHistory: o.statusHistory || [],
    createdAt: o.createdAt,
    updatedAt: o.updatedAt,
    customer: byId.has(String(o.customerId)) ? serializeUser(byId.get(String(o.customerId))) : null,
    vendor: byId.has(String(o.vendorId)) ? serializeUser(byId.get(String(o.vendorId))) : null,
  }));
}

function createOrdersRouter(ctx) {
  const { db, verifyToken, verifyRole } = ctx;
  const router = express.Router();
  const orders = () => db.collection("orders");

  // POST /api/orders - role "user" (customer) places an order.
  // Item price, quantity total and vendor are taken from MongoDB/server
  // values only — frontend-supplied prices or totals are ignored.
  router.post("/", verifyToken, verifyRole("user"), asyncHandler(async (req, res) => {
    const { itemId, deliveryDate, deliveryAddress, message, quantity } = req.body || {};
    if (!isValidId(itemId)) throw new ApiError(400, "Invalid item id");
    const address = String(deliveryAddress || "").trim();
    if (address.length < 5) throw new ApiError(400, "Delivery address is required");
    const date = new Date(deliveryDate);
    if (!deliveryDate || Number.isNaN(date.getTime())) throw new ApiError(400, "A valid delivery date is required");
    const startOfDay = new Date(date); startOfDay.setHours(0, 0, 0, 0);
    const today = new Date(); today.setHours(0, 0, 0, 0);
    if (startOfDay < today) throw new ApiError(400, "Delivery date cannot be in the past");

    const qty = quantity === undefined ? 1 : Number(quantity);
    if (!Number.isInteger(qty) || qty < 1 || qty > 100) {
      throw new ApiError(400, "Quantity must be a whole number between 1 and 100");
    }

    const item = await db.collection("menuItems").findOne({ _id: toObjectId(itemId), ...PUBLIC_ITEM_FILTER });
    if (!item) throw new ApiError(404, "Menu item not found or not available");

    if (String(item.vendorId) === req.userId) {
      throw new ApiError(403, "You cannot order your own menu item");
    }

    // Duplicate guard: same customer + item + delivery day with an
    // active (pending/accepted) order already exists.
    const endOfDay = new Date(startOfDay); endOfDay.setHours(23, 59, 59, 999);
    const duplicate = await orders().findOne({
      customerId: req.userId,
      itemId: String(item._id),
      deliveryDate: { $gte: startOfDay, $lte: endOfDay },
      status: { $in: ["pending", "accepted"] },
    });
    if (duplicate) throw new ApiError(409, "You already have an active order for this item on that date");

    const now = new Date();
    const doc = {
      itemId: String(item._id),
      vendorId: String(item.vendorId),
      customerId: req.userId,
      deliveryDate: date,
      deliveryAddress: address,
      message: String(message || "").trim(),
      itemName: item.itemName,
      itemImage: (item.images && item.images[0]) || null,
      itemPrice: item.price,
      quantity: qty,
      totalAmount: Math.round(item.price * qty * 100) / 100,
      status: "pending",
      statusHistory: [{ status: "pending", at: now, by: req.userId }],
      createdAt: now,
      updatedAt: now,
    };
    const result = await orders().insertOne(doc);
    const [enriched] = await enrichOrders(db, [{ _id: result.insertedId, ...doc }]);
    res.status(201).json({ success: true, order: enriched });
  }));

  // GET /api/orders/my-orders (customer)
  router.get("/my-orders", verifyToken, verifyRole("user"), asyncHandler(async (req, res) => {
    const docs = await orders().find({ customerId: req.userId }).sort({ createdAt: -1 }).limit(200).toArray();
    res.json({ success: true, orders: await enrichOrders(db, docs) });
  }));

  // GET /api/orders/vendor-orders (vendor incoming orders)
  router.get("/vendor-orders", verifyToken, verifyRole("vendor"), asyncHandler(async (req, res) => {
    const docs = await orders().find({ vendorId: req.userId }).sort({ createdAt: -1 }).limit(200).toArray();
    res.json({ success: true, orders: await enrichOrders(db, docs) });
  }));

  // GET /api/orders/admin (admin oversight; canonical route is /api/admin/orders)
  router.get("/admin", verifyToken, verifyRole("admin"), asyncHandler(async (req, res) => {
    const filter = {};
    if (req.query.status && ORDER_STATUSES.includes(req.query.status)) filter.status = req.query.status;
    const docs = await orders().find(filter).sort({ createdAt: -1 }).limit(300).toArray();
    res.json({ success: true, orders: await enrichOrders(db, docs) });
  }));

  async function loadOrder(req) {
    if (!isValidId(req.params.id)) throw new ApiError(400, "Invalid order id");
    const order = await orders().findOne({ _id: toObjectId(req.params.id) });
    if (!order) throw new ApiError(404, "Order not found");
    return order;
  }

  // GET /api/orders/:id - owner customer, owning vendor, or admin
  router.get("/:id", verifyToken, asyncHandler(async (req, res) => {
    const order = await loadOrder(req);
    const isOwner = order.customerId === req.userId || order.vendorId === req.userId || req.user.role === "admin";
    if (!isOwner) throw new ApiError(403, "Forbidden");
    const [enriched] = await enrichOrders(db, [order]);
    res.json({ success: true, order: enriched });
  }));

  async function transition(req, res, { fromField, toStatus, allowedFrom }) {
    const order = await loadOrder(req);
    if (String(order[fromField]) !== req.userId) {
      throw new ApiError(403, "This order does not belong to you");
    }
    if (!allowedFrom.includes(order.status)) {
      throw new ApiError(400, `This order cannot be ${toStatus} from its current status (${order.status})`);
    }
    const now = new Date();
    const result = await orders().updateOne(
      { _id: order._id, status: order.status },
      {
        $set: { status: toStatus, updatedAt: now },
        $push: { statusHistory: { status: toStatus, at: now, by: req.userId } },
      }
    );
    if (result.modifiedCount !== 1) {
      throw new ApiError(409, "Order status changed already — refresh and try again");
    }
    const fresh = await orders().findOne({ _id: order._id });
    const [enriched] = await enrichOrders(db, [fresh]);
    res.json({ success: true, order: enriched });
  }

  // PATCH /api/orders/:id/cancel
  // Customer: own pending orders only. Vendor: own incoming pending or
  // accepted orders. Ownership + allowed-from status enforced server-side.
  router.patch("/:id/cancel", verifyToken, asyncHandler(async (req, res) => {
    const order = await loadOrder(req);
    if (req.user.role === "user" && String(order.customerId) === req.userId) {
      if (order.status !== "pending") throw new ApiError(400, "Only pending orders can be cancelled by the customer");
      return transition(req, res, { fromField: "customerId", toStatus: "cancelled", allowedFrom: ["pending"] });
    }
    if (req.user.role === "vendor" && String(order.vendorId) === req.userId) {
      return transition(req, res, { fromField: "vendorId", toStatus: "cancelled", allowedFrom: ["pending", "accepted"] });
    }
    throw new ApiError(403, "This order does not belong to you");
  }));

  // PATCH /api/orders/:id/accept (vendor: own incoming pending only)
  router.patch("/:id/accept", verifyToken, verifyRole("vendor"), asyncHandler((req, res) =>
    transition(req, res, { fromField: "vendorId", toStatus: "accepted", allowedFrom: ["pending"] })));

  // PATCH /api/orders/:id/complete (vendor: own accepted only)
  router.patch("/:id/complete", verifyToken, verifyRole("vendor"), asyncHandler((req, res) =>
    transition(req, res, { fromField: "vendorId", toStatus: "completed", allowedFrom: ["accepted"] })));

  return router;
}

module.exports = { createOrdersRouter, enrichOrders, ORDER_STATUSES };
