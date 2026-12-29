import { MongoClient } from 'mongodb';
import {
  DEFAULT_PICKUP_ADDRESSES,
  SEED_AUDIT_LOGS,
  SEED_CATEGORIES,
  SEED_COUPONS,
  SEED_CUSTOMERS,
  SEED_ORDERS,
  SEED_PRODUCTS,
  SEED_REVIEWS,
  SEED_SETTINGS,
} from './seedData.js';

const ARRAY_KEYS = [
  'products',
  'categories',
  'customers',
  'orders',
  'coupons',
  'reviews',
  'pickupAddresses',
  'auditLogs',
];

function buildSeed() {
  return {
    products: structuredClone(SEED_PRODUCTS),
    categories: structuredClone(SEED_CATEGORIES),
    customers: structuredClone(SEED_CUSTOMERS),
    orders: structuredClone(SEED_ORDERS),
    coupons: structuredClone(SEED_COUPONS),
    reviews: structuredClone(SEED_REVIEWS),
    pickupAddresses: structuredClone(DEFAULT_PICKUP_ADDRESSES),
    settings: structuredClone(SEED_SETTINGS),
    auditLogs: structuredClone(SEED_AUDIT_LOGS),
  };
}

let client = null;
let collection = null;
let cache = null;
let dbName = process.env.MONGODB_DB || 'hangify';
let collectionName = process.env.MONGODB_COLLECTION || 'hangify';
let dbStatus = { connected: false, mode: 'disconnected', db: dbName, collection: collectionName };
let syncQueue = Promise.resolve();

function toDocuments(state) {
  const docs = [];
  for (const key of ARRAY_KEYS) {
    for (const item of state[key] || []) {
      docs.push({
        _id: `${key}:${item.id}`,
        entity: key,
        payload: item,
        updatedAt: new Date().toISOString(),
      });
    }
  }
  docs.push({
    _id: 'settings:default',
    entity: 'settings',
    payload: state.settings,
    updatedAt: new Date().toISOString(),
  });
  return docs;
}

function fromDocuments(docs) {
  const state = {
    products: [],
    categories: [],
    customers: [],
    orders: [],
    coupons: [],
    reviews: [],
    pickupAddresses: [],
    settings: structuredClone(SEED_SETTINGS),
    auditLogs: [],
  };
  for (const doc of docs) {
    if (doc.entity === 'settings') {
      state.settings = doc.payload;
    } else if (ARRAY_KEYS.includes(doc.entity) && doc.payload) {
      state[doc.entity].push(doc.payload);
    }
  }
  return state;
}

async function flushToMongo(snapshot) {
  if (!collection) return;
  const docs = toDocuments(snapshot);
  const keepIds = docs.map((d) => d._id);
  const ops = docs.map((doc) => ({
    replaceOne: {
      filter: { _id: doc._id },
      replacement: doc,
      upsert: true,
    },
  }));
  if (ops.length) {
    await collection.bulkWrite(ops, { ordered: false });
  }
  await collection.deleteMany({
    _id: { $nin: keepIds },
    entity: { $nin: ['auth', 'authSession', 'pipelineJob', 'magicSession', 'magicDebug'] },
  });
}

export function getCollection() {
  if (!collection) throw new Error('MongoDB collection not initialized yet');
  return collection;
}

let initPromise = null;

export async function initDb() {
  if (cache && collection) return;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const uri = process.env.MONGODB_URI;
    dbName = process.env.MONGODB_DB || 'hangify';
    collectionName = process.env.MONGODB_COLLECTION || 'hangify';

    if (!uri) {
      throw new Error('MONGODB_URI is missing in environment variables');
    }

    client = new MongoClient(uri, { serverSelectionTimeoutMS: 10000 });
    await client.connect();
    const db = client.db(dbName);
    collection = db.collection(collectionName);

    // Quick index for clean entity lookups inside hangify.hangify
    await collection.createIndex({ entity: 1 });

    const existingCount = await collection.countDocuments();
    if (existingCount === 0) {
      cache = buildSeed();
      await flushToMongo(cache);
      console.log(`Seeded MongoDB ${dbName}.${collectionName} with ${toDocuments(cache).length} documents`);
    } else {
      const docs = await collection.find({ entity: { $nin: ['auth', 'authSession', 'pipelineJob', 'magicSession'] } }).toArray();
      cache = fromDocuments(docs);
      console.log(`Loaded ${docs.length} documents from MongoDB ${dbName}.${collectionName}`);
    }

    dbStatus = {
      connected: true,
      mode: 'mongodb',
      db: dbName,
      collection: collectionName,
    };
  })().catch((err) => {
    initPromise = null;
    throw err;
  });

  return initPromise;
}

export function getDb() {
  if (!cache) {
    throw new Error('Database not initialized yet. Call initDb() first.');
  }
  return cache;
}

export function getDbStatus() {
  return dbStatus;
}

export function saveDb() {
  if (!cache) return null;
  const snapshot = structuredClone(cache);
  syncQueue = syncQueue
    .then(() => flushToMongo(snapshot))
    .catch((err) => console.error('[MongoDB sync error]', err.message));
  return cache;
}

export function addAudit(action, actor = 'Admin') {
  const db = getDb();
  db.auditLogs.unshift({
    id: `LOG-${Date.now()}`,
    time: new Date().toISOString().slice(0, 16).replace('T', ' '),
    actor,
    action,
  });
  db.auditLogs = db.auditLogs.slice(0, 200);
  saveDb();
}
