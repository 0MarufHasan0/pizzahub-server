// ============================================================
//  Routes: Stripe — subscription Checkout + VERIFIED WEBHOOKS
//  POST /api/stripe/create-checkout-session -> [vendor] Checkout তৈরি
//  POST /api/stripe/webhook                 -> Stripe events (raw body)
//  GET  /api/stripe/premium-status          -> [vendor] subscription status
//  GET  /api/stripe/transactions            -> [vendor] payment history
// ------------------------------------------------------------
//  Security model (do not weaken):
//  - Premium is activated ONLY by a signature-verified webhook event.
//    The browser success redirect alone NEVER activates Premium — the
//    success page only polls premium-status until the webhook lands.
//  - Checkout sessions are created ONLY for the authenticated vendor
//    (identity/email come from the server session, never the request
//    body), so nobody can create a session for another vendor.
//  - STRIPE_SECRET_KEY / STRIPE_WEBHOOK_SECRET never leave the server;
//    API responses never include Stripe customer/subscription IDs.
//  - Webhook processing is idempotent per Stripe event ID, safe to
//    replay (Stripe may deliver the same event more than once).
//  - Cancellation/expiration: subscription.updated/deleted events keep
//    Premium until the paid-through date, then return the vendor to Free.
// ============================================================
const express = require("express");
const Stripe = require("stripe");
const { ApiError, asyncHandler, serializeUser, isPremiumUser } = require("../utils/helpers");
const { syncSubscription, upsertTransaction, subscriptionPrice } = require("../services/subscription");

function getStripe() {
  const key = process.env.STRIPE_SECRET_KEY?.trim();
  if (!key) return null;
  return new Stripe(key);
}

function getPriceId() {
  // Trim defensively: dashboard pastes can carry a trailing newline,
  // which makes Stripe report "No such price: 'price_...\\n'".
  return process.env.STRIPE_PRICE_ID?.trim() || null;
}

function getClientUrl() {
  return (process.env.CLIENT_URL || "http://localhost:3000").replace(/\/$/, "");
}

// Never expose Stripe customer/subscription identifiers to the client.
function publicPayment(tx) {
  return {
    id: tx._id ? tx._id.toString() : tx.stripeEventId,
    amount: tx.amount,
    currency: tx.currency,
    status: tx.status,
    plan: tx.plan,
    stripeSessionId: tx.stripeSessionId || null,
    createdAt: tx.createdAt,
    verifiedAt: tx.verifiedAt || tx.updatedAt || null,
  };
}

function createStripeRouter(ctx) {
  const { db, verifyToken, verifyRole } = ctx;
  const router = express.Router();

  // POST /api/stripe/create-checkout-session (authenticated vendor only)
  router.post(
    "/create-checkout-session",
    verifyToken,
    verifyRole("vendor"),
    asyncHandler(async (req, res) => {
      const stripe = getStripe();
      if (!stripe) throw new ApiError(503, "Stripe is not configured on the server (STRIPE_SECRET_KEY missing)");
      const priceId = getPriceId();
      if (!priceId) throw new ApiError(503, "Premium price is not configured (STRIPE_PRICE_ID missing)");

      if (isPremiumUser(req.user)) {
        throw new ApiError(400, "You already have an active Premium subscription");
      }

      const clientUrl = getClientUrl();
      const vendorId = req.userId;
      const params = {
        mode: "subscription",
        line_items: [{ price: priceId, quantity: 1 }],
        client_reference_id: vendorId,
        metadata: { userId: vendorId, vendorId, email: req.user.email || "", purpose: "premium_subscription" },
        subscription_data: { metadata: { userId: vendorId, vendorId, purpose: "premium_subscription" } },
        success_url: `${clientUrl}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${clientUrl}/payment/cancel`,
      };
      if (req.user.stripeCustomerId) {
        params.customer = req.user.stripeCustomerId;
      } else if (req.user.email) {
        params.customer_email = req.user.email;
      }

      const session = await stripe.checkout.sessions.create(params);
      res.json({ success: true, url: session.url, sessionId: session.id });
    })
  );

  // GET /api/stripe/premium-status (vendor's own status — server truth,
  // driven by webhook-synced fields, never by frontend state)
  router.get(
    "/premium-status",
    verifyToken,
    verifyRole("vendor"),
    asyncHandler(async (req, res) => {
      const payments = await db
        .collection("transactions")
        .find({ userId: req.userId })
        .sort({ createdAt: -1 })
        .limit(100)
        .toArray();
      res.json({
        success: true,
        premium: isPremiumUser(req.user),
        premiumActivatedAt: req.user.premiumActivatedAt || null,
        subscription: {
          subscriptionPlan: req.user.subscriptionPlan || "free",
          subscriptionStatus: req.user.subscriptionStatus || "none",
          subscriptionExpiresAt: req.user.subscriptionExpiresAt || null,
        },
        payments: payments.map(publicPayment),
      });
    })
  );

  // GET /api/stripe/transactions (vendor's own payment records)
  router.get(
    "/transactions",
    verifyToken,
    verifyRole("vendor"),
    asyncHandler(async (req, res) => {
      const payments = await db
        .collection("transactions")
        .find({ userId: req.userId })
        .sort({ createdAt: -1 })
        .limit(100)
        .toArray();
      const safe = payments.map(publicPayment);
      res.json({ success: true, transactions: safe, payments: safe });
    })
  );

  // Back-compatible alias returning the current user summary (no Stripe IDs).
  router.get(
    "/subscription",
    verifyToken,
    verifyRole("vendor"),
    asyncHandler(async (req, res) => {
      res.json({ success: true, premium: isPremiumUser(req.user), user: serializeUser(req.user) });
    })
  );

  // POST /api/stripe/webhook — mounted in index.js with express.raw()
  // BEFORE express.json(), so signature verification uses the raw body.
  async function webhookHandler(req, res) {
    const stripe = getStripe();
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET?.trim();
    if (!stripe || !webhookSecret) {
      return res.status(503).json({ error: "Stripe webhook is not configured" });
    }
    const signature = req.headers["stripe-signature"];
    if (!signature) return res.status(400).json({ error: "Missing stripe-signature header" });

    let event;
    try {
      event = stripe.webhooks.constructEvent(req.body, signature, webhookSecret);
    } catch (err) {
      return res.status(400).json({ error: `Invalid signature: ${err.message}` });
    }

    // Idempotency: each Stripe event ID is processed exactly once.
    try {
      await db.collection("stripeEvents").insertOne({
        stripeEventId: event.id,
        type: event.type,
        processedAt: new Date(),
      });
    } catch (err) {
      if (err.code === 11000) return res.json({ received: true, duplicate: true });
      throw err;
    }

    try {
      await handleEvent(stripe, event);
    } catch (err) {
      console.error(`[stripe] Failed handling ${event.type}:`, err.message);
      await db.collection("stripeEvents").deleteOne({ stripeEventId: event.id }).catch(() => {});
      return res.status(500).json({ error: "Webhook processing failed" });
    }

    res.json({ received: true });
  }

  async function handleEvent(stripe, event) {
    const obj = event.data.object || {};
    switch (event.type) {
      case "checkout.session.completed": {
        if (obj.mode !== "subscription" || !obj.subscription) return;
        const vendorId =
          obj.metadata?.vendorId || obj.metadata?.userId || obj.client_reference_id ||
          obj.subscription_data?.metadata?.vendorId || obj.subscription_data?.metadata?.userId;
        const sub = await stripe.subscriptions.retrieve(obj.subscription);
        const expectedPriceId = getPriceId();
        const { priceId } = subscriptionPrice(sub);
        if (expectedPriceId && priceId && priceId !== expectedPriceId) {
          console.error(`[stripe] Checkout ${obj.id} price mismatch: ${priceId} != ${expectedPriceId}`);
          return;
        }
        await syncSubscription(db, { userId: vendorId, customerId: obj.customer }, sub, {
          stripeEventId: event.id,
          stripeSessionId: obj.id,
          amount: obj.amount_total != null ? obj.amount_total / 100 : null,
          currency: obj.currency || "usd",
          status: sub.status,
        });
        break;
      }
      case "customer.subscription.created":
      case "customer.subscription.updated":
      case "customer.subscription.deleted": {
        await syncSubscription(
          db,
          { userId: obj.metadata?.userId || obj.metadata?.vendorId, customerId: obj.customer },
          obj,
          { stripeEventId: event.id, status: obj.status }
        );
        break;
      }
      case "invoice.paid": {
        const subId =
          obj.subscription ||
          obj.parent?.subscription_details?.subscription ||
          obj.lines?.data?.[0]?.parent?.subscription_details?.subscription;
        if (!subId) return;
        const sub = await stripe.subscriptions.retrieve(subId);
        await syncSubscription(db, { userId: sub.metadata?.userId || sub.metadata?.vendorId, customerId: obj.customer || sub.customer }, sub, {
          stripeEventId: event.id,
          amount: obj.amount_paid != null ? obj.amount_paid / 100 : null,
          currency: obj.currency || "usd",
          status: "paid",
        });
        break;
      }
      case "invoice.payment_failed": {
        const subId =
          obj.subscription ||
          obj.parent?.subscription_details?.subscription ||
          obj.lines?.data?.[0]?.parent?.subscription_details?.subscription;
        if (subId) {
          const sub = await stripe.subscriptions.retrieve(subId);
          await syncSubscription(db, { userId: sub.metadata?.userId || sub.metadata?.vendorId, customerId: obj.customer || sub.customer }, sub, {
            stripeEventId: event.id,
            amount: obj.amount_due != null ? obj.amount_due / 100 : null,
            currency: obj.currency || "usd",
            status: "payment_failed",
          });
        } else if (obj.customer) {
          const vendor = await db.collection("user").findOne({ stripeCustomerId: obj.customer });
          if (vendor) {
            await upsertTransaction(db, {
              userId: vendor._id.toString(),
              vendorId: vendor._id.toString(),
              userEmail: vendor.email || "",
              email: vendor.email || "",
              stripeCustomerId: obj.customer,
              stripeSubscriptionId: null,
              stripeSessionId: null,
              stripeEventId: event.id,
              priceId: getPriceId(),
              amount: obj.amount_due != null ? obj.amount_due / 100 : null,
              currency: obj.currency || "usd",
              plan: "premium_subscription",
              status: "payment_failed",
              verifiedAt: new Date(),
            });
          }
        }
        break;
      }
      default:
        break;
    }
  }

  return { router, webhookHandler };
}

module.exports = { createStripeRouter, getStripe };
