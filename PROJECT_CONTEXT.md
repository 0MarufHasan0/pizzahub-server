# PizzaHub — Project Context (Assignment 9 · Category 009)

This document describes the **actual implemented** system (not planned features).

## Overview

PizzaHub is a food ordering & delivery marketplace with three roles
(`customer`, `vendor`, `admin`). Customers browse approved dishes, place
delivery orders (no online food payment) and track/cancel them. Vendors manage
a restaurant profile, menu items (admin-approved, ImgBB images) and incoming
orders. Free vendors are limited to 3 active items; Premium vendors (Stripe
subscription, webhook-activated) are unlimited and featured. Admins manage
users, approvals, orders and transactions.

Two sibling repositories (no global installs anywhere):

- `pizzahub-client/` — Next.js 16 frontend (this repo)
- `pizzahub-server/` — Express 5 API + Better Auth + MongoDB + Stripe + ImgBB

## Folder structure

Client: `src/app` (public pages + `dashboard/{customer,vendor,admin}`),
`src/components` (`ui/` shadcn-style primitives, layout, cards, guards, forms),
`src/lib` (`auth-client`, `api` JWT-aware fetch helper, `constants`, `utils`),
`src/app/globals.css` (Tailwind v4 theme, dark variant).
Server: `index.js`, `config/{db,auth}.js`, `middleware/auth.js`,
`routes/{users,vendors,menuItems,orders,admin,dashboard,stripe,upload}.js`,
`services/subscription.js`, `utils/helpers.js`, `scripts/{seed,integration-test}.js`.

## Stack

Client: Next.js 16.5.1 App Router, React 19, JavaScript, Tailwind CSS 4,
shadcn-style components (Radix), lucide-react, framer-motion, next-themes,
react-hook-form + zod, react-toastify, better-auth client.
Server: Node 24, Express 5.3, mongodb driver 7.10, better-auth 1.7.30
(mongodb adapter, JWT + bearer plugins), Stripe SDK, Multer, CORS, dotenv.

## Database design (MongoDB, db `pizzahub` by default)

Better Auth collections: `user` (name, email, image, role, isBlocked,
businessName, restaurantDescription, location, phone, subscriptionPlan,
subscriptionStatus, subscriptionExpiresAt, stripeCustomerId,
stripeSubscriptionId), `session`, `account`, `verification`, `jwks`.
Business: `menuItems` (vendorId, itemName, category [exact six], description,
price, location, images[], status pending/approved/rejected/inactive,
isAvailable, isFeatured), `orders` (itemId, vendorId, customerId, item/vendor
snapshots, deliveryDate, deliveryAddress, message, status
pending/accepted/rejected/cancelled, statusHistory[]),
`transactions` (vendorId, Stripe ids, priceId, amount, currency, plan,
status; unique stripeEventId), `stripeEvents` (unique event id, idempotency).

## Authentication architecture

Single Better Auth system hosted by Express at `/api/auth` (MongoDB adapter):
email/password (min 6 chars, upper+lower enforced in UI and server min length),
Google OAuth when env is configured, JWT plugin (`/api/auth/token` issues
Bearer JWTs for API calls). `databaseHooks` sanitize sign-up (only
customer/vendor; admin promotion is manual in MongoDB) and strip protected
fields on update. Express `verifyToken` verifies JWT via
`auth.api.verifyJWT` (or falls back to the session cookie), then loads the
trusted user from MongoDB: 401 unauthenticated, 403 blocked/wrong role.

## API endpoints

Health `GET /api/health`. Users: `GET /api/users/me`, `PATCH /api/users/profile`,
admin `GET /api/users` (search/role/pagination), `GET /api/users/:id`,
`PATCH /api/users/:id/block|unblock`. Vendors: `GET|POST|PATCH /api/vendors/profile`,
`GET /api/vendors/my-menu-items`, admin `GET /api/vendors`, `GET /api/vendors/:id`.
Menu: public `GET /api/menu-items` (search/category/location/minPrice/maxPrice/
sort/page/limit/featured) + `GET /api/menu-items/:id`; vendor
`POST|PATCH|DELETE /api/menu-items`, `GET /api/menu-items/my`.
Admin: `GET /api/admin/menu-items(+/pending)`, `PATCH /api/admin/menu-items/:id/approve|reject|status`,
`DELETE /api/admin/menu-items/:id`, `GET /api/admin/orders|transactions|vendors|customers|settings`.
Orders: `POST /api/orders`, `GET /api/orders/my-orders|vendor-orders|admin|:id`,
`PATCH /api/orders/:id/cancel|accept|reject`.
Stripe: `POST /api/stripe/create-checkout-session`, `POST /api/stripe/webhook`
(raw body), `GET /api/stripe/subscription|transactions`.
Upload: `POST /api/upload/image` (ImgBB, server key).
Dashboards: `GET /api/dashboard/customer|vendor|admin` (real aggregations).

## Stripe subscription flow

Vendor requests checkout → Express creates a subscription Checkout Session
price from `STRIPE_PRICE_ID` (verified recurring monthly $10 price in test
mode; a one-time payment-mode price supplied during setup was inspected and
deliberately not used) → local webhook delivery via Stripe CLI is verified
(`npm run stripe:listen`, explicit six events, `STRIPE_API_KEY` env flow;
the printed `whsec_…` changes per session and must be set as
`STRIPE_WEBHOOK_SECRET`, then the API restarted) →
Stripe redirects to `/payment/success` or `/payment/cancel` → Stripe calls
`POST /api/stripe/webhook` (signature verified against raw body) → event IDs
deduped in `stripeEvents` → subscription re-read from Stripe, verified
(price/vendor/status), user record synced (Premium only while
active/trialing, or past_due until paid-through date), transaction upserted.
Frontend success page polls the server subscription endpoint; it never
activates Premium itself. Without Stripe keys the endpoint returns 503.

## Image upload flow

Browser → `POST /api/upload/image` (authenticated, Multer: image MIME, ≤5 MB)
→ Express forwards to ImgBB with server-only `IMGBB_API_KEY` → returns hosted
URL → menu/profile forms save that URL. Without the key the endpoint returns 503.

## Order workflow

Customer orders an approved+available item → server re-reads item/price from
MongoDB (frontend price ignored), guards duplicates (same customer/item/day,
pending/accepted → 409), stores snapshots + `statusHistory[pending]` →
vendor accepts/rejects (pending-only) or customer cancels (pending-only) →
every transition appends to `statusHistory`, rendered as the order timeline
in dashboards. Statuses: `pending | accepted | rejected | cancelled`.

## Deployment configuration

Frontend → Vercel (`NEXT_PUBLIC_API_URL`, publishable Stripe key optional).
Backend → any Node host with `MONGODB_URI` (Atlas), `BETTER_AUTH_SECRET/URL`,
Google/Stripe/ImgBB env vars, `CLIENT_URL` = frontend origin(s). Stripe
production webhook → `https://<api>/api/stripe/webhook` (six subscription
events). Google redirect → `https://<api>/api/auth/callback/google`.
Local dev without `MONGODB_URI` uses in-memory MongoDB (data lost on restart);
with Atlas configured, seed a running server via
`SEED_BASE_URL=http://localhost:5000 npm run seed`. Local Stripe webhooks:
Stripe CLI (winget `Stripe.StripeCli`) + `npm run stripe:listen` in
`pizzahub-server` with `STRIPE_API_KEY` set in the shell (see server README).

## Verification performed

Server integration suite (`npm test`, 33 checks: auth sanitization, JWT 401/200,
role 403, approval + free-limit, search/sort/price filters, order price trust,
duplicate 409, accept/cancel rules, unconfigured Stripe/ImgBB 503, dashboards).
Client `npm run lint` (0 errors) and `npm run build` (29 routes) succeed, and a
production-client smoke test passes homepage/browse/auth/detail rendering.
Stripe (test mode): Price ID verified active/recurring via the Stripe API,
real Checkout Session creation verified through the Express endpoint, and
the webhook handler verified with correctly-signed simulated events
(activation, dedupe, tamper rejection, deletion→Free) including a signed
event using the secret issued by a real local `stripe listen` session;
`stripe trigger` forwarding to the local API also verified. MongoDB Atlas:
connected and verified (ping, collections, persisted sign-up; test user
cleaned up). ImgBB: verified end-to-end through `POST /api/upload/image`
(201, `i.ibb.co` URL). Google: generated accounts.google.com URL verified
to carry the configured client_id (callback
`http://localhost:5000/api/auth/callback/google`). Still requiring the
owner: per-environment `whsec_…` + one paid test-card checkout, Google
Console redirect registration + browser flow, GitHub remotes/push, and
production deployment — see server README ("Remaining manual configuration").
