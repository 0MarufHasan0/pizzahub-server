// ============================================================
//  Routes: Stripe (NO webhooks — verify-payment দিয়ে verification)
//  POST /api/stripe/create-checkout-session -> [vendor] Checkout তৈরি
//  POST /api/stripe/verify-payment          -> [vendor] payment verify করা
//  GET  /api/stripe/premium-status          -> [vendor] premium + payments
//  GET  /api/stripe/transactions            -> [vendor] payment history
// ============================================================
const express = require("express");
const Stripe = require("stripe");
const { ApiError, asyncHandler, serializeUser, isPremiumUser } = require("../utils/helpers");

// Stripe integration — NO webhooks anywhere in this project.
// Premium is a lifetime one-time payment:
//   1. Vendor (authenticated) asks this API to create a Checkout Session
//      (mode "payment", server-configured one-time Price ID, quantity 1,
//      customer_email prefilled from the authenticated account).
//   2. After paying on Stripe's hosted page, the browser returns with
//      ?session_id=... and calls POST /api/stripe/verify-payment.
//   3. This backend independently retrieves the Checkout Session from
//      Stripe and verifies mode, payment_status, metadata, price and
//      quantity before flipping `premium` on the Better Auth user doc.
// The frontend's success message alone never activates Premium.

function getStripe() {
  if (!process.env.STRIPE_SECRET_KEY) return null;
  return new Stripe(process.env.STRIPE_SECRET_KEY);
}

function getClientUrl() {
  return (process.env.CLIENT_URL || "http://localhost:3000").replace(/\/$/, "");
}

function stripeNotConfigured(message) {
  return new ApiError(503, message);
}

function createStripeRouter(ctx) {
  const { db, verifyToken, verifyRole } = ctx;
  const router = express.Router();
  const transactions = () => db.collection("transactions");

  // POST /api/stripe/create-checkout-session (authenticated vendor only)
  router.post(
    "/create-checkout-session",
    verifyToken,
    verifyRole("vendor"),
    asyncHandler(async (req, res) => {
      const stripe = getStripe();
      if (!stripe) throw stripeNotConfigured("Stripe is not configured on the server (STRIPE_SECRET_KEY missing)");
      const priceId = process.env.STRIPE_PRICE_ID;
      if (!priceId) throw stripeNotConfigured("Premium price is not configured (STRIPE_PRICE_ID missing)");

      if (isPremiumUser(req.user)) {
        throw new ApiError(400, "Premium is already active on your account — there is nothing more to buy");
      }

      const clientUrl = getClientUrl();
      const session = await stripe.checkout.sessions.create({
        mode: "payment",
        line_items: [{ price: priceId, quantity: 1 }],
        // Prefill the vendor's authenticated email on Stripe's page.
        customer_email: req.user.email || undefined,
        client_reference_id: req.userId,
        metadata: {
          userId: req.userId,
          email: req.user.email || "",
          purpose: "premium_lifetime",
        },
        payment_intent_data: {
          metadata: { userId: req.userId, purpose: "premium_lifetime" },
        },
        success_url: `${clientUrl}/payment/success?session_id={CHECKOUT_SESSION_ID}`,
        cancel_url: `${clientUrl}/payment/cancel`,
      });

      res.json({ success: true, url: session.url, sessionId: session.id });
    })
  );

  // POST /api/stripe/verify-payment (authenticated vendor only)
  // Independently verifies the Checkout Session with Stripe, then sets
  // premium=true on the Better Auth user document. Idempotent per session.
  router.post(
    "/verify-payment",
    verifyToken,
    verifyRole("vendor"),
    asyncHandler(async (req, res) => {
      const stripe = getStripe();
      if (!stripe) throw stripeNotConfigured("Stripe is not configured on the server (STRIPE_SECRET_KEY missing)");
      const priceId = process.env.STRIPE_PRICE_ID;
      if (!priceId) throw stripeNotConfigured("Premium price is not configured (STRIPE_PRICE_ID missing)");

      const sessionId = String(req.body?.sessionId || req.body?.session_id || "").trim();
      if (!sessionId) throw new ApiError(400, "A Checkout Session ID is required");

      // Idempotent repeat: this exact session was already verified for
      // this same user — return the existing record without duplicating.
      const existing = await transactions().findOne({ stripeSessionId: sessionId });
      if (existing) {
        if (String(existing.userId) !== req.userId) {
          throw new ApiError(403, "This payment session belongs to a different account");
        }
        return res.json({ success: true, alreadyPremium: true, premium: true, payment: existing });
      }

      // Already Premium via a *different* payment — never charge again.
      if (isPremiumUser(req.user)) {
        throw new ApiError(400, "Premium is already active on your account");
      }

      // Retrieve the real session (with line items) directly from Stripe.
      let session;
      try {
        session = await stripe.checkout.sessions.retrieve(sessionId, { expand: ["line_items"] });
      } catch {
        throw new ApiError(400, "Checkout session not found in Stripe");
      }

      const reject = (message) => { throw new ApiError(400, message); };

      if (session.mode !== "payment") reject("Checkout session is not a payment session");
      if (session.metadata?.purpose !== "premium_lifetime") reject("Checkout session was not created for Premium activation");
      if (String(session.metadata?.userId || "") !== req.userId) {
        reject("Checkout session does not belong to your account");
      }
      if (session.client_reference_id && String(session.client_reference_id) !== req.userId) {
        reject("Checkout session reference does not match your account");
      }
      if (session.payment_status !== "paid") {
        reject("Payment has not completed for this Checkout session");
      }

      // Verify the actual line items: expected Price ID, quantity exactly 1.
      let lineItems = session.line_items?.data || [];
      if (!lineItems.length) {
        const listed = await stripe.checkout.sessions.listLineItems(sessionId);
        lineItems = listed?.data || [];
      }
      const totalQuantity = lineItems.reduce((sum, li) => sum + (li.quantity || 0), 0);
      const premiumLine = lineItems.find((li) => li.price?.id === priceId);
      if (!premiumLine) reject("Checkout session does not contain the Premium product");
      if (totalQuantity !== 1 || premiumLine.quantity !== 1) reject("Checkout session quantity must be exactly 1");
      const expectedAmount = premiumLine.price?.unit_amount;
      if (expectedAmount != null && session.amount_total != null && session.amount_total !== expectedAmount) {
        reject("Checkout session amount does not match the Premium price");
      }

      const paymentIntentId =
        typeof session.payment_intent === "string"
          ? session.payment_intent
          : session.payment_intent?.id || null;

      const now = new Date();
      const paymentRecord = {
        userId: req.userId,
        vendorId: req.userId,
        userEmail: req.user.email || session.customer_details?.email || "",
        email: req.user.email || session.customer_details?.email || "",
        stripeSessionId: session.id,
        stripePaymentIntentId: paymentIntentId,
        priceId,
        amount: session.amount_total != null ? session.amount_total / 100 : expectedAmount != null ? expectedAmount / 100 : null,
        currency: session.currency || premiumLine.price?.currency || "usd",
        plan: "premium_lifetime",
        status: "paid",
        verifiedAt: now,
        createdAt: now,
        updatedAt: now,
      };

      try {
        await transactions().insertOne(paymentRecord);
      } catch (err) {
        if (err.code === 11000) {
          // Simultaneous duplicate verification won the race — idempotent.
          const winner = await transactions().findOne({ stripeSessionId: sessionId });
          if (winner && String(winner.userId) === req.userId) {
            return res.json({ success: true, alreadyPremium: true, premium: true, payment: winner });
          }
          throw new ApiError(403, "This payment session belongs to a different account");
        }
        throw err;
      }

      // Update the actual Better Auth user document (same collection the
      // auth adapter uses) — the database is the source of truth.
      await db.collection("user").updateOne(
        { _id: req.user._id },
        { $set: { premium: true, premiumActivatedAt: now, updatedAt: now } }
      );

      const inserted = await transactions().findOne({ stripeSessionId: sessionId });
      res.json({ success: true, premium: true, payment: inserted || paymentRecord });
    })
  );

  // GET /api/stripe/premium-status (vendor's own status + payment history)
  router.get(
    "/premium-status",
    verifyToken,
    verifyRole("vendor"),
    asyncHandler(async (req, res) => {
      const payments = await transactions()
        .find({ userId: req.userId })
        .sort({ createdAt: -1 })
        .limit(100)
        .toArray();
      res.json({
        success: true,
        premium: isPremiumUser(req.user),
        premiumActivatedAt: req.user.premiumActivatedAt || null,
        payments,
      });
    })
  );

  // GET /api/stripe/transactions (vendor's own payment records)
  router.get(
    "/transactions",
    verifyToken,
    verifyRole("vendor"),
    asyncHandler(async (req, res) => {
      const payments = await transactions()
        .find({ userId: req.userId })
        .sort({ createdAt: -1 })
        .limit(100)
        .toArray();
      res.json({ success: true, transactions: payments, payments });
    })
  );

  // Back-compatible alias returning the current user summary.
  router.get(
    "/subscription",
    verifyToken,
    verifyRole("vendor"),
    asyncHandler(async (req, res) => {
      res.json({ success: true, premium: isPremiumUser(req.user), user: serializeUser(req.user) });
    })
  );

  return { router };
}

module.exports = { createStripeRouter, getStripe };
