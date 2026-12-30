import { MongoClient } from 'mongodb';
import {
  DEFAULT_PICKUP_ADDRESSES,
  SEED_CATEGORIES,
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

function buildEmptyStore() {
  return {
    products: [],
    categories: structuredClone(SEED_CATEGORIES),
    customers: [],
    orders: [],
    coupons: [],
    reviews: [],
    pickupAddresses: structuredClone(DEFAULT_PICKUP_ADDRESSES),
    settings: structuredClone(SEED_SETTINGS),
    auditLogs: [],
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
  // IMPORTANT: Never run deleteMany({ _id: { $nin: keepIds } }) here!
  // On serverless (Vercel), warm instances have partial caches and would silently
  // wipe newly added products/orders created on another instance.
  // Use deleteEntityDoc(entityKey, id) for explicit human deletions.
}

export async function upsertEntityDoc(entityKey, item) {
  if (!collection || !item?.id) return;
  const doc = {
    _id: `${entityKey}:${item.id}`,
    entity: entityKey,
    payload: item,
    updatedAt: new Date().toISOString(),
  };
  await collection.replaceOne({ _id: doc._id }, doc, { upsert: true });
}

export async function deleteEntityDoc(entityKey, id) {
  if (!collection || !id) return;
  await collection.deleteOne({ _id: `${entityKey}:${id}` });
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
      cache = buildEmptyStore();
      await flushToMongo(cache);
      console.log(`Initialized clean MongoDB ${dbName}.${collectionName} (zero demo orders/customers/reviews)`);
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

export async function reloadEntity(entityKey) {
  if (!collection || !cache || !ARRAY_KEYS.includes(entityKey)) return;
  const docs = await collection.find({ entity: entityKey }).toArray();
  cache[entityKey] = docs.map((d) => d.payload).filter(Boolean);
}

export async function reloadSettings() {
  if (!collection || !cache) return;
  const doc = await collection.findOne({ _id: 'settings:default' });
  if (doc?.payload) cache.settings = doc.payload;
}

export async function saveSettingsDoc(settings) {
  if (!collection) return;
  await collection.replaceOne(
    { _id: 'settings:default' },
    { _id: 'settings:default', entity: 'settings', payload: settings, updatedAt: new Date().toISOString() },
    { upsert: true }
  );
}

export function getDbStatus() {
  return dbStatus;
}

export function saveDb() {
  if (!cache) return Promise.resolve(null);
  const snapshot = structuredClone(cache);
  const p = syncQueue
    .then(() => flushToMongo(snapshot))
    .catch((err) => console.error('[MongoDB sync error]', err.message));
  syncQueue = p;
  return p;
}

export function addAudit(action, actor = 'Admin') {
  const db = getDb();
  const entry = {
    id: `LOG-${Date.now()}-${Math.floor(Math.random() * 999)}`,
    time: new Date().toISOString().slice(0, 16).replace('T', ' '),
    actor,
    action,
  };
  db.auditLogs.unshift(entry);
  db.auditLogs = db.auditLogs.slice(0, 200);
  // Persist only this audit entry — never flush stale full caches
  upsertEntityDoc('auditLogs', entry).catch((err) => console.error('[Audit write error]', err.message));
}
