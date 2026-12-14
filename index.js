require("dotenv").config();

const express = require("express");
const cors = require("cors");
const { toNodeHandler } = require("better-auth/node");
const { initDb, closeDb } = require("./config/db");
const { createAuth } = require("./config/auth");
const { createAuthMiddleware } = require("./middleware/auth");
const { createUsersRouter } = require("./routes/users");
const { createVendorsRouter } = require("./routes/vendors");
const { createMenuItemsRouter } = require("./routes/menuItems");
const { createOrdersRouter } = require("./routes/orders");
const { createAdminRouter } = require("./routes/admin");
const { createDashboardRouter } = require("./routes/dashboard");
const { createUploadRouter } = require("./routes/upload");
const { createStripeRouter } = require("./routes/stripe");

async function start() {
  const { client, db } = await initDb();
  const auth = createAuth(db, client);
  const { verifyToken, verifyRole } = createAuthMiddleware(auth, db);
  const ctx = { db, auth, verifyToken, verifyRole };

  const app = express();
  const allowedOrigins = (process.env.CLIENT_URL || "http://localhost:3000")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!allowedOrigins.includes("http://localhost:3000")) allowedOrigins.push("http://localhost:3000");
  if (!allowedOrigins.includes("http://127.0.0.1:3000")) allowedOrigins.push("http://127.0.0.1:3000");

  app.use(
    cors({
      origin(origin, cb) {
        if (!origin || allowedOrigins.includes(origin)) return cb(null, true);
        cb(null, false);
      },
      credentials: true,
    })
  );

  app.get("/api/health", (req, res) => {
    res.json({ success: true, service: "pizzahub-server", status: "ok" });
  });

  // Better Auth (mounted before express.json so it can read the raw stream)
  app.use("/api/auth", toNodeHandler(auth.handler));

  // Stripe webhook: raw body, BEFORE express.json()
  const stripeModule = createStripeRouter(ctx);
  app.post("/api/stripe/webhook", express.raw({ type: "application/json" }), stripeModule.webhookHandler);

  app.use(express.json({ limit: "1mb" }));

  const menuModule = createMenuItemsRouter(ctx);

  app.use("/api/users", createUsersRouter(ctx));
  app.use("/api/vendors", createVendorsRouter(ctx, menuModule));
  app.use("/api/menu-items", menuModule.router);
  app.use("/api/orders", createOrdersRouter(ctx));
  app.use("/api/admin", createAdminRouter(ctx));
  app.use("/api/dashboard", createDashboardRouter(ctx));
  app.use("/api/upload", createUploadRouter(ctx));
  app.use("/api/stripe", stripeModule.router);

  app.use((req, res) => {
    res.status(404).json({ success: false, message: `Route not found: ${req.method} ${req.originalUrl}` });
  });

  // Central error handler
  app.use((err, req, res, next) => {
    const status = err.status || err.statusCode || 500;
    if (status === 500) console.error(err);
    res.status(status).json({
      success: false,
      message: err.message || "Internal server error",
      ...(err.extra || {}),
    });
  });

  const port = process.env.PORT || 5000;
  const server = app.listen(port, () => {
    console.log(`[server] PizzaHub API listening on http://localhost:${port}`);
  });

  const shutdown = async () => {
    server.close(async () => {
      await closeDb().catch(() => {});
      process.exit(0);
    });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  return { app, server, auth, db };
}

if (require.main === module) {
  start().catch((err) => {
    console.error("[server] Failed to start:", err);
    process.exit(1);
  });
}

module.exports = { start };
