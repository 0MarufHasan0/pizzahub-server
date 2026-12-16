/**
 * Demo seed: creates admin/vendor/customer demo accounts, vendor menu
 * items (approved by the demo admin), and one customer order.
 *
 * Usage (from pizzahub-server):
 *   npm run seed            -> starts the API in-process, seeds, exits
 *   SEED_BASE_URL=http://localhost:5000 npm run seed
 *                             -> seeds an already-running API
 *                                (requires MONGODB_URI to promote the admin)
 *
 * Demo passwords are for local development only - change/remove in production.
 * Menu images in seed data point at Unsplash CDN URLs for local demo only;
 * real vendor uploads go through POST /api/upload/image (ImgBB).
 */
require("dotenv").config();

const DEMO = {
  admin: { name: "Marketplace Admin", email: "admin@pizzahub.demo", password: "Admin123" },
  vendor: { name: "Demo Vendor", email: "vendor@pizzahub.demo", password: "Vendor123", role: "vendor", businessName: "Demo Pizza Kitchen" },
  customer: { name: "Demo Customer", email: "customer@pizzahub.demo", password: "Customer123" },
};

const SEED_ITEMS = [
  { itemName: "Margherita Wood-Fired Pizza", category: "Classic Pizzas", description: "San Marzano tomato, fresh mozzarella and basil on a blistered wood-fired crust.", price: 450, location: "Dhaka", images: ["https://images.unsplash.com/photo-1513104890138-7c749659a591?auto=format&fit=crop&w=1200&q=80"] },
  { itemName: "Pepperoni Feast Pizza", category: "Meat Lovers", description: "Double pepperoni, mozzarella and oregano with our slow-cooked tomato base.", price: 650, location: "Dhaka", images: ["https://images.unsplash.com/photo-1565299624946-b28f40a0ae38?auto=format&fit=crop&w=1200&q=80"] },
  { itemName: "Garden Veggie Pizza", category: "Vegetarian Pizzas", description: "Bell peppers, mushrooms, red onion, sweet corn and olives over a garlic-herb base.", price: 520, location: "Chattogram", images: ["https://images.unsplash.com/photo-1574071318508-1cdbab80d002?auto=format&fit=crop&w=1200&q=80"] },
  { itemName: "BBQ Chicken Pizza", category: "Specialty / Gourmet Pizzas", description: "Char-grilled chicken, smoked BBQ drizzle, caramelised onion and mozzarella.", price: 720, location: "Dhaka", images: ["https://images.unsplash.com/photo-1513104890138-7c749659a591?auto=format&fit=crop&w=1200&q=80"] },
  { itemName: "Cheesy Garlic Bread", category: "Sides & Appetizers", description: "Wood-fired garlic bread loaded with mozzarella and parsley butter.", price: 220, location: "Sylhet", images: ["https://images.unsplash.com/photo-1574071318508-1cdbab80d002?auto=format&fit=crop&w=1200&q=80"] },
  { itemName: "Tiramisu Cup", category: "Beverages & Desserts", description: "Classic Italian tiramisu with espresso-soaked layers and cocoa dusting.", price: 300, location: "Dhaka", images: ["https://images.unsplash.com/photo-1565299624946-b28f40a0ae38?auto=format&fit=crop&w=1200&q=80"] },
  { itemName: "Spicy Meat Supreme", category: "Meat Lovers", description: "Beef, chicken, pepperoni and jalapeno with a chilli-honey finish.", price: 780, location: "Khulna", images: ["https://images.unsplash.com/photo-1513104890138-7c749659a591?auto=format&fit=crop&w=1200&q=80"] },
  { itemName: "Cold Coffee Frappe", category: "Beverages & Desserts", description: "Blended cold coffee with vanilla ice cream and a chocolate drizzle.", price: 250, location: "Dhaka", images: ["https://images.unsplash.com/photo-1565299624946-b28f40a0ae38?auto=format&fit=crop&w=1200&q=80"] },
];

function cookieHeaderFrom(res) {
  const cookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  return cookies.map((c) => c.split(";")[0]).join("; ");
}

async function main() {
  let base = process.env.SEED_BASE_URL || `http://localhost:${process.env.PORT || 5000}`;
  let started = null;
  let closeDbFn = null;

  if (!process.env.SEED_BASE_URL) {
    const { start } = require("../index");
    started = await start();
    const { closeDb } = require("../config/db");
    closeDbFn = closeDb;
    // Promote demo admin directly in the (in-process) database.
    started._promoteAdmin = async (email) => {
      await started.db.collection("user").updateOne({ email }, { $set: { role: "admin" } });
    };
  } else if (process.env.MONGODB_URI) {
    const { MongoClient } = require("mongodb");
    const client = new MongoClient(process.env.MONGODB_URI);
    await client.connect();
    const db = client.db(process.env.DB_NAME || "pizzahub");
    started = { db, _mongoClient: client };
    started._promoteAdmin = async (email) => {
      await db.collection("user").updateOne({ email }, { $set: { role: "admin" } });
    };
    closeDbFn = async () => client.close();
  }

  const api = async (method, path, { body, cookie } = {}) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        // Better Auth requires an Origin header on auth POSTs (browsers send
        // this automatically; server-to-server calls must set it explicitly).
        origin: "http://localhost:3000",
        ...(cookie ? { cookie } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    return { status: res.status, data, cookie: cookieHeaderFrom(res) || cookie };
  };

  const signUp = async (u) => {
    const r = await api("POST", "/api/auth/sign-up/email", { body: u });
    if (r.status >= 400) {
      // User may already exist: sign in instead.
      const login = await api("POST", "/api/auth/sign-in/email", {
        body: { email: u.email, password: u.password },
      });
      return { ...login, existed: true };
    }
    return r;
  };

  console.log("[seed] creating demo users...");
  const adminSignup = await signUp(DEMO.admin);
  const vendorSignup = await signUp(DEMO.vendor);
  const customerSignup = await signUp(DEMO.customer);

  if (started?._promoteAdmin) {
    await started._promoteAdmin(DEMO.admin.email);
    console.log("[seed] promoted demo admin in database");
    // Local-demo only: simulate a webhook-synced subscription so the demo
    // vendor can create products. Real Premium is set exclusively by
    // verified Stripe webhook events (routes/stripe.js).
    await started.db.collection("user").updateOne(
      { email: DEMO.vendor.email },
      {
        $set: {
          premium: true,
          premiumActivatedAt: new Date(),
          subscriptionPlan: "premium",
          subscriptionStatus: "active",
          subscriptionExpiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
        },
      }
    );
    console.log("[seed] demo vendor set to Premium (simulated webhook-synced subscription, local demo only)");
  } else {
    console.warn("[seed] WARNING: could not promote admin (no DB handle) - approve items manually as admin");
  }

  const adminLogin = await api("POST", "/api/auth/sign-in/email", {
    body: { email: DEMO.admin.email, password: DEMO.admin.password },
  });
  const vendorCookie = vendorSignup.cookie;
  const customerCookie = customerSignup.cookie;

  console.log("[seed] creating menu items (pending)...");
  const createdIds = [];
  for (const item of SEED_ITEMS) {
    const r = await api("POST", "/api/menu-items", { body: item, cookie: vendorCookie });
    if (r.status >= 400) {
      console.warn(`[seed] item "${item.itemName}" failed (${r.status}):`, r.data.message || r.data);
      continue;
    }
    createdIds.push(r.data.item.id);
  }

  console.log(`[seed] approving ${createdIds.length} items as admin...`);
  for (const id of createdIds) {
    const r = await api("PATCH", `/api/admin/menu-items/${id}/approve`, { cookie: adminLogin.cookie });
    if (r.status >= 400) console.warn(`[seed] approve ${id} failed:`, r.data.message || r.data);
  }

  if (createdIds.length) {
    console.log("[seed] placing one demo order...");
    const deliveryDate = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const r = await api("POST", "/api/orders", {
      body: {
        itemId: createdIds[0],
        quantity: 2,
        deliveryDate,
        deliveryAddress: "House 12, Road 5, Dhanmondi, Dhaka",
        message: "Less spicy please.",
      },
      cookie: customerCookie,
    });
    console.log("[seed] order:", r.status, r.data.order?.status || r.data.message || "");
  }

  console.log("[seed] done. Demo logins:");
  console.log(`  admin:    ${DEMO.admin.email} / ${DEMO.admin.password}`);
  console.log(`  vendor:   ${DEMO.vendor.email} / ${DEMO.vendor.password}`);
  console.log(`  customer: ${DEMO.customer.email} / ${DEMO.customer.password}`);

  if (started?.server) await new Promise((r) => started.server.close(r));
  if (started?._mongoClient) await started._mongoClient.close().catch(() => {});
  if (closeDbFn) await closeDbFn().catch(() => {});
  process.exit(0);
}

main().catch(async (err) => {
  console.error("[seed] failed:", err);
  process.exit(1);
});
