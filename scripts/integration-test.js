/**
 * Integration test: boots the API in-process against in-memory MongoDB,
 * exercises auth, JWT, roles, menu approval, free-plan limit, orders,
 * and unconfigured Stripe/ImgBB behaviour. Run: npm test
 */
require("dotenv").config();

const base = "http://localhost:5000";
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
    check("admin signup defaults to customer role", adminSignup.data?.user?.role === "customer", JSON.stringify(adminSignup.data?.user));
    const sneaky = await api("POST", "/api/auth/sign-up/email", {
      body: { name: "Sneaky", email: "sneaky@pizzahub.demo", password: "Customer123", role: "admin" },
    });
    check("public admin registration sanitized to customer", sneaky.data?.user?.role === "customer", JSON.stringify(sneaky.data?.user));
    await db.collection("user").updateOne({ email: "tadmin@pizzahub.demo" }, { $set: { role: "admin" } });
    const adminLogin = await api("POST", "/api/auth/sign-in/email", {
      body: { email: "tadmin@pizzahub.demo", password: "Admin123" },
    });
    const vendorSignup = await api("POST", "/api/auth/sign-up/email", {
      body: { name: "T Vendor", email: "tvendor@pizzahub.demo", password: "Vendor123", role: "vendor", businessName: "Test Kitchen" },
    });
    check("vendor signup keeps vendor role", vendorSignup.data?.user?.role === "vendor");
    const customerLogin = await api("POST", "/api/auth/sign-in/email", {
      body: { email: "sneaky@pizzahub.demo", password: "Customer123" },
    });

    const meBad = await api("GET", "/api/users/me", { token: "invalid.token.value" });
    check("invalid JWT -> 401", meBad.status === 401, `got ${meBad.status}`);
    const vendorAsCustomer = await api("POST", "/api/menu-items", {
      body: { itemName: "X Pizza", category: "Classic Pizzas", description: "x desc here", price: 100, location: "Dhaka", images: ["https://example.com/a.jpg"] },
      cookie: customerLogin.cookie,
    });
    check("customer cannot create menu item -> 403", vendorAsCustomer.status === 403, `got ${vendorAsCustomer.status}`);

    const tokenRes = await fetch(`${base}/api/auth/token`, { headers: { cookie: vendorSignup.cookie, origin: "http://localhost:3000" } });
    const tokenBody = await tokenRes.json().catch(() => ({}));
    check("JWT issued via /api/auth/token", tokenRes.status === 200 && !!tokenBody.token, `got ${tokenRes.status}`);
    const meJwt = await api("GET", "/api/users/me", { token: tokenBody.token });
    check("JWT verified by middleware -> 200", meJwt.status === 200 && meJwt.data.user.role === "vendor", `got ${meJwt.status}`);

    const escalate = await api("PATCH", "/api/users/profile", {
      body: { name: "Sneaky Renamed", role: "admin", subscriptionPlan: "premium" },
      cookie: customerLogin.cookie,
    });
    check("profile patch cannot escalate role/premium", escalate.data?.user?.role === "customer" && escalate.data?.user?.subscriptionPlan === "free", JSON.stringify(escalate.data?.user));

    console.log("== menu + approval + free limit ==");
    const itemBodies = [500, 300, 400, 200].map((price, i) => ({
      itemName: `Test Item ${i + 1}`, category: "Classic Pizzas", description: `Description number ${i + 1} here`,
      price, location: "Dhaka", images: ["https://example.com/a.jpg"],
    }));
    const itemIds = [];
    for (const b of itemBodies) {
      const r = await api("POST", "/api/menu-items", { body: b, cookie: vendorSignup.cookie });
      check(`create pending item ${b.itemName}`, r.status === 201 && r.data.item.status === "pending", `got ${r.status} ${JSON.stringify(r.data)}`);
      itemIds.push(r.data.item?.id);
    }
    const publicBefore = await api("GET", "/api/menu-items");
    check("pending items hidden from public list", publicBefore.data.items.length === 0, JSON.stringify(publicBefore.data.items?.length));
    for (let i = 0; i < 3; i++) {
      const r = await api("PATCH", `/api/admin/menu-items/${itemIds[i]}/approve`, { cookie: adminLogin.cookie });
      check(`admin approves item ${i + 1}`, r.status === 200 && r.data.item.status === "approved", `got ${r.status}`);
    }
    const approve4th = await api("PATCH", `/api/admin/menu-items/${itemIds[3]}/approve`, { cookie: adminLogin.cookie });
    check("4th approval blocked by free limit (403 FREE_LIMIT_EXCEEDED)", approve4th.status === 403 && approve4th.data.code === "FREE_LIMIT_EXCEEDED", `got ${approve4th.status} ${JSON.stringify(approve4th.data)}`);
    const publicAfter = await api("GET", "/api/menu-items?sort=price-asc");
    check("public list returns 3 approved sorted price-asc", publicAfter.data.items.length === 3 && publicAfter.data.items[0].price === 300, JSON.stringify(publicAfter.data.items?.map((i) => i.price)));
    const searchRes = await api("GET", "/api/menu-items?search=Item%202");
    check("search finds item by name", searchRes.data.items.length === 1 && searchRes.data.items[0].itemName === "Test Item 2");
    const priceRes = await api("GET", "/api/menu-items?minPrice=450&maxPrice=600");
    check("price range filter", priceRes.data.items.length === 1 && priceRes.data.items[0].price === 500, JSON.stringify(priceRes.data.items?.map((i) => i.price)));

    console.log("== orders ==");
    const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
    const orderRes = await api("POST", "/api/orders", {
      body: { itemId: itemIds[0], deliveryDate: tomorrow, deliveryAddress: "House 1, Dhaka", message: "hi", itemPrice: 1 },
      cookie: customerLogin.cookie,
    });
    check("customer order uses server price (not frontend 1)", orderRes.status === 201 && orderRes.data.order.itemPrice === 500 && orderRes.data.order.status === "pending", `got ${orderRes.status} ${JSON.stringify(orderRes.data)}`);
    const orderId = orderRes.data.order?.id;
    const dupRes = await api("POST", "/api/orders", {
      body: { itemId: itemIds[0], deliveryDate: tomorrow, deliveryAddress: "House 1, Dhaka" },
      cookie: customerLogin.cookie,
    });
    check("duplicate active order -> 409", dupRes.status === 409, `got ${dupRes.status}`);
    const otherCustomerOrderView = await api("GET", `/api/orders/${orderId}`, { cookie: vendorSignup.cookie });
    check("vendor can view own incoming order", otherCustomerOrderView.status === 200);
    const acceptRes = await api("PATCH", `/api/orders/${orderId}/accept`, { cookie: vendorSignup.cookie });
    check("vendor accepts pending order", acceptRes.status === 200 && acceptRes.data.order.status === "accepted", `got ${acceptRes.status}`);
    const cancelAccepted = await api("PATCH", `/api/orders/${orderId}/cancel`, { cookie: customerLogin.cookie });
    check("customer cannot cancel accepted order -> 400", cancelAccepted.status === 400, `got ${cancelAccepted.status}`);
    const acceptAgain = await api("PATCH", `/api/orders/${orderId}/accept`, { cookie: vendorSignup.cookie });
    check("repeated accept -> 400", acceptAgain.status === 400, `got ${acceptAgain.status}`);

    console.log("== stripe/imgbb unconfigured ==");
    const stripeRes = await api("POST", "/api/stripe/create-checkout-session", { cookie: vendorSignup.cookie });
    check("Stripe checkout without keys -> 503 (no fake activation)", stripeRes.status === 503, `got ${stripeRes.status}`);
    const form = new FormData();
    form.append("image", new Blob(["fake"], { type: "image/png" }), "x.png");
    const uploadRes = await fetch(`${base}/api/upload/image`, { method: "POST", headers: { cookie: vendorSignup.cookie }, body: form });
    check("ImgBB upload without key -> 503", uploadRes.status === 503, `got ${uploadRes.status}`);
    const webhookRes = await fetch(`${base}/api/stripe/webhook`, { method: "POST", headers: { "content-type": "application/json", "stripe-signature": "bad" }, body: "{}" });
    check("webhook without config -> 503 (never trusted)", webhookRes.status === 503, `got ${webhookRes.status}`);

    console.log("== dashboards ==");
    const vDash = await api("GET", "/api/dashboard/vendor", { cookie: vendorSignup.cookie });
    check("vendor dashboard stats", vDash.status === 200 && vDash.data.stats.totalMenuItems === 4 && vDash.data.stats.activeMenuItems === 3, JSON.stringify(vDash.data?.stats));
    const aDash = await api("GET", "/api/dashboard/admin", { cookie: adminLogin.cookie });
    check("admin dashboard stats", aDash.status === 200 && aDash.data.stats.pendingMenuItems === 1, JSON.stringify(aDash.data?.stats));
    const cDash = await api("GET", "/api/dashboard/customer", { cookie: customerLogin.cookie });
    check("customer dashboard stats", cDash.status === 200 && cDash.data.stats.accepted === 1, JSON.stringify(cDash.data?.stats));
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
