const { ObjectId } = require("mongodb");

// Marketplace categories (PizzaHub)
const CATEGORIES = [
  "Classic Pizzas",
  "Vegetarian Pizzas",
  "Meat Lovers",
  "Specialty / Gourmet Pizzas",
  "Sides & Appetizers",
  "Beverages & Desserts",
];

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

// Premium comes from a Stripe subscription, mirrored onto the Better Auth
// user document ONLY by verified webhook events. A user is premium while
// their subscription is active/trialing, or past_due/canceled but still
// within the paid-through period. The legacy lifetime `premium` boolean
// (from the previous one-time model) is also honored for old records.
function isPremiumUser(user, now = new Date()) {
  if (!user) return false;
  if (user.premium === true) return true;
  if (user.subscriptionPlan !== "premium") return false;
  const status = user.subscriptionStatus || "";
  if (["active", "trialing"].includes(status)) return true;
  if (user.subscriptionExpiresAt && new Date(user.subscriptionExpiresAt) > now) {
    return ["past_due", "canceled"].includes(status);
  }
  return false;
}

// Free plan: maximum 3 ACTIVE items (approved + available). Premium
// subscription removes the limit. Enforced on create, on availability
// toggle, and on admin approval — always server-side.
const FREE_ACTIVE_LIMIT = 3;

async function countActiveItems(db, vendorId, excludeItemId) {
  const filter = { vendorId: String(vendorId), status: "approved", isAvailable: true };
  if (excludeItemId && isValidId(excludeItemId)) {
    filter._id = { $ne: toObjectId(excludeItemId) };
  }
  return db.collection("menuItems").countDocuments(filter);
}

// Creation gate for the Free plan ("3 free posts"): pending AND approved
// items both consume a free slot, so a free vendor cannot stack up
// unlimited pending submissions. Rejected/inactive items don't count.
async function countFreePlanItems(db, vendorId) {
  return db.collection("menuItems").countDocuments({
    vendorId: String(vendorId),
    status: { $in: ["pending", "approved"] },
  });
}

async function assertCanCreate(db, vendor) {
  if (!vendor) throw new ApiError(404, "Vendor not found");
  if (isPremiumUser(vendor)) return;
  const count = await countFreePlanItems(db, vendor._id || vendor.id);
  if (count >= FREE_ACTIVE_LIMIT) {
    throw new ApiError(
      403,
      "Free plan allows a maximum of 3 menu items (pending + approved). Upgrade to Premium for unlimited items.",
      { code: "FREE_LIMIT_EXCEEDED", upgradeRequired: true, activeCount: count, limit: FREE_ACTIVE_LIMIT }
    );
  }
}

async function assertCanActivate(db, vendor, excludeItemId) {
  if (!vendor) throw new ApiError(404, "Vendor not found for this item");
  if (isPremiumUser(vendor)) return;
  const count = await countActiveItems(db, vendor._id || vendor.id, excludeItemId);
  if (count >= FREE_ACTIVE_LIMIT) {
    throw new ApiError(
      403,
      "Free plan allows a maximum of 3 active menu items. Upgrade to Premium for unlimited items.",
      { code: "FREE_LIMIT_EXCEEDED", upgradeRequired: true, activeCount: count, limit: FREE_ACTIVE_LIMIT }
    );
  }
}

function serializeUser(u) {
  if (!u) return null;
  return {
    id: (u._id ? u._id.toString() : u.id || "").toString(),
    name: u.name || "",
    email: u.email || "",
    image: u.image || null,
    role: u.role || "user",
    isBlocked: Boolean(u.isBlocked),
    businessName: u.businessName || "",
    restaurantDescription: u.restaurantDescription || "",
    location: u.location || "",
    phone: u.phone || "",
    premium: isPremiumUser(u),
    premiumActivatedAt: u.premiumActivatedAt || null,
    subscriptionPlan: u.subscriptionPlan || "free",
    subscriptionStatus: u.subscriptionStatus || "none",
    subscriptionExpiresAt: u.subscriptionExpiresAt || null,
    createdAt: u.createdAt || null,
    updatedAt: u.updatedAt || null,
  };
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
  ApiError,
  asyncHandler,
  isValidId,
  toObjectId,
  pagination,
  isPremiumUser,
  FREE_ACTIVE_LIMIT,
  countActiveItems,
  countFreePlanItems,
  assertCanActivate,
  assertCanCreate,
  serializeUser,
  findUserById,
  escapeRegex,
};
