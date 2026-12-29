import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';
import { serve } from '@hono/node-server';
import { getDbStatus, initDb } from './db.js';
import { ensureAdminAccount, requireAdmin } from './auth.js';
import authRoute from './routes/auth.js';
import ordersRoute from './routes/orders.js';
import pipelineRoute, { GENERATED_DIR, PUBLIC_GENERATED_DIR } from './routes/pipeline.js';
import uploadsRoute from './routes/uploads.js';
import magicCheckoutRoute from './routes/magicCheckout.js';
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
// Skip blocking cold-start DB init on /shipping-info so Razorpay's strict timeout never fails
app.use('/api/*', async (c, next) => {
  if (/^\/api\/magic-checkout\/shipping[-_]info\/?$/.test(c.req.path)) {
    return next();
  }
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
app.route('/api/magic-checkout', magicCheckoutRoute);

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
