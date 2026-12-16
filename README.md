# PizzaHub — Server

Express API for the marketplace: Better Auth (MongoDB adapter, email/password
+ Google, JWT plugin), role-based authorization (`user|vendor|admin`),
premium-gated product management with admin approval, quantity orders with a
full lifecycle, **one-time lifetime Premium via Stripe Checkout +
backend verify-payment (no webhooks)**, and ImgBB uploads. The Next.js client
is the sibling repo; **no Next.js API routes exist**.

## Stack

Node.js · Express 5 · MongoDB (official driver, single cached client shared
with Better Auth) · Better Auth 1.7 · Stripe SDK · Multer · CORS · dotenv.
All dependencies installed **locally** in `pizzahub-server/node_modules`.

## Architecture

```
index.js            bootstrap: DB (cached promise) → Better Auth → routers
config/db.js        one reusable MongoClient, indexes, dev in-memory fallback
config/auth.js      Better Auth factory (roles, premium boolean, hooks, JWT)
middleware/auth.js  verifyToken (JWT via auth.api.verifyJWT, else session)
routes/             users, vendors, menuItems, orders, admin, dashboard,
                    stripe (checkout + verify-payment only), upload
scripts/            seed.js (demo data) · integration-test.js (npm test)
```

## Key flows

### Premium without webhooks

`POST /api/stripe/create-checkout-session` (vendor only; identity/email from
the authenticated session; `mode:"payment"`, one-time Price ID from
`STRIPE_PRICE_ID`, quantity 1, `customer_email` prefilled, metadata +
`client_reference_id` = user id; already-Premium vendors refused) →
browser returns to `/payment/success?session_id=…` → frontend calls
`POST /api/stripe/verify-payment` → backend retrieves the session from Stripe
(expanded line items) and verifies: metadata user matches the caller, mode is
payment, `payment_status==="paid"`, Price ID matches env, quantity exactly 1,
amount matches. Only then: insert payment record (unique `stripeSessionId`,
idempotent repeats return the existing record) and set `premium:true` +
`premiumActivatedAt` on the Better Auth user document. **There is no webhook
endpoint, listener, or webhook secret anywhere in this project.**

> Price note: the exact ID in the original brief (`price_1UmEbC2OqoijypTXMLY5eWPq`)
> was checked against the Stripe account and **does not exist** there. The
> configured `STRIPE_PRICE_ID` is the verified active one-time price
> (`price_1UmargBnGETUj8J81MvMI7A8`, $10 USD) from the supplied snippet.
> Always verify a price’s `type` via the Stripe API before configuring it.

### Product creation gate & approval

`POST /api/menu-items` requires `premium===true` on the trusted user record
(403 `PREMIUM_REQUIRED` otherwise). Categories are exactly the six PizzaHub
categories: Classic Pizzas, Vegetarian Pizzas, Meat Lovers, Specialty /
Gourmet Pizzas, Sides & Appetizers, Beverages & Desserts. New products are
`pending` (invisible publicly); admins approve or
reject; editing public fields of an approved product returns it to pending.
Public list returns only `approved && isAvailable`, with server-side
search/category/location/price-range/sort/pagination.

### Orders

Create (role `user`, quantity 1–100, server-computed `totalAmount`, snapshot
fields, duplicate active-order guard) → vendor accepts → vendor completes;
customer cancels while pending, vendor cancels while pending/accepted.
Statuses: `pending|accepted|cancelled|completed`, each transition appended
to `statusHistory` for the timeline UI.

### Auth, JWT, roles

`verifyToken` verifies Bearer JWTs with Better Auth’s JWT plugin
(`auth.api.verifyJWT`) or falls back to the session cookie, then loads the
trusted Mongo user: 401 unauthenticated, 403 blocked/wrong role. Sign-up
hooks force role ∈ {user, vendor} and `premium:false`; profile updates are
allowlisted. Admins are promoted manually in MongoDB (below).

### ImgBB

`POST /api/upload/image` (authenticated): MIME (JPG/PNG/WebP/GIF) and ≤5 MB
validation, server-side upload with `IMGBB_API_KEY`, returns hosted URL.
Used by signup/profile and product forms.

## API summary

Auth `/api/auth/*` · Users: `GET /api/users/me`, `PATCH /api/users/profile`,
admin `GET /api/users`, `GET /api/users/:id`, `PATCH /api/users/:id/block|unblock` ·
Vendors: `GET|POST|PATCH /api/vendors/profile`, `GET /api/vendors/my-menu-items`,
admin `GET /api/vendors`, `GET /api/vendors/:id` · Products: public
`GET /api/menu-items(+/:id)`, vendor `POST|PATCH|DELETE`, `GET /api/menu-items/my` ·
Admin: menu approvals/status/delete, `GET /api/admin/orders|transactions|vendors|customers|settings` ·
Orders: `POST /api/orders`, `GET /my-orders|vendor-orders|admin|:id`,
`PATCH /:id/cancel|accept|complete` · Stripe:
`POST /api/stripe/create-checkout-session`, `POST /api/stripe/verify-payment`,
`GET /api/stripe/premium-status`, `GET /api/stripe/transactions` ·
Upload `POST /api/upload/image` · Dashboards `GET /api/dashboard/user|vendor|admin`
(alias `/customer`) · `GET /api/health`.

Collections: Better Auth’s + `menuItems`, `orders`, `transactions`
(unique `stripeSessionId`).

## Install & run locally

```bash
# from pizzahub-server/
npm install
cp .env.example .env       # MONGODB_URI (Atlas), BETTER_AUTH_SECRET, etc.
npm run dev                # http://localhost:5000 (npm start in production)
npm test                   # 41-check integration suite (in-memory Mongo)
npm run seed               # demo data (own in-process server; ephemeral in memory mode)
```

Persistent seeding against a running Atlas-backed API:
`SEED_BASE_URL=http://localhost:5000 npm run seed` (PowerShell:
`$env:SEED_BASE_URL="http://localhost:5000"; npm run seed`).
Without `MONGODB_URI`, dev uses in-memory MongoDB (data lost on restart);
production requires `MONGODB_URI`.

## Environment variables

See `.env.example`: `PORT, NODE_ENV, MONGODB_URI, DB_NAME, BETTER_AUTH_SECRET`
(generate: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`),
`BETTER_AUTH_URL, GOOGLE_CLIENT_ID/SECRET, STRIPE_SECRET_KEY, STRIPE_PRICE_ID`
(**one-time** price), `IMGBB_API_KEY, CLIENT_URL`. There is deliberately no
webhook secret variable.

## Admin account setup

Register a normal account via Sign Up, then promote manually in MongoDB
(verified collection `user`, field `role`):

```js
db.getSiblingDB("pizzahub").getCollection("user").updateOne(
  { email: "you@example.com" }, { $set: { role: "admin" } }
)
```

## Deployment

Frontend → Vercel (`NEXT_PUBLIC_API_URL` = API origin). Backend → any Node
host with `MONGODB_URI`, `BETTER_AUTH_SECRET/URL`, Google/Stripe/ImgBB env,
`CLIENT_URL` = frontend origin(s). Google redirect:
`<api-domain>/api/auth/callback/google`. **No Stripe webhook endpoint needs
to be configured** — confirmation is pull-based via verify-payment.

## Remaining manual setup

- Configured + verified locally: Atlas connection (ping/collections/sign-up),
  ImgBB upload through the API (201), Google `client_id` in the generated
  OAuth URL, Stripe test-mode Checkout creation (mode payment, email
  prefilled, correct one-time price) and verify-payment logic (fake-boundary
  suite 11/11; real unpaid session correctly rejected 6/6).
- Still yours: (1) one **paid browser checkout** with test card
  `4242 4242 4242 4242` to observe live activation end-to-end; (2) register
  Google redirect URI `http://localhost:5000/api/auth/callback/google` + JS
  origin `http://localhost:3000` in Google Cloud Console (plus production
  equivalents) and test consent; (3) GitHub remotes/push + deployment;
  (4) rotate secrets shared in chat (Atlas password, ImgBB key, Stripe test
  secret) and use fresh production values in hosting env vars.
