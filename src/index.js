import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';
import { serve } from '@hono/node-server';
import { getDbStatus, initDb, getDb, reloadSettings } from './db.js';
import { ensureAdminAccount, requireAdmin } from './auth.js';
import authRoute from './routes/auth.js';
import ordersRoute from './routes/orders.js';
import pipelineRoute, { GENERATED_DIR, PUBLIC_GENERATED_DIR } from './routes/pipeline.js';
import uploadsRoute, { mediaRoute } from './routes/uploads.js';
import paymentsRoute from './routes/payments.js';
import analyticsV1Route from './routes/analyticsV1.js';
import { categoriesRoute, productsRoute } from './routes/catalog.js';
import {
  analyticsRoute,
  auditRoute,
  couponsRoute,
  customersRoute,
  reviewsRoute,
  settingsRoute,
  shippingRoute,
} from './routes/store.js';

const app = new Hono();

app.use('*', logger());
app.use(
  '/api/*',
  cors({
    origin: (origin) => origin || '*',
    allowMethods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization'],
  })
);

app.onError((err, c) => {
  console.error('[Hangify API Error]', err);
  return c.json({ error: err.message || 'Internal server error' }, 500);
});

let readyPromise = null;
async function ensureReady() {
  if (!readyPromise) {
    readyPromise = (async () => {
      await initDb();
      await ensureAdminAccount();
    })().catch((err) => {
      readyPromise = null;
      throw err;
    });
  }
  return readyPromise;
}

// Lazily initialize MongoDB & admin account on serverless cold starts
app.use('/api/*', async (c, next) => {
  await ensureReady();
  await next();
});

app.get('/', (c) =>
  c.json({
    name: 'Hangify API',
    framework: 'Hono',
    status: 'ok',
    database: getDbStatus(),
    endpoints: [
      '/api/health',
      '/api/products',
      '/api/categories',
      '/api/orders',
      '/api/customers',
      '/api/coupons',
      '/api/reviews',
      '/api/shipping/summary',
      '/api/analytics/overview',
      '/api/settings',
      '/api/audit-logs',
    ],
  })
);

app.get('/api/health', (c) =>
  c.json({
    status: 'ok',
    service: 'hangify-backend',
    framework: 'hono',
    database: getDbStatus(),
    freeDeliveryAbove: 799,
    courier: 'Shiprocket',
    timestamp: new Date().toISOString(),
  })
);

// Public checkout & storefront configuration (no secrets) so storefront mirrors Admin Settings live
app.get('/api/store-config', async (c) => {
  await reloadSettings();
  const db = getDb();
  const ship = db.settings?.shipping || {};
  const pay = db.settings?.payments || {};
  const store = db.settings?.store || {};
  return c.json({
    data: {
      freeShippingThreshold: Number(ship.freeShippingThreshold ?? 799),
      standardCharge: Number(ship.standardCharge ?? 79),
      codCharge: Number(pay.codCharge ?? 49),
      codEnabled: pay.codEnabled !== false,
      razorpayEnabled: pay.razorpayEnabled !== false,
      heroBanners: Array.isArray(store.heroBanners) ? store.heroBanners : [],
    },
  });
});

// Public Indian PIN code -> City / State / Area lookup (proxies India Post postalpincode.in with cache)
const pinCache = new Map();
app.get('/api/pincode/:pin', async (c) => {
  const pin = String(c.req.param('pin') || '').replace(/\D/g, '');
  if (pin.length !== 6) {
    return c.json({ error: 'Enter a valid 6-digit Indian PIN code.' }, 400);
  }
  if (pinCache.has(pin)) {
    return c.json({ data: pinCache.get(pin), cached: true });
  }
  try {
    const res = await fetch(`https://api.postalpincode.in/pincode/${pin}`, {
      signal: AbortSignal.timeout(5000),
    });
    const json = await res.json();
    const entry = Array.isArray(json) ? json[0] : null;
    if (!entry || entry.Status !== 'Success' || !Array.isArray(entry.PostOffice) || !entry.PostOffice.length) {
      return c.json({ error: 'PIN code not found. Please enter City and State manually.' }, 404);
    }
    const first = entry.PostOffice[0];
    const areas = [...new Set(entry.PostOffice.map((po) => po.Name).filter(Boolean))].slice(0, 6);
    const data = {
      pincode: pin,
      city: first.District || first.Block || first.Region || '',
      state: first.State || '',
      country: first.Country || 'India',
      areas,
    };
    pinCache.set(pin, data);
    return c.json({ data });
  } catch {
    return c.json({ error: 'Unable to reach PIN lookup service right now.' }, 502);
  }
});

app.route('/api/auth', authRoute);
app.route('/api/products', productsRoute);
app.route('/api/categories', categoriesRoute);
app.route('/api/orders', ordersRoute);
app.use('/api/customers/*', requireAdmin);
app.use('/api/customers', requireAdmin);
app.route('/api/customers', customersRoute);
app.route('/api/coupons', couponsRoute);
app.route('/api/reviews', reviewsRoute);
app.use('/api/shipping/*', requireAdmin);
app.use('/api/shipping', requireAdmin);
app.route('/api/shipping', shippingRoute);
app.use('/api/settings/*', requireAdmin);
app.use('/api/settings', requireAdmin);
app.route('/api/settings', settingsRoute);
app.use('/api/analytics/*', requireAdmin);
app.use('/api/analytics', requireAdmin);
app.route('/api/analytics', analyticsRoute);
app.use('/api/audit-logs/*', requireAdmin);
app.use('/api/audit-logs', requireAdmin);
app.route('/api/audit-logs', auditRoute);
app.route('/api/pipeline', pipelineRoute);
app.route('/api/uploads', uploadsRoute);
app.route('/api/media', mediaRoute);
app.route('/api/payments', paymentsRoute);
app.route('/api/analytics-v1', analyticsV1Route);

// Serve generated AI product assets directly from generated_products/<slug>/...
const MIME_MAP = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.json': 'application/json',
};

app.get('/generated-assets/*', (c) => {
  const rel = c.req.path.replace(/^\/generated-assets\//, '');
  const roots = [PUBLIC_GENERATED_DIR, GENERATED_DIR];
  let resolved = null;
  for (const root of roots) {
    const candidate = path.resolve(root, rel);
    if (candidate.startsWith(root) && fs.existsSync(candidate) && !fs.statSync(candidate).isDirectory()) {
      resolved = candidate;
      break;
    }
  }
  if (!resolved) {
    return c.json({ error: 'Asset not found' }, 404);
  }
  const ext = path.extname(resolved).toLowerCase();
  const data = fs.readFileSync(resolved);
  return c.body(data, 200, { 'Content-Type': MIME_MAP[ext] || 'application/octet-stream' });
});

const port = Number(process.env.PORT || 3001);

// Only start standalone HTTP listener outside Vercel Serverless
if (!process.env.VERCEL) {
  ensureReady()
    .then(() => {
      serve({ fetch: app.fetch, port }, (info) => {
        console.log(`Hangify Hono API running at http://localhost:${info.port}`);
      });
    })
    .catch((err) => {
      console.error('Failed to connect to MongoDB Atlas:', err.message);
      process.exit(1);
    });
}

export default app;
