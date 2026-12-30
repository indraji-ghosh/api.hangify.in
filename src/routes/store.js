import { Hono } from 'hono';
import { addAudit, deleteEntityDoc, getDb, reloadEntity, reloadSettings, saveSettingsDoc, saveDb, upsertEntityDoc } from '../db.js';
import { requireAdmin } from '../auth.js';

export const customersRoute = new Hono();

customersRoute.get('/', (c) => {
  const db = getDb();
  return c.json({ data: db.customers, total: db.customers.length });
});

customersRoute.get('/:id', (c) => {
  const db = getDb();
  const cust = db.customers.find((cu) => cu.id === c.req.param('id'));
  if (!cust) return c.json({ error: 'Customer not found' }, 404);
  const orders = db.orders.filter((o) => o.customerId === cust.id);
  return c.json({ data: { ...cust, orders } });
});

customersRoute.patch('/:id', async (c) => {
  const db = getDb();
  const idx = db.customers.findIndex((cu) => cu.id === c.req.param('id'));
  if (idx === -1) return c.json({ error: 'Customer not found' }, 404);
  const patch = await c.req.json();
  db.customers[idx] = { ...db.customers[idx], ...patch };
  saveDb();
  addAudit(`Updated customer ${db.customers[idx].id}`);
  return c.json({ data: db.customers[idx] });
});

export const couponsRoute = new Hono();

couponsRoute.get('/', requireAdmin, (c) => {
  const db = getDb();
  return c.json({ data: db.coupons, total: db.coupons.length });
});

couponsRoute.post('/', requireAdmin, async (c) => {
  const db = getDb();
  const body = await c.req.json();
  if (!body.code?.trim()) return c.json({ error: 'Coupon code required' }, 400);
  const coupon = {
    ...body,
    id: body.id || `CPN-${Date.now()}`,
    code: body.code.trim().toUpperCase(),
    value: Number(body.value) || 0,
    minOrder: Number(body.minOrder) || 0,
    maxDiscount: Number(body.maxDiscount) || 0,
    usageCount: 0,
    revenueGenerated: 0,
    discountGiven: 0,
    ordersGenerated: 0,
    enabled: body.enabled ?? true,
  };
  db.coupons.unshift(coupon);
  saveDb();
  addAudit(`Created coupon ${coupon.code}`);
  return c.json({ data: coupon }, 201);
});

couponsRoute.post('/validate', async (c) => {
  const db = getDb();
  const { code = '', subtotal = 0 } = await c.req.json();
  const norm = code.trim().toUpperCase();
  const found = db.coupons.find((cp) => cp.code === norm && cp.enabled);
  if (!found) {
    if (norm === 'HANG10' || norm === 'FRAME10') {
      const discount = Math.round(Number(subtotal) * 0.1);
      return c.json({ valid: true, code: norm, discount });
    }
    return c.json({ valid: false, error: 'Invalid or disabled coupon code' }, 400);
  }
  if (Number(subtotal) < found.minOrder) {
    return c.json({ valid: false, error: `Minimum cart value is ₹${found.minOrder}` }, 400);
  }
  const rawDisc = found.type === 'Percentage' ? (Number(subtotal) * found.value) / 100 : found.value;
  const discount = Math.min(found.maxDiscount || rawDisc, Math.round(rawDisc));
  return c.json({ valid: true, code: found.code, discount, freeShipping: !!found.freeShipping });
});

couponsRoute.patch('/:id', requireAdmin, async (c) => {
  const db = getDb();
  const idx = db.coupons.findIndex((cp) => cp.id === c.req.param('id'));
  if (idx === -1) return c.json({ error: 'Coupon not found' }, 404);
  const patch = await c.req.json();
  db.coupons[idx] = { ...db.coupons[idx], ...patch };
  saveDb();
  return c.json({ data: db.coupons[idx] });
});

couponsRoute.delete('/:id', requireAdmin, async (c) => {
  const db = getDb();
  const id = c.req.param('id');
  db.coupons = db.coupons.filter((cp) => cp.id !== id);
  await deleteEntityDoc('coupons', id);
  return c.json({ deleted: id });
});

export const reviewsRoute = new Hono();

reviewsRoute.get('/', (c) => {
  const db = getDb();
  const productId = c.req.query('productId');
  const data = productId ? db.reviews.filter((r) => r.productId === productId) : db.reviews;
  return c.json({ data, total: data.length });
});

reviewsRoute.post('/', async (c) => {
  const db = getDb();
  const body = await c.req.json();
  const rev = {
    id: `REV-${Date.now()}`,
    productId: body.productId,
    customerName: body.customerName || 'Guest Buyer',
    rating: Math.min(5, Math.max(1, Number(body.rating || 5))),
    text: body.text || '',
    images: [],
    date: new Date().toISOString().slice(0, 10),
    status: 'Pending',
    featured: false,
    reply: '',
  };
  db.reviews.unshift(rev);
  saveDb();
  return c.json({ data: rev }, 201);
});

reviewsRoute.patch('/:id', requireAdmin, async (c) => {
  const db = getDb();
  const idx = db.reviews.findIndex((r) => r.id === c.req.param('id'));
  if (idx === -1) return c.json({ error: 'Review not found' }, 404);
  const patch = await c.req.json();
  db.reviews[idx] = { ...db.reviews[idx], ...patch };
  saveDb();
  return c.json({ data: db.reviews[idx] });
});

reviewsRoute.delete('/:id', requireAdmin, async (c) => {
  const db = getDb();
  const id = c.req.param('id');
  db.reviews = db.reviews.filter((r) => r.id !== id);
  await deleteEntityDoc('reviews', id);
  return c.json({ deleted: id });
});

export const shippingRoute = new Hono();

shippingRoute.get('/pickups', (c) => {
  const db = getDb();
  return c.json({ data: db.pickupAddresses });
});

shippingRoute.post('/pickups', async (c) => {
  const db = getDb();
  const body = await c.req.json();
  const pk = { ...body, id: `pk-${Date.now()}`, country: body.country || 'India', isDefault: false };
  db.pickupAddresses.push(pk);
  saveDb();
  addAudit(`Added pickup address ${pk.label}`);
  return c.json({ data: pk }, 201);
});

shippingRoute.get('/summary', (c) => {
  const db = getDb();
  const cnt = (s) => db.orders.filter((o) => o.shipping.status === s).length;
  return c.json({
    data: {
      provider: 'Shiprocket',
      total: db.orders.filter((o) => o.shipping.status !== 'Not Created').length,
      pending: cnt('Not Created'),
      pickupPending: cnt('Pickup Pending'),
      inTransit: cnt('In Transit') + cnt('Picked Up'),
      outForDelivery: cnt('Out for Delivery'),
      delivered: cnt('Delivered'),
      failed: cnt('Failed Delivery'),
      rto: cnt('RTO'),
      cancelled: cnt('Cancelled'),
    },
  });
});

export const settingsRoute = new Hono();

settingsRoute.get('/', async (c) => {
  await reloadSettings();
  const db = getDb();
  return c.json({ data: db.settings });
});

settingsRoute.patch('/', async (c) => {
  await reloadSettings();
  const db = getDb();
  const patch = await c.req.json();
  db.settings = {
    ...db.settings,
    ...patch,
    store: patch.store ? { ...db.settings.store, ...patch.store } : db.settings.store,
    payments: patch.payments ? { ...db.settings.payments, ...patch.payments } : db.settings.payments,
    shipping: patch.shipping ? { ...db.settings.shipping, ...patch.shipping } : db.settings.shipping,
  };
  await saveSettingsDoc(db.settings);
  addAudit('Updated store settings');
  return c.json({ data: db.settings });
});

export const analyticsRoute = new Hono();

analyticsRoute.get('/overview', (c) => {
  const db = getDb();
  const valid = db.orders.filter((o) => !['Cancelled', 'Refunded'].includes(o.status));
  const totalRevenue = valid.reduce((s, o) => s + o.payment.finalAmount, 0);
  const todayOrders = db.orders.filter((o) => o.daysAgo === 0);
  const todayRevenue = todayOrders
    .filter((o) => !['Cancelled', 'Refunded'].includes(o.status))
    .reduce((s, o) => s + o.payment.finalAmount, 0);

  return c.json({
    data: {
      totalRevenue,
      todayRevenue,
      totalOrders: db.orders.length,
      todayOrders: todayOrders.length,
      totalCustomers: db.customers.length,
      totalProducts: db.products.length,
      totalCategories: db.categories.length,
      aov: valid.length ? Math.round(totalRevenue / valid.length) : 0,
    },
  });
});

export const auditRoute = new Hono();

auditRoute.get('/', async (c) => {
  await reloadEntity('auditLogs');
  const db = getDb();
  return c.json({ data: db.auditLogs.sort((a, b) => (b.time || '').localeCompare(a.time || '')).slice(0, 200) });
});
