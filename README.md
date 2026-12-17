# PizzaHub — Server

Express API for the marketplace: Better Auth (MongoDB adapter, email/password
+ Google, JWT plugin), role-based authorization (`user|vendor|admin`),
premium-gated product management with admin approval, quantity orders with a
full lifecycle, **Premium subscription via Stripe Checkout, activated and
maintained only by signature-verified webhooks**, and ImgBB uploads. The Next.js client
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
                    stripe (checkout + webhook), upload
scripts/            seed.js (demo data) · integration-test.js (npm test)
```

## Project structure

```
pizzahub-server/
├── index.js                  # Entry point: DB -> Better Auth -> routers -> listen (or Vercel handler)
├── vercel.json               # Vercel function config (maxDuration 60)
├── package.json              # Scripts: dev · start · seed · test · stripe:listen · check
├── .env.example              # All env var names with safe placeholders
├── README.md                 # This file
├── PROJECT_CONTEXT.md        # Full architecture documentation
├── config/
│   ├── db.js                 # Single cached MongoClient + indexes (shared by Auth + APIs)
│   └── auth.js               # Better Auth factory (roles, premium fields, Google, JWT plugin)
├── middleware/
│   └── auth.js               # verifyToken · verifyRole · verifyAdmin
├── routes/
│   ├── users.js              # /api/users — profile, admin user list/block
│   ├── vendors.js            # /api/vendors — restaurant profile, my-menu-items
│   ├── menuItems.js          # /api/menu-items — public catalogue + vendor CRUD, categories
│   ├── orders.js             # /api/orders — quantity orders, accept/cancel/complete
│   ├── admin.js              # /api/admin — approvals, orders, transactions (verifyAdmin)
│   ├── dashboard.js          # /api/dashboard/user|vendor|admin — statistics + chart series
│   ├── stripe.js             # /api/stripe — subscription Checkout + verified webhook
│   └── upload.js             # /api/upload — ImgBB upload (+ database fallback serving)
├── services/
│   └── subscription.js       # Stripe subscription -> user document sync (webhook-driven)
├── utils/
│   └── helpers.js            # ApiError, pagination, premium + free-plan limit logic
└── scripts/
    ├── seed.js               # Demo admin/vendor/customer + 8 products + 1 order
    └── integration-test.js   # npm test — 48-check suite on in-memory MongoDB (port 5055)
```

Data flow: Next.js client (sibling repo) → HTTP + session cookie/JWT → this Express
server → MongoDB Atlas. Better Auth is mounted at `/api/auth` on this same server;
there are no Next.js API routes anywhere.

## Key flows

### Premium subscription via verified webhooks

`POST /api/stripe/create-checkout-session` (vendor only; identity/email from
the authenticated session — body-supplied userId/email are ignored, so
nobody can create a session for another vendor; `mode:"subscription"`,
recurring Price ID from `STRIPE_PRICE_ID`, quantity 1, `customer_email`
prefilled, metadata + `subscription_data` metadata + `client_reference_id` =
user id; already-Premium vendors refused) → browser returns to
`/payment/success?session_id=…` (trusted for nothing — the page only polls
`premium-status`) → Stripe delivers events to `POST /api/stripe/webhook`
(raw body mounted before `express.json()`; signature verified with
`STRIPE_WEBHOOK_SECRET`; event IDs deduped in `stripeEvents`). Handled
events: `checkout.session.completed` (subscription re-retrieved + Price ID
checked), `customer.subscription.created|updated|deleted`, `invoice.paid`,
`invoice.payment_failed`. Sync writes plan/status/expiry onto the Better
Auth user document and upserts transactions by event ID — active/trialing
(or past_due/canceled within the paid-through date) = Premium; deleted or
expired = Free again. Secret keys and Stripe customer/subscription IDs
never reach API responses.

Local webhook testing: install Stripe CLI (`winget install --id
Stripe.StripeCli -e --source winget`), set `STRIPE_API_KEY` in your shell,
run `npm run stripe:listen`, copy the printed `whsec_…` into server `.env`
as `STRIPE_WEBHOOK_SECRET`, restart the API, then pay with test card
`4242 4242 4242 4242`. Production: create a dashboard webhook endpoint for
`<API_URL>/api/stripe/webhook` subscribed to the six events above.

> Price note: the configured `STRIPE_PRICE_ID` is verified via the Stripe
> API (active, recurring monthly, $10 USD). Always verify a price’s `type`
> before configuring it — one-time prices cannot be used for subscriptions.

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
`POST /api/stripe/create-checkout-session`, `POST /api/stripe/webhook`
(raw body), `GET /api/stripe/premium-status`, `GET /api/stripe/transactions` ·
Upload `POST /api/upload/image` · Dashboards `GET /api/dashboard/user|vendor|admin`
(alias `/customer`) · `GET /api/health`.

Collections: Better Auth’s + `menuItems`, `orders`, `transactions`
(unique `stripeEventId`), `stripeEvents` (webhook idempotency).

## Install & run locally

**Prerequisites:** Node.js 24+ and npm. MongoDB Atlas is recommended (free cluster
works); without `MONGODB_URI` the server falls back to in-memory MongoDB for quick
local trials (data lost on restart — never used in production).

```bash
# 1) Get the code and install dependencies LOCALLY (into node_modules/)
git clone https://github.com/0MarufHasan0/pizzahub-server.git
cd pizzahub-server
npm install

# 2) Create your local env file (never commit .env)
cp .env.example .env        # Windows PowerShell: Copy-Item .env.example .env
```

Fill `.env` with at least these values:

```env
PORT=5000
NODE_ENV=development
MONGODB_URI=mongodb+srv://<username>:<password>@<cluster>.mongodb.net/?retryWrites=true&w=majority
DB_NAME=pizzahub
BETTER_AUTH_URL=http://localhost:5000
CLIENT_URL=http://localhost:3000
```

- Generate `BETTER_AUTH_SECRET` with:
  `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
  and paste the output as its value.
- Atlas: Database → Connect → Drivers gives the URI above. In
  **Network Access**, allow your current IP (or `0.0.0.0/0` for quick dev) or
  connections will time out. Type values manually if possible — a trailing
  newline in `DB_NAME` silently creates a different database.
- Optional integrations (only needed for those features): `GOOGLE_CLIENT_ID/SECRET`
  (Google login; callback `<your-server-url>/api/auth/callback/google`),
  `STRIPE_SECRET_KEY` + recurring `STRIPE_PRICE_ID` (Premium),
  `STRIPE_WEBHOOK_SECRET` (see webhook testing below), `IMGBB_API_KEY` (uploads).

```bash
# 3) Run the API
npm run dev                 # -> http://localhost:5000
curl http://localhost:5000/api/health   # -> {"success":true,"status":"ok"}

# 4) Optional: demo data, tests, webhook listening
npm run seed                # demo accounts + 8 approved products + 1 order
npm test                    # 48-check integration suite (in-memory Mongo, port 5055)
npm run stripe:listen       # local Stripe webhook forwarding (see below)
```

Useful scripts: `dev` (local server), `start` (production-style node),
`seed`, `test`, `stripe:listen`, `check` (syntax-check all server files).

**Seeding modes:** plain `npm run seed` boots its own in-process server — with no
`MONGODB_URI` the data is ephemeral. For persistent demo data against a running
Atlas-backed API use `SEED_BASE_URL=http://localhost:5000 npm run seed`
(PowerShell: `$env:SEED_BASE_URL="http://localhost:5000"; npm run seed`) while
`npm run dev` is running. Demo logins are documented in the seed output and
must be changed/removed before any production use.

**Local Stripe webhooks:** set `STRIPE_API_KEY` in your shell to your test secret,
run `npm run stripe:listen`, copy the printed `whsec_…` into `.env` as
`STRIPE_WEBHOOK_SECRET`, restart the API, then pay with test card
`4242 4242 4242 4242` — Premium activates from the forwarded webhook events.
Without `MONGODB_URI`, dev uses in-memory MongoDB (data lost on restart);
production requires `MONGODB_URI`.

**Run the full app locally:** start this server (`npm run dev`) and the sibling
client repo (`npm run dev -- -p 3001`), then open http://localhost:3001.

## Environment variables

See `.env.example`: `PORT, NODE_ENV, MONGODB_URI, DB_NAME, BETTER_AUTH_SECRET`
(generate: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`),
`BETTER_AUTH_URL, GOOGLE_CLIENT_ID/SECRET, STRIPE_SECRET_KEY,
STRIPE_WEBHOOK_SECRET, STRIPE_PRICE_ID` (**recurring** price),
`IMGBB_API_KEY, CLIENT_URL`.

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
`<api-domain>/api/auth/callback/google`. Stripe webhook endpoint:
`<api-domain>/api/stripe/webhook` (six subscription events) with its
`STRIPE_WEBHOOK_SECRET` set in the host env.

## Remaining manual setup

- Configured + verified locally: Atlas connection (ping/collections/sign-up),
  ImgBB upload through the API (201), Google `client_id` in the generated
  OAuth URL, Stripe test-mode subscription Checkout creation (mode
  subscription, email prefilled, verified recurring price), webhook logic
  (fake-boundary suite 10/10 incl. dedupe/cancel/expiry; real forged webhook
  rejected 5/5 checks), and `npm run stripe:listen` forwarding verified.
- Still yours: (1) set a real `STRIPE_WEBHOOK_SECRET` per environment
  (locally via `npm run stripe:listen`; production via dashboard endpoint)
  and run one **paid browser checkout** with test card
  `4242 4242 4242 4242` to observe live activation end-to-end; (2) register
  Google redirect URI `http://localhost:5000/api/auth/callback/google` + JS
  origin `http://localhost:3000` in Google Cloud Console (plus production
  equivalents) and test consent; (3) GitHub remotes/push + deployment;
  (4) rotate secrets shared in chat (Atlas password, ImgBB key, Stripe test
  secret) and use fresh production values in hosting env vars.
