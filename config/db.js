const { MongoClient } = require("mongodb");

let client = null;
let db = null;
let memoryServer = null;

async function initDb() {
  if (db) return { client, db };

  const uri = process.env.MONGODB_URI;
  const dbName = process.env.DB_NAME || "pizzahub";

  if (uri) {
    client = new MongoClient(uri);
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

async function ensureIndexes(database) {
  await database.collection("menuItems").createIndex({ vendorId: 1, status: 1, isAvailable: 1 });
  await database.collection("menuItems").createIndex({ status: 1, isAvailable: 1, createdAt: -1 });
  await database.collection("menuItems").createIndex({ category: 1, status: 1 });
  await database.collection("menuItems").createIndex({ location: 1, status: 1 });

  await database.collection("orders").createIndex({ customerId: 1, createdAt: -1 });
  await database.collection("orders").createIndex({ vendorId: 1, status: 1, createdAt: -1 });
  await database.collection("orders").createIndex({ itemId: 1, customerId: 1, deliveryDate: 1 });

  await database
    .collection("transactions")
    .createIndex({ stripeEventId: 1 }, { unique: true, sparse: true });
  await database.collection("transactions").createIndex({ vendorId: 1, createdAt: -1 });

  await database
    .collection("stripeEvents")
    .createIndex({ stripeEventId: 1 }, { unique: true });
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
}

module.exports = { initDb, ensureIndexes, getDb, getClient, closeDb };
