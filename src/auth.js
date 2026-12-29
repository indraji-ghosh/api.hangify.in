import crypto from 'node:crypto';
import { getCollection } from './db.js';

const ADMIN_DOC_ID = 'auth:admin';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

export function verifyPassword(password, stored) {
  if (!stored || !stored.includes(':')) return false;
  const [salt, expectedHex] = stored.split(':');
  const actualBuf = crypto.scryptSync(password, salt, 64);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (actualBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export async function ensureAdminAccount() {
  const col = getCollection();
  const existing = await col.findOne({ _id: ADMIN_DOC_ID });
  if (existing) return existing;

  const email = (process.env.ADMIN_EMAIL || 'admin@hangify.in').trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD || 'ChangeMe@2027';
  const doc = {
    _id: ADMIN_DOC_ID,
    entity: 'auth',
    payload: {
      name: 'Nilan Verma',
      email,
      role: 'Super Admin',
      passwordHash: hashPassword(password),
      updatedAt: new Date().toISOString(),
    },
    updatedAt: new Date().toISOString(),
  };
  await col.insertOne(doc);
  console.log(`Initialized admin account in MongoDB (${email})`);
  return doc;
}

export async function getAdminAccount() {
  const col = getCollection();
  let doc = await col.findOne({ _id: ADMIN_DOC_ID });
  if (!doc) doc = await ensureAdminAccount();
  return doc.payload;
}

export async function updateAdminPassword(newPassword) {
  const col = getCollection();
  const current = await getAdminAccount();
  const updated = {
    ...current,
    passwordHash: hashPassword(newPassword),
    updatedAt: new Date().toISOString(),
  };
  await col.updateOne(
    { _id: ADMIN_DOC_ID },
    { $set: { payload: updated, updatedAt: new Date().toISOString() } },
    { upsert: true }
  );
  // Revoke all existing sessions so old tokens stop working
  await col.deleteMany({ entity: 'authSession' });
  return updated;
}

export async function createSession(admin) {
  const col = getCollection();
  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashToken(rawToken);
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS).toISOString();

  await col.insertOne({
    _id: `session:${tokenHash}`,
    entity: 'authSession',
    payload: {
      tokenHash,
      email: admin.email,
      role: admin.role,
      name: admin.name,
      createdAt: new Date().toISOString(),
      expiresAt,
    },
    updatedAt: new Date().toISOString(),
  });

  return { token: rawToken, expiresAt };
}

export async function findValidSession(rawToken) {
  if (!rawToken) return null;
  const col = getCollection();
  const tokenHash = hashToken(rawToken);
  const doc = await col.findOne({ _id: `session:${tokenHash}`, entity: 'authSession' });
  if (!doc) return null;
  if (new Date(doc.payload.expiresAt).getTime() <= Date.now()) {
    await col.deleteOne({ _id: doc._id });
    return null;
  }
  return doc.payload;
}

export async function revokeSession(rawToken) {
  if (!rawToken) return;
  const col = getCollection();
  await col.deleteOne({ _id: `session:${hashToken(rawToken)}` });
}

export function extractToken(c) {
  const auth = c.req.header('authorization') || '';
  if (auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  return (c.req.header('x-admin-token') || '').trim();
}

export async function requireAdmin(c, next) {
  const token = extractToken(c);
  const session = await findValidSession(token);
  if (!session) {
    return c.json({ error: 'Unauthorized — please sign in as admin' }, 401);
  }
  c.set('admin', { name: session.name, email: session.email, role: session.role });
  await next();
}
