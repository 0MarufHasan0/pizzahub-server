// ============================================================
//  PizzaHub Server — main entry point
//  PizzaHub · Express API server
// ------------------------------------------------------------
//  এই file-এর কাজ শুধু server সাজানো:
//    1. Environment variables load করা
//    2. MongoDB connect করা (একটাই reusable connection)
//    3. Better Auth mount করা
//    4. সব API routes পরিষ্কার করে mount করা
//  আসল business logic আছে routes/ folder-এর ভেতরে,
//  এই file-এ কোনো route handler লেখা নেই।
// ============================================================

require("dotenv").config();

// ---------------- Imports ----------------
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

// ---------------- Start server ----------------
async function start() {
  // Step 1: MongoDB connect (same connection Better Auth + সব API ব্যবহার করে)
  const { client, db } = await initDb();

  // Step 2: Better Auth তৈরি (MongoDB adapter + Google + JWT plugin)
  const auth = createAuth(db, client);

  // Step 3: Auth middleware তৈরি (verifyToken / verifyRole / verifyAdmin)
  const { verifyToken, verifyRole, verifyAdmin } = createAuthMiddleware(auth, db);
  const ctx = { db, auth, verifyToken, verifyRole, verifyAdmin };

  // Step 4: Express app + CORS setup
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
        // Dev convenience: Next.js may run on 3000/3001/3002… depending on
        // port conflicts — allow any localhost port outside production.
        if (
          process.env.NODE_ENV !== "production" &&
          /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)
        ) {
          return cb(null, true);
        }
        cb(null, false);
      },
      credentials: true,
    })
  );

  // Step 5: Health check route (server ঠিকমতো চলছে কিনা দেখার জন্য)
  app.get("/api/health", (req, res) => {
    res.json({ success: true, service: "pizzahub-server", status: "ok" });
  });

  // Step 6: Better Auth mount
  //         (express.json()-এর আগে mount করা হয় যাতে auth নিজে body পড়তে পারে)
  app.use("/api/auth", toNodeHandler(auth.handler));

  // Step 7: Stripe router (subscription Checkout + webhook)
  const stripeModule = createStripeRouter(ctx);

  // Webhook MUST use the raw body for signature verification —
  // mount it BEFORE express.json() parses anything.
  app.post("/api/stripe/webhook", express.raw({ type: "application/json" }), stripeModule.webhookHandler);

  // Step 8: JSON body parser
  app.use(express.json({ limit: "1mb" }));

  // Step 9: Menu items router age তৈরি (vendors router-এর সাথে share করার জন্য)
  const menuModule = createMenuItemsRouter(ctx);

  // Step 10: সব API routes mount করা
  app.use("/api/users", createUsersRouter(ctx));              // profile, admin user list
  app.use("/api/vendors", createVendorsRouter(ctx, menuModule)); // vendor profile
  app.use("/api/menu-items", menuModule.router);              // products (public + vendor CRUD)
  app.use("/api/orders", createOrdersRouter(ctx));            // orders
  app.use("/api/admin", createAdminRouter(ctx));              // admin panel APIs (verifyAdmin)
  app.use("/api/dashboard", createDashboardRouter(ctx));      // dashboard statistics
  app.use("/api/upload", createUploadRouter(ctx));            // ImgBB image upload
  app.use("/api/stripe", stripeModule.router);                // Stripe checkout + verify-payment

  // Step 11: কোনো route না মিললে 404
  app.use((req, res) => {
    res.status(404).json({ success: false, message: `Route not found: ${req.method} ${req.originalUrl}` });
  });

  // Step 12: Central error handler (সব error এখানে এক জায়গায় handle হয়)
  app.use((err, req, res, next) => {
    const status = err.status || err.statusCode || 500;
    if (status === 500) console.error(err);
    res.status(status).json({
      success: false,
      message: err.message || "Internal server error",
      ...(err.extra || {}),
    });
  });

  // Step 13: Server চালু করা
  const port = process.env.PORT || 5000;
  const server = app.listen(port, () => {
    console.log(`[server] PizzaHub API listening on http://localhost:${port}`);
  });

  // Step 14: Graceful shutdown (Ctrl+C দিলে Mongo connection বন্ধ হবে)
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
