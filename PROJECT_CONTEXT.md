# PizzaHub — Project Context

This document describes the **actual implemented** system (not planned features).

## Overview

A food marketplace for pizzas, sides, drinks and desserts with three roles: `user` (customer),
`vendor` (food seller), `admin`. Users browse approved products, order with a
quantity (no online food payment), and track orders. Vendors manage products
(admin-approved, ImgBB images) and incoming orders. **Product creation requires
lifetime Premium** — a one-time Stripe payment verified by the backend
(**no webhooks anywhere in this architecture**). Admins manage users, vendors,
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
stripePaymentIntentId, priceId, amount, currency, plan `premium_lifetime`,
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
Stripe: `POST /api/stripe/create-checkout-session`, `POST /api/stripe/verify-payment`,
`GET /api/stripe/premium-status`, `GET /api/stripe/transactions`.
Upload: `POST /api/upload/image` (ImgBB). Dashboards:
`GET /api/dashboard/user` (alias `/customer`), `/vendor`, `/admin`.

## Stripe flow — NO WEBHOOKS (by design)

1. Authenticated vendor → `POST /api/stripe/create-checkout-session` creates a
   Checkout Session: `mode:"payment"`, server-configured one-time Price ID
   (`STRIPE_PRICE_ID`), quantity 1, `customer_email` prefilled from the
   authenticated account, metadata `{userId, email, purpose:"premium_lifetime"}`,
   `client_reference_id=userId`. Already-Premium vendors are refused.
2. Stripe redirects to `/payment/success?session_id={CHECKOUT_SESSION_ID}`.
3. Browser calls `POST /api/stripe/verify-payment` with that ID. The backend
   retrieves the session (line items expanded) from Stripe and verifies:
   session exists, metadata user matches the authenticated vendor, mode is
   payment, `payment_status==="paid"`, line item Price ID matches env,
   quantity exactly 1, amount matches the price.
4. On success it inserts the payment record (unique `stripeSessionId` →
   idempotent repeats) and sets `premium:true` + `premiumActivatedAt` on the
   Better Auth user document. Any failure leaves Premium untouched.
There is intentionally **no webhook endpoint, listener, or webhook secret**.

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
(one-time), `IMGBB_API_KEY, CLIENT_URL` (see `pizzahub-server/.env.example`;
no webhook secret exists in this architecture). Client:
`NEXT_PUBLIC_API_URL, NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY`. Without
`MONGODB_URI`, local dev falls back to in-memory MongoDB (ephemeral).

## Deployment notes

Frontend → Vercel (`NEXT_PUBLIC_API_URL` = API origin); backend → any Node
host with Atlas URI + prod env (`CLIENT_URL` = frontend origin). Google
redirect: `<API_URL>/api/auth/callback/google`. **No Stripe webhook endpoint
needs to be configured in production** — payment confirmation is pull-based
via verify-payment. Seed a running Atlas-backed server with
`SEED_BASE_URL=http://localhost:5000 npm run seed`.

## Verification performed

Server integration suite (`npm test`, **41 checks**: role/premium signup
sanitization, JWT 401/200, premium gate 403, category validation, approval,
search/filter/sort, quantity server totals, order lifecycle incl. complete,
no-webhook 404, unconfigured-Stripe 503, dashboards) on in-memory Mongo.
Verify-payment logic: fake-Stripe-boundary script **11/11** (params, unpaid
rejection, activation, idempotency, cross-user/wrong-price/wrong-qty
rejection, repeat-purchase block); real Stripe test-mode: genuine Checkout
Session created through the endpoint (mode payment, email prefilled, correct
one-time price) and unpaid verification correctly rejected (**6/6**) — note
the §6-specified Price ID `price_1UmEbC2OqoijypTXMLY5eWPq` **does not exist**
in the account; the verified one-time price `price_1UmargBnGETUj8J81MvMI7A8`
configured in server `.env` is used instead. Client lint (0 errors), build
(31 routes), and production smoke test pass. Atlas + ImgBB + Google redirect
URL verified live earlier; a full paid browser checkout and Google consent
flow remain manual steps (see server README).
