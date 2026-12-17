// ============================================================
//  MongoDB connection — পুরো server-এ একটাই connection
//  একটা cached MongoClient promise ব্যবহার হয়, প্রতি request-এ
//  নতুন connection তৈরি হয় না, আর request শেষে connection
//  close-ও হয় না (শুধু server shutdown-এ বন্ধ হয়)।
// ============================================================
const { MongoClient } = require("mongodb");

// Single reusable MongoClient for the whole process (Assignment §15):
// the connection promise is cached, one client is shared by Better Auth
// and every API route, and it is never closed per-request. Connections are
// closed only on graceful server shutdown.
let client = null;
let db = null;
let memoryServer = null;
let initPromise = null;

async function doInitDb() {
  const uri = process.env.MONGODB_URI?.trim();
  const dbName = (process.env.DB_NAME || "pizzahub").trim();

  if (uri) {
    // Cap the pool: on Vercel every warm function instance keeps its own
    // client, so the driver default (100) could exhaust Atlas connections.
    client = new MongoClient(uri, { maxPoolSize: 10 });
    await client.connect();
    db = client.db(dbName);
    console.log(`[db] Connected to MongoDB (Atlas/provided URI), db=${dbName}`);
  } else {
    // Local development fallback only: no MONGODB_URI configured.
    // Production must set MONGODB_URI (MongoDB Atlas).
    if (process.env.NODE_ENV === "production") {
      throw new Error("MONGODB_URI is required in production");
    }
    const { MongoMemoryServer } = require("mongodb-memory-server");
    memoryServer = await MongoMemoryServer.create();
    const memUri = memoryServer.getUri(dbName);
    client = new MongoClient(memUri);
    await client.connect();
    db = client.db(dbName);
    console.log(
      `[db] WARNING: MONGODB_URI not set - using in-memory MongoDB (data lost on restart), db=${dbName}`
    );
  }

  await ensureIndexes(db);
  return { client, db };
}

function initDb() {
  if (db) return Promise.resolve({ client, db });
  if (!initPromise) {
    initPromise = doInitDb().catch((err) => {
      // Allow a later retry after a failed first attempt.
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
}

async function ensureIndexes(database) {
  await database.collection("menuItems").createIndex({ vendorId: 1, status: 1, isAvailable: 1 });
  await database.collection("menuItems").createIndex({ status: 1, isAvailable: 1, createdAt: -1 });
  await database.collection("menuItems").createIndex({ category: 1, status: 1 });

  await database.collection("orders").createIndex({ customerId: 1, createdAt: -1 });
  await database.collection("orders").createIndex({ vendorId: 1, status: 1, createdAt: -1 });
  await database.collection("orders").createIndex({ status: 1, createdAt: -1 });

  // Webhook idempotency: each Stripe event ID is processed exactly once
  await database
    .collection("stripeEvents")
    .createIndex({ stripeEventId: 1 }, { unique: true });
  await database
    .collection("transactions")
    .createIndex({ stripeEventId: 1 }, { unique: true, sparse: true });
  await database
    .collection("transactions")
    .createIndex({ stripeSessionId: 1 }, { unique: true, sparse: true });
  await database.collection("transactions").createIndex({ userId: 1, createdAt: -1 });
  await database.collection("transactions").createIndex({ vendorId: 1, createdAt: -1 });
}

function getDb() {
  if (!db) throw new Error("Database not initialized");
  return db;
}

function getClient() {
  return client;
}

async function closeDb() {
  if (client) await client.close().catch(() => {});
  if (memoryServer) await memoryServer.stop().catch(() => {});
  client = null;
  initPromise = null;
}

module.exports = { initDb, ensureIndexes, getDb, getClient, closeDb };
