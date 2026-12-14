const express = require("express");
const Stripe = require("stripe");
const { ApiError, asyncHandler, serializeUser, isPremiumUser } = require("../utils/helpers");
const { syncSubscription, upsertTransaction, subscriptionPrice } = require("../services/subscription");

function getStripe() {
  if (!process.env.STRIPE_SECRET_KEY) return null;
  return new Stripe(process.env.STRIPE_SECRET_KEY);
}

function getClientUrl() {
  return (process.env.CLIENT_URL || "http://localhost:3000").replace(/\/$/, "");
}

function createStripeRouter(ctx) {
  const { db, verifyToken, verifyRole } = ctx;
  const router = express.Router();

  // POST /api/stripe/create-checkout-session (vendor only)
  router.post(
    "/create-checkout-session",
    verifyToken,
    verifyRole("vendor"),
    asyncHandler(async (req, res) => {
      const stripe = getStripe();
      if (!stripe) throw new ApiError(503, "Stripe is not configured on the server (STRIPE_SECRET_KEY missing)");
      const priceId = process.env.STRIPE_PRICE_ID;
      if (!priceId) throw new ApiError(503, "Premium price is not configured (STRIPE_PRICE_ID missing)");

      const vendor = req.user;
      if (isPremiumUser(vendor)) {
        throw new ApiError(400, "You already have an active Premium subscription");
      }

      const clientUrl = getClientUrl();
      const sessionParams = {
        mode: "subscription",
        line_items: [{ price: priceId, quantity: 1 }],
        client_reference_id: req.userId,
        metadata: { vendorId: req.userId, plan: "premium" },
        subscription_data: { metadata: { vendorId: req.userId, plan: "premium" } },
        success_url: `${clientUrl}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${clientUrl}/payment/cancel`,
      };
      if (vendor.stripeCustomerId) {
        sessionParams.customer = vendor.stripeCustomerId;
      } else if (vendor.email) {
        sessionParams.customer_email = vendor.email;
      }

      const session = await stripe.checkout.sessions.create(sessionParams);
      res.json({ success: true, url: session.url, sessionId: session.id });
    })
  );

  // GET /api/stripe/subscription (vendor's own status, server truth)
  router.get(
    "/subscription",
    verifyToken,
    verifyRole("vendor"),
    asyncHandler(async (req, res) => {
      res.json({ success: true, subscription: serializeUser(req.user, { includeStripeIds: true }) });
    })
  );

  // GET /api/stripe/transactions (vendor's own payment history)
  router.get(
    "/transactions",
    verifyToken,
    verifyRole("vendor"),
    asyncHandler(async (req, res) => {
      const transactions = await db
        .collection("transactions")
        .find({ vendorId: req.userId })
        .sort({ createdAt: -1 })
        .limit(100)
        .toArray();
      res.json({ success: true, transactions });
    })
  );

  // POST /api/stripe/webhook - mounted with express.raw() in index.js,
  // BEFORE express.json(), so signature verification uses the raw body.
  async function webhookHandler(req, res) {
    const stripe = getStripe();
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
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

    // Idempotency: each Stripe event ID is processed once.
    try {
      await db.collection("stripeEvents").insertOne({
        stripeEventId: event.id,
        type: event.type,
        processedAt: new Date(),
      });
    } catch (err) {
      if (err.code === 11000) {
        return res.json({ received: true, duplicate: true });
      }
      throw err;
    }

    try {
      await handleEvent(stripe, event);
    } catch (err) {
      console.error(`[stripe] Failed handling ${event.type}:`, err.message);
      // Remove the idempotency marker so Stripe's retry can reprocess.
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
          obj.metadata?.vendorId || obj.client_reference_id || obj.subscription_data?.metadata?.vendorId;
        const sub = await stripe.subscriptions.retrieve(obj.subscription);
        const expectedPriceId = process.env.STRIPE_PRICE_ID;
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
          { userId: obj.metadata?.vendorId, customerId: obj.customer },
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
        await syncSubscription(db, { userId: sub.metadata?.vendorId, customerId: obj.customer || sub.customer }, sub, {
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
          await syncSubscription(db, { userId: sub.metadata?.vendorId, customerId: obj.customer || sub.customer }, sub, {
            stripeEventId: event.id,
            amount: obj.amount_due != null ? obj.amount_due / 100 : null,
            currency: obj.currency || "usd",
            status: "payment_failed",
          });
        } else if (obj.customer) {
          const vendor = await db.collection("user").findOne({ stripeCustomerId: obj.customer });
          if (vendor) {
            await upsertTransaction(db, {
              vendorId: vendor._id.toString(),
              stripeCustomerId: obj.customer,
              stripeSubscriptionId: null,
              stripeSessionId: null,
              stripeEventId: event.id,
              priceId: process.env.STRIPE_PRICE_ID || null,
              amount: obj.amount_due != null ? obj.amount_due / 100 : null,
              currency: obj.currency || "usd",
              plan: "premium",
              status: "payment_failed",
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
