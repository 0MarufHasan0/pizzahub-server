// ============================================================
//  Routes: Dashboard statistics (আসল MongoDB data থেকে)
//  GET /api/dashboard/user   (+ alias /customer) -> user overview
//  GET /api/dashboard/vendor                    -> vendor overview
//  GET /api/dashboard/admin                     -> admin overview + charts
// ============================================================
const express = require("express");
const { asyncHandler, serializeUser, CATEGORIES } = require("../utils/helpers");
const { enrichOrders } = require("./orders");

function createDashboardRouter(ctx) {
  const { db, verifyToken, verifyRole, verifyAdmin } = ctx;
  const router = express.Router();
  const users = () => db.collection("user");
  const items = () => db.collection("menuItems");
  const ordersCol = () => db.collection("orders");

  async function userDashboard(req, res) {
    const match = { customerId: req.userId };
    const [total, pending, accepted, cancelled, completed, recent] = await Promise.all([
      ordersCol().countDocuments(match),
      ordersCol().countDocuments({ ...match, status: "pending" }),
      ordersCol().countDocuments({ ...match, status: "accepted" }),
      ordersCol().countDocuments({ ...match, status: "cancelled" }),
      ordersCol().countDocuments({ ...match, status: "completed" }),
      ordersCol().find(match).sort({ createdAt: -1 }).limit(5).toArray(),
    ]);
    res.json({
      success: true,
      stats: { totalOrders: total, pending, accepted, cancelled, completed },
      recentOrders: await enrichOrders(db, recent),
    });
  }

  // GET /api/dashboard/user (canonical) + /api/dashboard/customer (alias)
  router.get("/user", verifyToken, verifyRole("user"), asyncHandler(userDashboard));
  router.get("/customer", verifyToken, verifyRole("user"), asyncHandler(userDashboard));

  // GET /api/dashboard/vendor
  router.get("/vendor", verifyToken, verifyRole("vendor"), asyncHandler(async (req, res) => {
    const menuMatch = { vendorId: req.userId };
    const orderMatch = { vendorId: req.userId };
    const [
      totalMenuItems,
      activeMenuItems,
      pendingMenuItems,
      approvedMenuItems,
      rejectedMenuItems,
      totalOrders,
      pendingOrders,
      acceptedOrders,
      cancelledOrders,
      completedOrders,
      recentOrders,
    ] = await Promise.all([
      items().countDocuments(menuMatch),
      items().countDocuments({ ...menuMatch, status: "approved", isAvailable: true }),
      items().countDocuments({ ...menuMatch, status: "pending" }),
      items().countDocuments({ ...menuMatch, status: "approved" }),
      items().countDocuments({ ...menuMatch, status: "rejected" }),
      ordersCol().countDocuments(orderMatch),
      ordersCol().countDocuments({ ...orderMatch, status: "pending" }),
      ordersCol().countDocuments({ ...orderMatch, status: "accepted" }),
      ordersCol().countDocuments({ ...orderMatch, status: "cancelled" }),
      ordersCol().countDocuments({ ...orderMatch, status: "completed" }),
      ordersCol().find(orderMatch).sort({ createdAt: -1 }).limit(5).toArray(),
    ]);
    res.json({
      success: true,
      stats: {
        totalMenuItems,
        activeMenuItems,
        pendingMenuItems,
        approvedMenuItems,
        rejectedMenuItems,
        totalOrders,
        pendingOrders,
        acceptedOrders,
        cancelledOrders,
        completedOrders,
        subscription: serializeUser(req.user),
      },
      recentOrders: await enrichOrders(db, recentOrders),
    });
  }));

  // GET /api/dashboard/admin - totals + chart series from real data
  router.get("/admin", verifyAdmin, asyncHandler(async (req, res) => {
    const since = new Date(Date.now() - 13 * 24 * 60 * 60 * 1000);
    const [
      totalUsers,
      totalVendors,
      totalCustomers,
      premiumVendors,
      totalMenuItems,
      pendingMenuItems,
      approvedMenuItems,
      totalOrders,
      pendingOrders,
      acceptedOrders,
      completedOrders,
      cancelledOrders,
      totalTransactions,
      menuByCategory,
      ordersLast14Days,
      revenueAgg,
    ] = await Promise.all([
      users().countDocuments({}),
      users().countDocuments({ role: "vendor" }),
      users().countDocuments({ role: "user" }),
      users().countDocuments({ role: "vendor", premium: true }),
      items().countDocuments({}),
      items().countDocuments({ status: "pending" }),
      items().countDocuments({ status: "approved" }),
      ordersCol().countDocuments({}),
      ordersCol().countDocuments({ status: "pending" }),
      ordersCol().countDocuments({ status: "accepted" }),
      ordersCol().countDocuments({ status: "completed" }),
      ordersCol().countDocuments({ status: "cancelled" }),
      db.collection("transactions").countDocuments({}),
      items().aggregate([{ $group: { _id: "$category", count: { $sum: 1 } } }]).toArray(),
      ordersCol()
        .aggregate([
          { $match: { createdAt: { $gte: since } } },
          {
            $group: {
              _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } },
              count: { $sum: 1 },
            },
          },
          { $sort: { _id: 1 } },
        ])
        .toArray(),
      db
        .collection("transactions")
        .aggregate([
          { $match: { status: "paid" } },
          { $group: { _id: null, total: { $sum: "$amount" } } },
        ])
        .toArray(),
    ]);

    const categoryMap = Object.fromEntries(menuByCategory.map((r) => [r._id, r.count]));
    const dayMap = Object.fromEntries(ordersLast14Days.map((r) => [r._id, r.count]));
    const last14 = Array.from({ length: 14 }, (_, i) => {
      const d = new Date(Date.now() - (13 - i) * 24 * 60 * 60 * 1000);
      const key = d.toISOString().slice(0, 10);
      return { date: key.slice(5), count: dayMap[key] || 0 };
    });

    res.json({
      success: true,
      stats: {
        totalUsers,
        totalVendors,
        totalCustomers,
        premiumVendors,
        totalMenuItems,
        pendingMenuItems,
        approvedMenuItems,
        totalOrders,
        pendingOrders,
        acceptedOrders,
        completedOrders,
        cancelledOrders,
        totalTransactions,
        premiumRevenue: revenueAgg[0]?.total || 0,
      },
      charts: {
        menuByCategory: CATEGORIES.map((c) => ({ category: c, count: categoryMap[c] || 0 })),
        ordersLast14Days: last14,
      },
    });
  }));

  return router;
}

module.exports = { createDashboardRouter };
