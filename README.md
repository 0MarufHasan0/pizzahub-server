# PizzaHub — Server (Assignment 9 · Category 009)

Express API for the PizzaHub food marketplace: Better Auth (MongoDB adapter,
email/password + Google, JWT plugin), role-based authorization, vendor/menu/
order management, admin approvals, Stripe Premium subscriptions (Checkout +
verified webhooks), and ImgBB image uploads. The Next.js client is a sibling
repo (`pizzahub-client`); this server owns **all** business logic — there are
no Next.js API routes.

## Stack

Node.js · Express 5 · MongoDB (official driver) · Better Auth 1.7 · Stripe
SDK · Multer · CORS · dotenv. All dependencies are installed **locally** in
`pizzahub-server/node_modules` (no global installs).

## Architecture

```
index.js            bootstrap: DB → Better Auth → routers
                    (webhook raw-body route mounted BEFORE express.json())
config/db.js        reusable MongoClient, indexes, dev in-memory fallback
config/auth.js      Better Auth factory (roles, hooks, JWT + bearer plugins)
middleware/auth.js  verifyToken (JWT via auth.api.verifyJWT, else session)
                    + verifyRole("customer"|"vendor"|"admin")
routes/             users, vendors, menuItems, orders, admin, dashboard,
                    stripe, upload  (each endpoint: auth + role + ownership)
services/subscription.js  Stripe→local plan mapping, idempotent transactions
scripts/seed.js     demo data   ·   scripts/integration-test.js  (npm test)
```

## Key flows

### Advanced menu search (§28 docs)

`GET /api/menu-items` builds one MongoDB query from URL parameters:
`search` → case-insensitive regex over itemName/description/category/location;
`category` (must be one of the six assignment categories), `location` (regex),
`minPrice`/`maxPrice` → `$gte`/`$lte` on price; `sort` → `createdAt:-1`
(newest), `price:1` (price-asc) or `price:-1` (price-desc); `page`/`limit`
(skips/limits, default 12, max 50) with `total`/`totalPages` in the response.
Only `{status:"approved", isAvailable:true}` items are ever returned publicly.
`?featured=true` additionally ranks Premium vendors first (aggregation lookup)
for the homepage rail.

### Filters

Category is validated against the exact six categories; location matches
case-insensitively; price range combines into a single `price` clause. All
filters combine with search, sorting and pagination server-side — the client
never filters an unbounded dataset locally.

### JWT verification (§18)

`verifyToken` reads `Authorization: Bearer <jwt>` when present and verifies it
with Better Auth's JWT plugin (`auth.api.verifyJWT` — signature checked against
the plugin JWKS, issuer/expiry enforced). Otherwise it falls back to the
Better Auth session cookie (`auth.api.getSession`). Either way it then loads
the trusted user document from MongoDB by id, returning **401** for missing/
invalid/expired auth and **403** for blocked users or role failures. Frontend
role/price/subscription values are never trusted; every query re-reads MongoDB.

### Role-based authorization & ownership

`verifyRole(...)` guards each route group (vendor menu CRUD, customer orders,
admin approvals…). Ownership is checked per document (item/order `vendorId`/
`customerId` must equal the authenticated user id) before edit/delete/read —
IDOR-safe. Profile updates use an allowlist, so `role`, `isBlocked` and all
subscription/Stripe fields can never be changed by the user (also enforced by
Better Auth `databaseHooks` on create/update: public sign-up can only produce
`customer`/`vendor`; admins are promoted manually in MongoDB).

### Stripe Premium (webhook-only activation)

`POST /api/stripe/create-checkout-session` (vendor only, identity from the
session, `mode:"subscription"`, configured recurring Price ID, vendor metadata)
→ `POST /api/stripe/webhook` mounted **before** `express.json()` with
`express.raw()`, signature verified with `STRIPE_WEBHOOK_SECRET`.
Events handled: `checkout.session.completed`, `customer.subscription.created/
updated/deleted`, `invoice.paid`, `invoice.payment_failed`. Each event ID is
stored in `stripeEvents` (unique index) for idempotency; subscription state
is re-read from Stripe and mapped to Free/Premium (past-due keeps benefits
only until the paid-through date). Transactions are upserted by event id.
Premium is **never** activated from the browser success page.

### ImgBB uploads

`POST /api/upload/image` (authenticated): Multer validates MIME
(JPG/PNG/WebP/GIF) and size (≤5 MB), then uploads server-side to ImgBB with
`IMGBB_API_KEY` (never exposed to the client) and returns the hosted URL used
by menu-item and profile forms.

### Free-plan limit

"Active" = `approved && isAvailable` everywhere. Free vendors are blocked
(HTTP 403 `FREE_LIMIT_EXCEEDED`) from creating/toggling/being approved beyond
3 active items; the check runs on create, availability toggle, and admin
approval, and Premium (from Stripe-synced fields) bypasses it.

## API summary

Auth (Better Auth): `/api/auth/*` (sign-up, sign-in, Google, session, `token` JWT)
Users: `GET /api/users/me`, `PATCH /api/users/profile`, admin `GET /api/users`, `GET /api/users/:id`, `PATCH /api/users/:id/block|unblock`
Vendors: `GET|POST|PATCH /api/vendors/profile`, `GET /api/vendors/my-menu-items`, admin `GET /api/vendors`, `GET /api/vendors/:id`
Menu: public `GET /api/menu-items(+/:id)`, vendor `POST|PATCH|DELETE /api/menu-items`, `GET /api/menu-items/my`
Admin: `GET /api/admin/menu-items(+/pending)`, `PATCH …/:id/approve|reject|status`, `DELETE …/:id`, `GET /api/admin/orders|transactions|vendors|customers|settings`
Orders: `POST /api/orders`, `GET /api/orders/my-orders|vendor-orders|admin`, `GET /api/orders/:id`, `PATCH /api/orders/:id/cancel|accept|reject`
Stripe: `POST /api/stripe/create-checkout-session`, `POST /api/stripe/webhook` (raw), `GET /api/stripe/subscription|transactions`
Upload: `POST /api/upload/image` · Dashboards: `GET /api/dashboard/customer|vendor|admin` · `GET /api/health`

Collections: Better Auth's (`user`, `session`, `account`, `verification`,
`jwks`) + `menuItems`, `orders` (with `statusHistory` for the timeline),
`transactions`, `stripeEvents`.

## Install & run locally

```bash
# from pizzahub-server/
npm install               # local install
cp .env.example .env      # fill MONGODB_URI etc. (see below)
npm run dev               # http://localhost:5000  (npm start in production)
npm test                  # integration suite (in-memory MongoDB, 33 checks)
npm run seed              # demo accounts + 8 approved items + 1 order (own in-process server)
```

> Persistent seeding: with `MONGODB_URI` set and the dev server running, use
> `SEED_BASE_URL=http://localhost:5000 npm run seed` (PowerShell:
> `$env:SEED_BASE_URL="http://localhost:5000"; npm run seed`). In in-memory
> dev mode the data lives only inside the running server process.

Without `MONGODB_URI` (development only) the server falls back to an
in-memory MongoDB — data is lost on restart. Production **requires**
`MONGODB_URI` (MongoDB Atlas).

## Local Stripe webhook testing (Stripe CLI)

Stripe CLI is installed locally via winget (`winget install --id Stripe.StripeCli -e --source winget`, v1.56.1 verified; restart your shell after install so `stripe` is on PATH). Verified working flow (PowerShell, from `pizzahub-server/`):

```powershell
# 1) Point the CLI at your test-mode secret (same value as in server .env)
$env:STRIPE_API_KEY = "<your sk_test_... value from server .env>"
# 2) Forward the six subscription events we handle to the local API
npm run stripe:listen
#    ^ prints "Ready! Your webhook signing secret is whsec_..." (changes each run)
# 3) Put that exact whsec_... into server .env as STRIPE_WEBHOOK_SECRET, restart the API
# 4) Optional sanity check in a second shell:
stripe trigger customer.subscription.created
```

Then sign up as a vendor, use **Upgrade to Premium**, and pay with test card `4242 4242 4242 4242` — Premium activates only when the forwarded webhook arrives. (Alternatively `stripe login` in a browser also works; the env-key flow above needs no browser.) Note: the configured `STRIPE_PRICE_ID` must be **recurring** — the currently configured price was verified via the Stripe API (active, monthly, $10 USD). A one-time `mode:'payment'` price (also $10) was supplied during setup, inspected, and deliberately **not** used for subscriptions.

## Environment variables

See `.env.example`: `PORT`, `NODE_ENV`, `MONGODB_URI`, `DB_NAME`,
`BETTER_AUTH_SECRET` (generate: `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`),
`BETTER_AUTH_URL`, `GOOGLE_CLIENT_ID/SECRET`, `STRIPE_SECRET_KEY`,
`STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_ID` (**must be a recurring price —
verify before use**), `IMGBB_API_KEY`, `CLIENT_URL`.

## Admin account setup

Register a normal account via Sign Up, then promote manually in MongoDB
(verified collection `user`, field `role`):

```js
db.getSiblingDB("pizzahub").getCollection("user").updateOne(
  { email: "you@example.com" }, { $set: { role: "admin" } }
)
```

## Deployment

Deploy this server on any Node host (Render/Railway/Fly/VM) with the env vars
above, `NODE_ENV=production`, and `CLIENT_URL` set to the Vercel frontend
origin(s). Point a Stripe webhook at `https://<api-domain>/api/stripe/webhook`
subscribing to the six events above, and Google OAuth redirect
`<api-domain>/api/auth/callback/google`.

## Remaining manual configuration (not done in this environment)

These require account credentials that only the project owner can provide, so
the code is complete but they are **not live-verified**:

1. MongoDB Atlas: `MONGODB_URI` is configured locally and **verified**
   (successful Atlas ping, `pizzahub` database with all collections, vendor
   sign-up persisted). Set the same URI in the production host env. Rotate
   the Atlas password — it was shared in chat during setup.
2. Stripe: test-mode secret/publishable keys and the verified **recurring**
   `STRIPE_PRICE_ID` (active, monthly, $10 USD) are configured locally.
   Still needed: a live `STRIPE_WEBHOOK_SECRET` (`whsec_…`) per environment —
   locally via `npm run stripe:listen` (see above; secret changes each run),
   in production via a dashboard webhook endpoint for the deployed API URL —
   and one paid test-card checkout observing live delivery end-to-end.
3. ImgBB: key configured locally and **verified** (test upload through
   `POST /api/upload/image` returned an `i.ibb.co` URL). Rotate the key if
   desired — it was shared in chat during setup.
4. Google OAuth: client ID/secret configured locally and the generated
   Google URL verified to carry the configured client_id. **Still yours to
   do:** register redirect URI `http://localhost:5000/api/auth/callback/google`
   and JS origin `http://localhost:3000` in Google Cloud Console (plus
   production equivalents), then test the browser consent flow.
5. GitHub remotes/push and Vercel/backend deployment + production webhooks.
