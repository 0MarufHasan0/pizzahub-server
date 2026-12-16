const { findUserById } = require("../utils/helpers");

// Subscription <-> local user sync, driven ONLY by verified Stripe
// webhook events (the caller verifies the signature and dedupes event IDs
// before invoking syncSubscription).

function subscriptionPeriodEnd(sub) {
  const seconds = sub.current_period_end ?? sub.items?.data?.[0]?.current_period_end ?? null;
  return seconds ? new Date(seconds * 1000) : null;
}

function subscriptionPrice(sub) {
  const price = sub.items?.data?.[0]?.price;
  if (!price) return { amount: null, currency: "usd", priceId: null };
  return {
    amount: price.unit_amount != null ? price.unit_amount / 100 : null,
    currency: price.currency || "usd",
    priceId: price.id || null,
  };
}

// Map a verified Stripe subscription to the local plan.
// past_due / canceled keep Premium only until the paid-through date;
// deleted/expired/unpaid subscriptions return the vendor to Free.
function mapSubscription(sub) {
  const status = sub.status || "incomplete";
  const expiresAt = subscriptionPeriodEnd(sub);
  const now = new Date();
  let plan = "free";
  if (["active", "trialing"].includes(status)) plan = "premium";
  else if (["past_due", "canceled"].includes(status) && expiresAt && expiresAt > now) plan = "premium";
  return { plan, status, expiresAt };
}

async function findVendorByStripeIds(db, { userId, customerId, subscriptionId }) {
  const users = db.collection("user");
  const byId = userId ? await findUserById(db, userId) : null;
  if (byId) return byId;
  const or = [];
  if (subscriptionId) or.push({ stripeSubscriptionId: subscriptionId });
  if (customerId) or.push({ stripeCustomerId: customerId });
  if (userId) or.push({ _id: userId });
  if (!or.length) return null;
  return users.findOne({ $or: or });
}

async function upsertTransaction(db, tx) {
  const now = new Date();
  const record = { ...tx };
  // Sparse unique index on stripeSessionId: omit the field entirely when
  // absent — an explicit null would collide across different events.
  if (record.stripeSessionId == null) delete record.stripeSessionId;
  await db.collection("transactions").updateOne(
    { stripeEventId: tx.stripeEventId },
    { $set: { ...record, updatedAt: now }, $setOnInsert: { createdAt: now } },
    { upsert: true }
  );
}

// Synchronize a vendor's local subscription fields from a verified Stripe
// subscription object and record the transaction. Idempotent per event:
// callers dedupe webhook event IDs before invoking this.
async function syncSubscription(db, vendorHints, sub, tx) {
  const vendor = await findVendorByStripeIds(db, {
    userId: vendorHints.userId,
    customerId: sub.customer || vendorHints.customerId,
    subscriptionId: sub.id,
  });
  if (!vendor) return null;

  const { plan, status, expiresAt } = mapSubscription(sub);
  const { amount, currency, priceId } = subscriptionPrice(sub);
  const vendorId = vendor._id.toString();
  const now = new Date();

  await db.collection("user").updateOne(
    { _id: vendor._id },
    {
      $set: {
        subscriptionPlan: plan,
        subscriptionStatus: status,
        subscriptionExpiresAt: expiresAt,
        premium: plan === "premium",
        premiumActivatedAt:
          plan === "premium" && vendor.premiumActivatedAt ? vendor.premiumActivatedAt : plan === "premium" ? now : vendor.premiumActivatedAt || null,
        stripeCustomerId: typeof sub.customer === "string" ? sub.customer : vendor.stripeCustomerId || null,
        stripeSubscriptionId: sub.id,
        updatedAt: now,
      },
    }
  );

  if (tx?.stripeEventId) {
    await upsertTransaction(db, {
      userId: vendorId,
      vendorId,
      userEmail: vendor.email || "",
      email: vendor.email || "",
      stripeCustomerId: typeof sub.customer === "string" ? sub.customer : null,
      stripeSubscriptionId: sub.id,
      stripeSessionId: tx.stripeSessionId || null,
      stripeEventId: tx.stripeEventId,
      priceId: tx.priceId || priceId,
      amount: tx.amount != null ? tx.amount : amount,
      currency: tx.currency || currency,
      plan: "premium_subscription",
      status: tx.status || status,
      verifiedAt: now,
    });
  }
  return vendor;
}

module.exports = {
  mapSubscription,
  subscriptionPeriodEnd,
  subscriptionPrice,
  findVendorByStripeIds,
  upsertTransaction,
  syncSubscription,
};
