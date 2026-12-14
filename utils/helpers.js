const { ObjectId } = require("mongodb");

const CATEGORIES = [
  "Classic Pizzas",
  "Vegetarian Pizzas",
  "Meat Lovers",
  "Specialty / Gourmet Pizzas",
  "Sides & Appetizers",
  "Beverages & Desserts",
];

const FREE_ACTIVE_LIMIT = 3;

class ApiError extends Error {
  constructor(status, message, extra = {}) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

function asyncHandler(fn) {
  return (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
}

function isValidId(id) {
  return typeof id === "string" && ObjectId.isValid(id);
}

function toObjectId(id) {
  return new ObjectId(id);
}

function pagination(req, defaultLimit = 12, maxLimit = 50) {
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  const limit = Math.min(maxLimit, Math.max(1, parseInt(req.query.limit, 10) || defaultLimit));
  return { page, limit, skip: (page - 1) * limit };
}

// "Active" menu item definition used consistently across the app:
// approved by admin AND marked available. Pending/rejected/inactive
// items never count toward the Free plan limit.
function activeItemFilter(vendorId) {
  return { vendorId: String(vendorId), status: "approved", isAvailable: true };
}

async function countActiveItems(db, vendorId, excludeItemId) {
  const filter = activeItemFilter(vendorId);
  if (excludeItemId && isValidId(excludeItemId)) {
    filter._id = { $ne: toObjectId(excludeItemId) };
  }
  return db.collection("menuItems").countDocuments(filter);
}

function isPremiumUser(user, now = new Date()) {
  if (!user || user.subscriptionPlan !== "premium") return false;
  const status = user.subscriptionStatus || "";
  if (["active", "trialing"].includes(status)) return true;
  // Paid-through period: keep benefits until expiry even if past_due/cancel-at-period-end
  if (user.subscriptionExpiresAt && new Date(user.subscriptionExpiresAt) > now) {
    return ["active", "trialing", "past_due", "canceled"].includes(status);
  }
  return false;
}

async function assertCanActivate(db, vendor, excludeItemId) {
  if (!vendor) throw new ApiError(404, "Vendor not found for this item");
  if (isPremiumUser(vendor)) return;
  const count = await countActiveItems(db, vendor._id || vendor.id, excludeItemId);
  if (count >= FREE_ACTIVE_LIMIT) {
    throw new ApiError(403, "Free plan allows a maximum of 3 active menu items. Upgrade to Premium for unlimited items.", {
      code: "FREE_LIMIT_EXCEEDED",
      upgradeRequired: true,
      activeCount: count,
      limit: FREE_ACTIVE_LIMIT,
    });
  }
}

function serializeUser(u, { includeStripeIds = false } = {}) {
  if (!u) return null;
  const out = {
    id: (u._id ? u._id.toString() : u.id || "").toString(),
    name: u.name || "",
    email: u.email || "",
    image: u.image || null,
    role: u.role || "customer",
    isBlocked: Boolean(u.isBlocked),
    businessName: u.businessName || "",
    restaurantDescription: u.restaurantDescription || "",
    location: u.location || "",
    phone: u.phone || "",
    subscriptionPlan: u.subscriptionPlan || "free",
    subscriptionStatus: u.subscriptionStatus || "none",
    subscriptionExpiresAt: u.subscriptionExpiresAt || null,
    createdAt: u.createdAt || null,
    updatedAt: u.updatedAt || null,
    premium: isPremiumUser(u),
  };
  if (includeStripeIds) {
    out.stripeCustomerId = u.stripeCustomerId || null;
    out.stripeSubscriptionId = u.stripeSubscriptionId || null;
  }
  return out;
}

async function findUserById(db, id) {
  if (!id) return null;
  const users = db.collection("user");
  if (isValidId(id)) {
    const byObjectId = await users.findOne({ _id: toObjectId(id) });
    if (byObjectId) return byObjectId;
  }
  return users.findOne({ id: String(id) });
}

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

module.exports = {
  CATEGORIES,
  FREE_ACTIVE_LIMIT,
  ApiError,
  asyncHandler,
  isValidId,
  toObjectId,
  pagination,
  activeItemFilter,
  countActiveItems,
  isPremiumUser,
  assertCanActivate,
  serializeUser,
  findUserById,
  escapeRegex,
};
