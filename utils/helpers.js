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

// Premium is a lifetime one-time purchase stored as a boolean on the
// Better Auth user document. It is set ONLY by the backend verify-payment
// flow after independently confirming a paid Stripe Checkout Session.
function isPremiumUser(user) {
  return Boolean(user && user.premium === true);
}

function requirePremiumVendor(user) {
  if (!isPremiumUser(user)) {
    throw new ApiError(
      403,
      "Premium is required to create products. Upgrade once to unlock product creation.",
      { code: "PREMIUM_REQUIRED", upgradeRequired: true }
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
    premium: Boolean(u.premium),
    premiumActivatedAt: u.premiumActivatedAt || null,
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
  requirePremiumVendor,
  serializeUser,
  findUserById,
  escapeRegex,
};
