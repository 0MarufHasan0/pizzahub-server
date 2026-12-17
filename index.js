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
// NOTE: "better-auth/node" is ESM-only — loaded via dynamic import() in
// start() below (require() throws ERR_REQUIRE_ESM on some Node runtimes).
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
// listen=false on Vercel serverless (see handler at the bottom): build the
// Express app without binding a port — Vercel invokes it per request.
async function start(options = {}) {
  const { listen = true } = options;
  // Step 1: MongoDB connect (same connection Better Auth + সব API ব্যবহার করে)
  const { client, db } = await initDb();

  // Step 2: Better Auth তৈরি (MongoDB adapter + Google + JWT plugin)
  const auth = await createAuth(db, client);
  const { toNodeHandler } = await import("better-auth/node");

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

  // Root route (on Vercel every path is routed to this app, so "/" lands
  // here directly instead of falling through to the 404 handler).
  // Browsers get a simple HTML front page; API clients still get JSON.
  app.get("/", (req, res) => {
    const accept = req.get("accept") || "";
    if (accept.includes("text/html")) {
      return res.type("html").send(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>PizzaHub Server</title>
<style>
  body { font-family: system-ui, -apple-system, "Segoe UI", sans-serif; margin: 0; min-height: 100vh; display: grid; place-items: center; background: #fff7ed; color: #1c1917; }
  main { text-align: center; padding: 2rem; }
  h1 { font-size: 2rem; margin: 0 0 .5rem; }
  p { margin: 0; color: #57534e; }
  a { color: #c2410c; }
</style>
</head>
<body>
<main>
  <h1>Your server working</h1>
  <p>PizzaHub API is up &mdash; check <a href="/api/health">/api/health</a></p>
</main>
</body>
</html>`);
    }
    res.json({
      success: true,
      message: "Your server working",
      service: "pizzahub-server",
      status: "ok",
      health: "/api/health",
      auth: "/api/auth",
      docs: "See README.md",
    });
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

  // Step 13: Server চালু করা (local/long-running only; skipped on Vercel)
  let server = null;
  if (listen) {
    const port = process.env.PORT || 5000;
    server = app.listen(port, () => {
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
  }

  return { app, server, auth, db };
}

if (require.main === module) {
  start().catch((err) => {
    console.error("[server] Failed to start:", err);
    process.exit(1);
  });
}

// ---------------- Serverless handler (Vercel) ----------------
// Vercel's Express framework preset invokes this file's default export as a
// (req, res) handler for every request. The app is built lazily once per
// warm instance (listen=false — Vercel owns the socket); the Mongo client
// is likewise cached in config/db.js, so setup cost is cold-start only.
let cachedApp = null;
let appPromise = null;

async function handler(req, res) {
  try {
    if (!cachedApp) {
      if (!appPromise) {
        appPromise = start({ listen: false })
          .then(({ app }) => {
            cachedApp = app;
            return app;
          })
          .catch((err) => {
            appPromise = null; // allow retry on the next request
            throw err;
          });
      }
      await appPromise;
    }
    return cachedApp(req, res);
  } catch (err) {
    console.error("[serverless] Failed to initialize app:", err);
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ success: false, message: "Internal server error" }));
    }
  }
}

module.exports = handler;
module.exports.default = handler;
module.exports.start = start;
