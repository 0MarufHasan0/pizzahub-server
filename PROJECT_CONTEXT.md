# PizzaHub — Project Context

This document describes the **actual implemented** system (not planned features).

## Overview

A food marketplace for pizzas, sides, drinks and desserts with three roles: `user` (customer),
`vendor` (food seller), `admin`. Users browse approved products, order with a
quantity (no online food payment), and track orders. Vendors manage products
(admin-approved, ImgBB images) and incoming orders. **Product creation requires
Premium subscription** — a recurring Stripe subscription activated and
maintained only by signature-verified webhook events. Admins manage users, vendors,
approvals, orders and payment records.

Two sibling repos (all dependencies installed locally, nothing global):

- `pizzahub-client/` — Next.js 16 frontend (this repo)
- `pizzahub-server/` — existing Express 5 API + Better Auth + MongoDB + Stripe + ImgBB

## Folder structure

Client: `src/app` (home, `menu` + `menu/[id]`, alias `browse-chotpoti`,
auth, `payment/{success,cancel}`, `dashboard/{user,vendor,admin}`),
`src/components` (ui/ shadcn-style, navbar/footer, `browse-products`,
dashboard shell, forms/guards/tables), `src/lib` (auth-client, api, constants).
Server: `index.js`, `config/{db,auth}.js`, `middleware/auth.js`,
`routes/{users,vendors,menuItems,orders,admin,dashboard,stripe,upload}.js`,
`utils/helpers.js`, `scripts/{seed,integration-test}.js`.
**No Next.js API routes exist** — every business call goes to Express.

## Stack

Client: Next.js 16.5.1 App Router, React 19, JavaScript, Tailwind CSS 4
(reddish brand theme, dark variant), shadcn-style components (Radix),
lucide-react, framer-motion, next-themes, react-hook-form + zod, react-toastify,
better-auth client. Server: Node 24, Express 5.3, mongodb driver, better-auth
1.7.30 (MongoDB adapter, JWT + bearer plugins), Stripe SDK, Multer, CORS.

## Database design (MongoDB, default db `pizzahub`)

One reusable cached `MongoClient` promise is shared by Better Auth and all
API routes (`config/db.js`); it is never closed per-request (no
MongoTopologyClosedError lifecycle bug). Better Auth collections: `user`
(name, email, image, role `user|vendor|admin`, isBlocked, businessName,
restaurantDescription, location, phone, **premium Boolean default false**,
premiumActivatedAt), `session`, `account`, `verification`, `jwks`.
Business: `menuItems` (vendorId, itemName, category — one of the six PizzaHub categories: Classic Pizzas, Vegetarian Pizzas, Meat Lovers, Specialty / Gourmet Pizzas, Sides & Appetizers, Beverages & Desserts —
description, price, location, images[], status
pending/approved/rejected/inactive, isAvailable, isFeatured),
`orders` (itemId, vendorId, customerId, product snapshots, quantity,
totalAmount server-calculated, deliveryDate, deliveryAddress, message,
status `pending|accepted|cancelled|completed`, statusHistory[]),
`transactions` (userId/vendorId, userEmail, stripeSessionId UNIQUE,
stripePaymentIntentId, priceId, amount, currency, plan `premium_subscription`,
status, verifiedAt).

## Authentication & roles

Single Better Auth system on Express at `/api/auth`: email/password (min 6,
upper+lower in UI) + Google OAuth (when env configured). Sign-up offers only
User/Vendor; `databaseHooks` sanitize role to user/vendor and force
`premium:false` on create, strip role/premium/isBlocked on update — admin is
promoted manually in MongoDB (collection `user`, `$set:{role:"admin"}`).
Express `verifyToken` verifies Bearer JWTs via `auth.api.verifyJWT` (else
session cookie), loads the trusted user from MongoDB: 401 unauthenticated,
403 blocked/wrong role. The admin router additionally uses a dedicated
`verifyAdmin` middleware (same verification + live `role==="admin"` check
against the DB record, so demotions apply immediately). Google sign-up maps
new profiles to `role:"user"` via `mapProfileToUser` (re-sanitized by the
create hook regardless). Role/ownership re-checked on every endpoint.

## API endpoints (all on Express)

Auth `/api/auth/*`. Users: `GET /api/users/me`, `PATCH /api/users/profile`,
admin `GET /api/users` (search/role/pagination), `GET /api/users/:id`,
`PATCH /api/users/:id/block|unblock`. Vendors: `GET|POST|PATCH /api/vendors/profile`,
`GET /api/vendors/my-menu-items`, admin `GET /api/vendors`, `GET /api/vendors/:id`.
Products: public `GET /api/menu-items` (search/category/location/minPrice/
maxPrice/sort/page/limit/featured; approved+available only) + `GET /:id`;
vendor `POST` (Premium-gated) `PATCH` `DELETE`, `GET /my`.
Admin: `GET /api/admin/menu-items(+/pending)`,
`PATCH …/:id/approve|reject|status`, `DELETE …/:id`,
`GET /api/admin/orders|transactions|vendors|customers|settings`.
Orders: `POST /api/orders` (quantity, server totals), `GET /my-orders|vendor-orders|admin|:id`,
`PATCH /:id/cancel` (customer pending / vendor pending+accepted),
`PATCH /:id/accept`, `PATCH /:id/complete`.
Stripe: `POST /api/stripe/create-checkout-session`, `POST /api/stripe/webhook`
(raw body, signature-verified), `GET /api/stripe/premium-status`,
`GET /api/stripe/transactions`.
Upload: `POST /api/upload/image` (ImgBB). Dashboards:
`GET /api/dashboard/user` (alias `/customer`), `/vendor`, `/admin`.

## Stripe flow — subscription + verified webhooks

1. Authenticated vendor → `POST /api/stripe/create-checkout-session` creates a
   Checkout Session: `mode:"subscription"`, server-configured recurring Price
   ID (`STRIPE_PRICE_ID`), quantity 1, `customer_email` prefilled from the
   authenticated account (body-supplied userId/email are ignored, so nobody
   can create a session for another vendor), metadata
   `{userId, vendorId, purpose:"premium_subscription"}`,
   `client_reference_id=userId`. Already-Premium vendors are refused.
2. Stripe redirects to `/payment/success?session_id={CHECKOUT_SESSION_ID}`.
   The success page trusts nothing — it polls `premium-status` until the
   webhook lands (Premium is never activated from the redirect).
3. Stripe delivers events to `POST /api/stripe/webhook` (raw body mounted
   before `express.json()`). The handler verifies the signature with
   `STRIPE_WEBHOOK_SECRET`, dedupes by event ID (`stripeEvents` unique),
   and handles `checkout.session.completed` (re-retrieves the subscription,
   checks the Price ID), `customer.subscription.created|updated|deleted`,
   `invoice.paid` and `invoice.payment_failed`, syncing plan/status/expiry
   onto the user document + upserting transaction records.
4. Lifecycle: active/trialing → Premium; past_due or canceled keeps Premium
   only until the paid-through date; deleted/expired → back to Free.
   Secret keys and Stripe customer/subscription IDs never reach the client
   (`premium-status`/`transactions` responses are stripped of them).

## ImgBB flow

Browser → `POST /api/upload/image` (authenticated, Multer MIME + ≤5 MB checks)
→ Express uploads to ImgBB with server-only `IMGBB_API_KEY` → returns hosted
URL → signup (post-signup upload + profile patch), profile settings, and
product forms save that URL as the user/product image.

## Product approval & orders

New products start `pending` and stay private until an admin approves them;
editing public fields of an approved product returns it to pending.
Customers order approved+available products with a quantity; the server
recomputes price/total from MongoDB. Lifecycle: `pending → accepted →
completed`, or `→ cancelled` (customer while pending; vendor while
pending/accepted). Every transition appends to `statusHistory`, rendered as
the dashboard timeline. Dashboards share one shell with role-based nav:
User (Overview/My Orders/Profile Settings), Vendor (Overview/My Products/
Add Product/Incoming Orders/Premium Status/Profile Settings), Admin
(Overview/All Users/All Vendors/All Customers/Product Approvals/All Products/
All Orders/Payment Records/Settings).

## Environment variables

Server: `PORT, NODE_ENV, MONGODB_URI, DB_NAME, BETTER_AUTH_SECRET,
BETTER_AUTH_URL, GOOGLE_CLIENT_ID/SECRET, STRIPE_SECRET_KEY, STRIPE_PRICE_ID`
(recurring), `STRIPE_WEBHOOK_SECRET, IMGBB_API_KEY, CLIENT_URL` (see
`pizzahub-server/.env.example`). Client:
`NEXT_PUBLIC_API_URL, NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY`. Without
`MONGODB_URI`, local dev falls back to in-memory MongoDB (ephemeral).

## Deployment notes

Frontend → Vercel (`NEXT_PUBLIC_API_URL` = API origin); backend → any Node
host with Atlas URI + prod env (`CLIENT_URL` = frontend origin). Google
redirect: `<API_URL>/api/auth/callback/google`. Configure a Stripe webhook
endpoint at `<API_URL>/api/stripe/webhook` with its `whsec_…` secret in prod
(locally: `npm run stripe:listen` in `pizzahub-server`, then set the printed
secret and restart the API). Seed a running Atlas-backed server with
`SEED_BASE_URL=http://localhost:5000 npm run seed`.

## Verification performed

Server integration suite (`npm test`, **48 checks**: role/premium signup
sanitization, JWT 401/200, premium gate 403, category validation, approval,
search/filter/sort, quantity server totals, order lifecycle incl. complete,
verifyAdmin 401/403, webhook-only activation guards, dashboards) on
in-memory Mongo. Webhook logic with a fake Stripe boundary **10/10**
(session bound to caller, activation, dedupe, invalid-signature rejection,
past_due/canceled paid-through handling, expiry→Free, wrong-price checkout
rejection); real Stripe test-mode: genuine subscription Checkout Session
created through the endpoint (mode subscription, email prefilled, verified
recurring price) and a forged webhook correctly rejected (**5/5**). The
configured recurring Price ID was verified via the Stripe API (active,
monthly, $10 USD). Client lint (0 errors), build
(31 routes), and production smoke test pass. Atlas + ImgBB + Google redirect
URL verified live earlier; a full paid browser checkout and Google consent
flow remain manual steps (see server README).
