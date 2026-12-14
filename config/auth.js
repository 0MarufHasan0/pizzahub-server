const { betterAuth } = require("better-auth");
const { mongodbAdapter } = require("better-auth/adapters/mongodb");
const { jwt, bearer } = require("better-auth/plugins");

const PROTECTED_FIELDS = [
  "role",
  "isBlocked",
  "subscriptionPlan",
  "subscriptionStatus",
  "subscriptionExpiresAt",
  "stripeCustomerId",
  "stripeSubscriptionId",
];

function sanitizeRole(role) {
  // Public registration can only ever create customer/vendor. Admin is
  // promoted manually in MongoDB - never via signup or profile updates.
  return role === "vendor" ? "vendor" : "customer";
}

function createAuth(db, client) {
  const clientUrl = process.env.CLIENT_URL || "http://localhost:3000";
  const trustedOrigins = [
    clientUrl,
    "http://localhost:3000",
    "http://127.0.0.1:3000",
  ];

  const socialProviders = {};
  if (process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET) {
    socialProviders.google = {
      clientId: process.env.GOOGLE_CLIENT_ID,
      clientSecret: process.env.GOOGLE_CLIENT_SECRET,
    };
  }

  return betterAuth({
    appName: "PizzaHub",
    baseURL: process.env.BETTER_AUTH_URL || "http://localhost:5000",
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
        role: { type: "string", required: false, defaultValue: "customer", input: true },
        isBlocked: { type: "boolean", required: false, defaultValue: false, input: false },
        businessName: { type: "string", required: false, input: true },
        restaurantDescription: { type: "string", required: false, input: true },
        location: { type: "string", required: false, input: true },
        phone: { type: "string", required: false, input: true },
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
              subscriptionPlan: "free",
              subscriptionStatus: user.subscriptionStatus || "none",
              stripeCustomerId: undefined,
              stripeSubscriptionId: undefined,
              subscriptionExpiresAt: undefined,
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
    },
  });
}

module.exports = { createAuth, sanitizeRole };
