// better-auth ships ESM-only entry points (no CJS build), so it must be
// loaded with dynamic import() — require() of it throws ERR_REQUIRE_ESM on
// Node runtimes without require(esm) support (e.g. Vercel Node 20/22).

// Fields a user must never set on themselves via signup/profile updates.
// Premium is flipped only by the backend verify-payment flow; role and
// blocked status are controlled by admins / manual MongoDB promotion.
const PROTECTED_FIELDS = [
  "role",
  "isBlocked",
  "premium",
  "premiumActivatedAt",
  "subscriptionPlan",
  "subscriptionStatus",
  "subscriptionExpiresAt",
  "stripeCustomerId",
  "stripeSubscriptionId",
];

function sanitizeRole(role) {
  // Public registration can only ever create user/vendor. Admin is
  // promoted manually in MongoDB - never via signup or profile updates.
  return role === "vendor" ? "vendor" : "user";
}

async function createAuth(db, client) {
  const [{ betterAuth }, { mongodbAdapter }, { jwt, bearer }] = await Promise.all([
    import("better-auth"),
    import("better-auth/adapters/mongodb"),
    import("better-auth/plugins"),
  ]);
  const clientOrigins = (process.env.CLIENT_URL || "http://localhost:3000")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  // On Vercel, trust this deployment's own origin(s) automatically.
  const vercelOrigins = [process.env.VERCEL_PROJECT_PRODUCTION_URL, process.env.VERCEL_URL]
    .filter(Boolean)
    .map((host) => `https://${host}`);
  const trustedOrigins = [
    ...clientOrigins,
    ...vercelOrigins,
    // Dev ports (Next.js picks 3000/3001/3002 depending on conflicts —
    // auth POSTs from non-trusted origins are rejected, incl. sign-out)
    "http://localhost:3000",
    "http://127.0.0.1:3000",
    "http://localhost:3001",
    "http://127.0.0.1:3001",
    "http://localhost:3002",
    "http://127.0.0.1:3002",
  ];

  const socialProviders = {};
  if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) {
    socialProviders.google = {
      clientId: process.env.GOOGLE_CLIENT_ID,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET,
      // New Google users start as regular "user" (never vendor/admin).
      // The create databaseHook re-sanitizes this server-side regardless.
      mapProfileToUser: () => ({ role: "user" }),
    };
  }

  return betterAuth({
    appName: "PizzaHub",
    // On Vercel the production URL is injected automatically, so the first
    // deploy works before BETTER_AUTH_URL is set to the real domain.
    baseURL:
      process.env.BETTER_AUTH_URL ||
      (process.env.VERCEL_PROJECT_PRODUCTION_URL
        ? `https://${process.env.VERCEL_PROJECT_PRODUCTION_URL}`
        : "http://localhost:5000"),
    secret: process.env.BETTER_AUTH_SECRET,
    database: mongodbAdapter(db, { client, transaction: false }),
    trustedOrigins,
    emailAndPassword: {
      enabled: true,
      minPasswordLength: 6,
      maxPasswordLength: 128,
      requireEmailVerification: false,
      sendResetPassword: async () => {
        // Password reset email delivery is not part of this deployment scope.
      },
    },
    socialProviders,
    plugins: [jwt(), bearer()],
    user: {
      additionalFields: {
        role: { type: "string", required: false, defaultValue: "user", input: true },
        isBlocked: { type: "boolean", required: false, defaultValue: false, input: false },
        businessName: { type: "string", required: false, input: true },
        restaurantDescription: { type: "string", required: false, input: true },
        location: { type: "string", required: false, input: true },
        phone: { type: "string", required: false, input: true },
        // Premium (Stripe subscription, synced ONLY by verified webhooks).
        // `premium` boolean mirrors subscription state for convenience.
        premium: { type: "boolean", required: false, defaultValue: false, input: false },
        premiumActivatedAt: { type: "date", required: false, input: false },
        subscriptionPlan: { type: "string", required: false, defaultValue: "free", input: false },
        subscriptionStatus: { type: "string", required: false, defaultValue: "none", input: false },
        subscriptionExpiresAt: { type: "date", required: false, input: false },
        stripeCustomerId: { type: "string", required: false, input: false },
        stripeSubscriptionId: { type: "string", required: false, input: false },
      },
    },
    databaseHooks: {
      user: {
        create: {
          before: async (user) => ({
            data: {
              ...user,
              role: sanitizeRole(user.role),
              isBlocked: false,
              premium: false,
              premiumActivatedAt: undefined,
              subscriptionPlan: "free",
              subscriptionStatus: "none",
              subscriptionExpiresAt: undefined,
              stripeCustomerId: undefined,
              stripeSubscriptionId: undefined,
            },
          }),
        },
        update: {
          before: async (user) => {
            const data = { ...user };
            for (const field of PROTECTED_FIELDS) delete data[field];
            return { data };
          },
        },
      },
    },
    advanced: {
      useSecureCookies: process.env.NODE_ENV === "production",
      // Deployed client/server live on different vercel.app subdomains,
      // which browsers treat as CROSS-SITE (vercel.app is a public suffix).
      // SameSite=Lax cookies are then withheld on fetch requests, so the
      // session appears lost right after sign-in. Production therefore
      // needs SameSite=None + Secure. Local dev stays Lax over HTTP.
      ...(process.env.NODE_ENV === "production"
        ? { defaultCookieAttributes: { sameSite: "none", secure: true } }
        : {}),
    },
  });
}

module.exports = { createAuth, sanitizeRole };
