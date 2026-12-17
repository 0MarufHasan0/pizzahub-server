/**
 * Integration test: boots the API in-process against in-memory MongoDB,
 * exercises auth, JWT, roles, the Premium product gate, menu approval,
 * quantity orders, and unconfigured-Stripe behaviour. Run: npm test
 * (Intentionally isolated from the developer's real .env: in-memory DB
 * and blank Stripe secret, regardless of local Atlas/test-key config.)
 */
require("dotenv").config();
// Blank AFTER dotenv loads (dotenv will not override already-set vars when
// index.js loads it again), so the suite always uses in-memory MongoDB.
process.env.MONGODB_URI = "";
process.env.STRIPE_SECRET_KEY = "";
process.env.STRIPE_PRICE_ID = "price_test_placeholder";
// Isolated port so the suite never collides with a running dev server.
process.env.PORT = "5055";

const base = `http://localhost:${process.env.PORT}`;
let passed = 0;
let failed = 0;
function check(name, cond, extra = "") {
  if (cond) { passed++; console.log(`  PASS ${name}`); }
  else { failed++; console.log(`  FAIL ${name} ${extra}`); }
}

function cookieFrom(res) {
  const cookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  return cookies.map((c) => c.split(";")[0]).join("; ");
}

async function api(method, path, { body, cookie, token, headers = {} } = {}) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      origin: "http://localhost:3000",
      ...(cookie ? { cookie } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data, cookie: cookieFrom(res) || cookie };
}

async function main() {
  const { start } = require("../index");
  const { db, server } = await start();
  try {
    console.log("== health ==");
    const health = await api("GET", "/api/health");
    check("health ok", health.status === 200 && health.data.status === "ok", JSON.stringify(health.data));

    console.log("== auth ==");
    const adminSignup = await api("POST", "/api/auth/sign-up/email", {
      body: { name: "T Admin", email: "tadmin@pizzahub.demo", password: "Admin123" },
    });
    check("admin signup defaults to user role (not admin)", adminSignup.data?.user?.role === "user", JSON.stringify(adminSignup.data?.user));
    check("new user premium defaults false", adminSignup.data?.user?.premium === false, JSON.stringify(adminSignup.data?.user));
    const sneaky = await api("POST", "/api/auth/sign-up/email", {
      body: { name: "Sneaky", email: "sneaky@pizzahub.demo", password: "Customer123", role: "admin", premium: true },
    });
    check("public admin/premium registration sanitized to user+not premium", sneaky.data?.user?.role === "user" && sneaky.data?.user?.premium === false, JSON.stringify(sneaky.data?.user));
    await db.collection("user").updateOne({ email: "tadmin@pizzahub.demo" }, { $set: { role: "admin" } });
    const adminLogin = await api("POST", "/api/auth/sign-in/email", {
      body: { email: "tadmin@pizzahub.demo", password: "Admin123" },
    });
    const vendorSignup = await api("POST", "/api/auth/sign-up/email", {
      body: { name: "T Vendor", email: "tvendor@pizzahub.demo", password: "Vendor123", role: "vendor", businessName: "Test Kitchen" },
    });
    check("vendor signup keeps vendor role", vendorSignup.data?.user?.role === "vendor" && vendorSignup.data?.user?.premium === false);
    const customerLogin = await api("POST", "/api/auth/sign-in/email", {
      body: { email: "sneaky@pizzahub.demo", password: "Customer123" },
    });

    const meBad = await api("GET", "/api/users/me", { token: "invalid.token.value" });
    check("invalid JWT -> 401", meBad.status === 401, `got ${meBad.status}`);
    const userCreate = await api("POST", "/api/menu-items", {
      body: { itemName: "X Pizza", category: "Classic Pizzas", description: "x desc here", price: 50, location: "Dhaka", images: ["https://example.com/a.jpg"] },
      cookie: customerLogin.cookie,
    });
    check("regular user cannot create products -> 403", userCreate.status === 403, `got ${userCreate.status}`);

    const tokenRes = await fetch(`${base}/api/auth/token`, { headers: { cookie: vendorSignup.cookie, origin: "http://localhost:3000" } });
    const tokenBody = await tokenRes.json().catch(() => ({}));
    check("JWT issued via /api/auth/token", tokenRes.status === 200 && !!tokenBody.token, `got ${tokenRes.status}`);
    const meJwt = await api("GET", "/api/users/me", { token: tokenBody.token });
    check("JWT verified by middleware -> 200", meJwt.status === 200 && meJwt.data.user.role === "vendor", `got ${meJwt.status}`);

    const escalate = await api("PATCH", "/api/users/profile", {
      body: { name: "Sneaky Renamed", role: "admin", premium: true },
      cookie: customerLogin.cookie,
    });
    check("profile patch cannot escalate role/premium", escalate.data?.user?.role === "user" && escalate.data?.user?.premium === false, JSON.stringify(escalate.data?.user));

    console.log("== free-plan limit + menu + approval ==");
    const gateBody = { itemName: "Gate Pizza", category: "Classic Pizzas", description: "free plan gate desc", price: 50, location: "Dhaka", images: ["https://example.com/a.jpg"] };
    const gated = await api("POST", "/api/menu-items", { body: gateBody, cookie: vendorSignup.cookie });
    check("free vendor can submit product (pending)", gated.status === 201 && gated.data.item.status === "pending", `got ${gated.status} ${JSON.stringify(gated.data)}`);
    const gateIds = [gated.data.item.id];
    // Pending submissions also consume free slots (max 3 posts total)
    for (const name of ["Free Pizza 2", "Free Pizza 3"]) {
      const fr = await api("POST", "/api/menu-items", { body: { ...gateBody, itemName: name }, cookie: vendorSignup.cookie });
      check(`free vendor pending submission ${name} accepted`, fr.status === 201, `got ${fr.status}`);
      gateIds.push(fr.data.item.id);
    }
    const overLimit = await api("POST", "/api/menu-items", { body: { ...gateBody, itemName: "Over Limit Pizza" }, cookie: vendorSignup.cookie });
    check("free vendor blocked at 3 posts (pending+approved) -> 403 FREE_LIMIT_EXCEEDED", overLimit.status === 403 && overLimit.data.code === "FREE_LIMIT_EXCEEDED", `got ${overLimit.status} ${JSON.stringify(overLimit.data)}`);
    for (const gid of gateIds) {
      await api("PATCH", `/api/admin/menu-items/${gid}/approve`, { cookie: adminLogin.cookie });
    }
    for (const gid of gateIds) {
      await api("DELETE", `/api/menu-items/${gid}`, { cookie: vendorSignup.cookie });
    }

    // Simulate a webhook-synced subscription directly in DB (test setup only;
    // real Premium activation happens exclusively via verified Stripe webhooks).
    await db.collection("user").updateOne({ email: "tvendor@pizzahub.demo" }, { $set: { premium: true, premiumActivatedAt: new Date(), subscriptionPlan: "premium", subscriptionStatus: "active", subscriptionExpiresAt: new Date(Date.now() + 30 * 86400000) } });

    const itemBodies = [
      { itemName: "Test Pizza 1", category: "Classic Pizzas", description: "Description number 1 here", price: 60, location: "Dhaka", images: ["https://example.com/a.jpg"] },
      { itemName: "Test Pizza 2", category: "Meat Lovers", description: "Description number 2 here", price: 40, location: "Dhaka", images: ["https://example.com/a.jpg"] },
      { itemName: "Test Pizza 3", category: "Vegetarian Pizzas", description: "Description number 3 here", price: 50, location: "Dhaka", images: ["https://example.com/a.jpg"] },
      { itemName: "Test Sides 4", category: "Sides & Appetizers", description: "Description number 4 here", price: 30, location: "Dhaka", images: ["https://example.com/a.jpg"] },
    ];
    const itemIds = [];
    for (const b of itemBodies) {
      const r = await api("POST", "/api/menu-items", { body: b, cookie: vendorSignup.cookie });
      check(`Premium vendor creates pending item ${b.itemName}`, r.status === 201 && r.data.item.status === "pending", `got ${r.status} ${JSON.stringify(r.data)}`);
      itemIds.push(r.data.item?.id);
    }
    const badCat = await api("POST", "/api/menu-items", {
      body: { ...gateBody, itemName: "Bad Cat Item", category: "Chotpoti" }, cookie: vendorSignup.cookie,
    });
    check("unknown category rejected -> 400", badCat.status === 400, `got ${badCat.status}`);
    const publicBefore = await api("GET", "/api/menu-items");
    check("pending items hidden from public list", publicBefore.data.items.length === 0, JSON.stringify(publicBefore.data.items?.length));
    for (let i = 0; i < 4; i++) {
      const r = await api("PATCH", `/api/admin/menu-items/${itemIds[i]}/approve`, { cookie: adminLogin.cookie });
      check(`admin approves item ${i + 1} (no count limit for Premium)`, r.status === 200 && r.data.item.status === "approved", `got ${r.status}`);
    }
    const publicAfter = await api("GET", "/api/menu-items?sort=price-asc");
    check("public list returns 4 approved sorted price-asc", publicAfter.data.items.length === 4 && publicAfter.data.items[0].price === 30, JSON.stringify(publicAfter.data.items?.map((i) => i.price)));
    const searchRes = await api("GET", "/api/menu-items?search=Pizza%202");
    check("search finds item by name", searchRes.data.items.length === 1 && searchRes.data.items[0].itemName === "Test Pizza 2");
    const catRes = await api("GET", "/api/menu-items?category=Meat%20Lovers");
    check("category filter Meat Lovers -> 1", catRes.data.items.length === 1 && catRes.data.items[0].itemName === "Test Pizza 2", `got ${catRes.data.items?.length}`);
    const catsRes = await api("GET", "/api/menu-items/categories");
    const meatCat = catsRes.data.categories?.find((c) => c.name === "Meat Lovers");
    check("dynamic categories endpoint (6 categories, live counts)", catsRes.status === 200 && catsRes.data.categories.length === 6 && meatCat?.count === 1 && catsRes.data.total === 4, JSON.stringify(catsRes.data.categories));
    const priceRes = await api("GET", "/api/menu-items?minPrice=45&maxPrice=55");
    check("price range filter", priceRes.data.items.length === 1 && priceRes.data.items[0].price === 50, JSON.stringify(priceRes.data.items?.map((i) => i.price)));

    console.log("== orders (quantity + lifecycle) ==");
    const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
    const orderRes = await api("POST", "/api/orders", {
      body: { itemId: itemIds[0], quantity: 3, deliveryDate: tomorrow, deliveryAddress: "House 1, Dhaka", message: "hi", itemPrice: 1, totalAmount: 1 },
      cookie: customerLogin.cookie,
    });
    check("order uses server price x quantity (60x3=180, frontend tamper ignored)", orderRes.status === 201 && orderRes.data.order.itemPrice === 60 && orderRes.data.order.quantity === 3 && orderRes.data.order.totalAmount === 180 && orderRes.data.order.status === "pending", `got ${orderRes.status} ${JSON.stringify(orderRes.data)}`);
    const orderId = orderRes.data.order?.id;
    const dupRes = await api("POST", "/api/orders", {
      body: { itemId: itemIds[0], quantity: 1, deliveryDate: tomorrow, deliveryAddress: "House 1, Dhaka" },
      cookie: customerLogin.cookie,
    });
    check("duplicate active order -> 409", dupRes.status === 409, `got ${dupRes.status}`);
    const badQty = await api("POST", "/api/orders", {
      body: { itemId: itemIds[1], quantity: 0, deliveryDate: tomorrow, deliveryAddress: "House 1, Dhaka" },
      cookie: customerLogin.cookie,
    });
    check("quantity 0 rejected -> 400", badQty.status === 400, `got ${badQty.status}`);
    const vendorView = await api("GET", `/api/orders/${orderId}`, { cookie: vendorSignup.cookie });
    check("vendor can view own incoming order", vendorView.status === 200);
    const acceptRes = await api("PATCH", `/api/orders/${orderId}/accept`, { cookie: vendorSignup.cookie });
    check("vendor accepts pending order", acceptRes.status === 200 && acceptRes.data.order.status === "accepted", `got ${acceptRes.status}`);
    const cancelAcceptedByCustomer = await api("PATCH", `/api/orders/${orderId}/cancel`, { cookie: customerLogin.cookie });
    check("customer cannot cancel accepted order -> 400", cancelAcceptedByCustomer.status === 400, `got ${cancelAcceptedByCustomer.status}`);
    const completeRes = await api("PATCH", `/api/orders/${orderId}/complete`, { cookie: vendorSignup.cookie });
    check("vendor completes accepted order", completeRes.status === 200 && completeRes.data.order.status === "completed", `got ${completeRes.status}`);
    const cancelCompleted = await api("PATCH", `/api/orders/${orderId}/cancel`, { cookie: customerLogin.cookie });
    check("completed order cannot be cancelled -> 400", cancelCompleted.status === 400, `got ${cancelCompleted.status}`);

    const order2Res = await api("POST", "/api/orders", {
      body: { itemId: itemIds[1], quantity: 2, deliveryDate: tomorrow, deliveryAddress: "House 2, Dhaka" },
      cookie: customerLogin.cookie,
    });
    const order2Id = order2Res.data.order?.id;
    const vendorCancel = await api("PATCH", `/api/orders/${order2Id}/cancel`, { cookie: vendorSignup.cookie });
    check("vendor can cancel incoming pending order", vendorCancel.status === 200 && vendorCancel.data.order.status === "cancelled", `got ${vendorCancel.status}`);
    const rejectGone = await api("PATCH", `/api/orders/${order2Id}/reject`, { cookie: vendorSignup.cookie });
    check("no reject endpoint/status (404 or 400)", rejectGone.status === 404 || rejectGone.status === 400, `got ${rejectGone.status}`);

    console.log("== stripe (unconfigured) + webhook-only activation ==");
    const stripeRes = await api("POST", "/api/stripe/create-checkout-session", { cookie: vendorSignup.cookie });
    check("Stripe checkout without secret -> 503 (already-premium check happens after config check)", stripeRes.status === 503, `got ${stripeRes.status}`);
    const verifyRes = await api("POST", "/api/stripe/verify-payment", { body: { sessionId: "cs_test_fake" }, cookie: vendorSignup.cookie });
    check("verify-payment endpoint removed -> 404 (webhook-only activation)", verifyRes.status === 404, `got ${verifyRes.status}`);
    const webhookRes = await fetch(`${base}/api/stripe/webhook`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    check("webhook without configured secret -> 503 (never trusted)", webhookRes.status === 503, `got ${webhookRes.status}`);
    const premStatus = await api("GET", "/api/stripe/premium-status", { cookie: vendorSignup.cookie });
    check("premium-status reflects webhook-synced DB state", premStatus.status === 200 && premStatus.data.premium === true, `got ${premStatus.status}`);
    const premStatusUser = await api("GET", "/api/stripe/premium-status", { cookie: customerLogin.cookie });
    check("premium-status is vendor-only -> 403 for user", premStatusUser.status === 403, `got ${premStatusUser.status}`);

    console.log("== verifyAdmin guard ==");
    const vendorAsAdmin = await api("GET", "/api/admin/menu-items", { cookie: vendorSignup.cookie });
    check("verifyAdmin blocks non-admin vendor -> 403", vendorAsAdmin.status === 403, `got ${vendorAsAdmin.status}`);
    const anonAdmin = await api("GET", "/api/admin/menu-items");
    check("verifyAdmin blocks unauthenticated -> 401", anonAdmin.status === 401, `got ${anonAdmin.status}`);
    const badTokenAdmin = await api("GET", "/api/admin/menu-items", { token: "invalid.token.value" });
    check("verifyAdmin invalid token -> 401 (not 500)", badTokenAdmin.status === 401, `got ${badTokenAdmin.status}`);

    console.log("== dashboards ==");
    const vDash = await api("GET", "/api/dashboard/vendor", { cookie: vendorSignup.cookie });
    check("vendor dashboard stats", vDash.status === 200 && vDash.data.stats.totalMenuItems === 4 && vDash.data.stats.approvedMenuItems === 4 && vDash.data.stats.completedOrders === 1 && vDash.data.stats.cancelledOrders === 1, JSON.stringify(vDash.data?.stats));
    const aDash = await api("GET", "/api/dashboard/admin", { cookie: adminLogin.cookie });
    check("admin dashboard stats", aDash.status === 200 && aDash.data.stats.pendingMenuItems === 0 && aDash.data.stats.premiumVendors === 1 && aDash.data.stats.completedOrders === 1, JSON.stringify(aDash.data?.stats));
    const premFilter = await api("GET", "/api/users?premium=true", { cookie: adminLogin.cookie });
    check("admin premium filter returns only premium vendor", premFilter.status === 200 && premFilter.data.users.length === 1 && premFilter.data.users[0].email === "tvendor@pizzahub.demo", JSON.stringify(premFilter.data.users?.map((u) => u.email)));
    const cDash = await api("GET", "/api/dashboard/user", { cookie: customerLogin.cookie });
    check("user dashboard stats", cDash.status === 200 && cDash.data.stats.totalOrders === 2 && cDash.data.stats.completed === 1 && cDash.data.stats.cancelled === 1, JSON.stringify(cDash.data?.stats));
  } finally {
    await new Promise((r) => server.close(r)).catch(() => {});
    const { closeDb } = require("../config/db");
    await closeDb().catch(() => {});
  }
  console.log(`\nRESULT: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  console.error("TEST CRASHED", err);
  process.exit(1);
});
