import { Hono } from 'hono';
import { addAudit, getDb, reloadEntity, reloadSettings, upsertEntityDoc } from '../db.js';
import { trackServerPurchase } from './analyticsV1.js';
import { requireAdmin } from '../auth.js';

const ordersRoute = new Hono();

const FREE_DELIVERY_THRESHOLD = 799;
const FLAT_SHIPPING = 79;

ordersRoute.get('/', requireAdmin, async (c) => {
  await reloadEntity('orders');
  await reloadEntity('customers');
  const db = getDb();
  const q = (c.req.query('q') || '').trim().toLowerCase();
  const status = c.req.query('status') || 'All';
  const paymentStatus = c.req.query('paymentStatus') || 'All';
  const shippingStatus = c.req.query('shippingStatus') || 'All';
  const mode = c.req.query('mode') || 'All';
  const productId = c.req.query('productId') || 'All';
  const date = c.req.query('date') || '';
  const page = Math.max(1, Number(c.req.query('page') || 1));
  const pageSize = Math.min(100, Math.max(1, Number(c.req.query('pageSize') || 50)));

  const filtered = db.orders.filter((o) => {
    const cust = db.customers.find((cu) => cu.id === o.customerId);
    if (status !== 'All' && o.status !== status) return false;
    if (paymentStatus !== 'All' && o.payment.status !== paymentStatus) return false;
    if (shippingStatus !== 'All' && o.shipping.status !== shippingStatus) return false;
    if (mode === 'COD' && o.payment.method !== 'COD') return false;
    if (mode === 'Prepaid' && o.payment.method === 'COD') return false;
    if (productId !== 'All' && !o.items.some((i) => i.productId === productId)) return false;
    if (date && !o.createdAt.startsWith(date)) return false;
    if (q) {
      const hay = [
        o.id,
        cust?.name,
        cust?.phone,
        cust?.email,
        o.shipping.awb,
        ...o.items.map((i) => i.title),
      ]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  const start = (page - 1) * pageSize;
  return c.json({
    data: filtered.slice(start, start + pageSize),
    total: filtered.length,
    page,
    pageSize,
  });
});

ordersRoute.get('/:id', requireAdmin, async (c) => {
  await reloadEntity('orders');
  await reloadEntity('customers');
  const db = getDb();
  const order = db.orders.find((o) => o.id === c.req.param('id'));
  if (!order) return c.json({ error: 'Order not found' }, 404);
  const customer = db.customers.find((cu) => cu.id === order.customerId) || null;
  return c.json({ data: { ...order, customer } });
});

ordersRoute.post('/', async (c) => {
  await Promise.all([reloadEntity('orders'), reloadEntity('customers'), reloadSettings()]);
  const db = getDb();
  const body = await c.req.json();
  const items = Array.isArray(body.items) ? body.items : [];
  if (!items.length) {
    return c.json({ error: 'Order must contain at least one item' }, 400);
  }

  // Validate required customer & shipping fields for storefront checkout
  if (body.customer) {
    const cleanPhone = String(body.customer.phone || '').replace(/\D/g, '');
    const cleanPin = String(body.shippingAddress?.pincode || body.customer.pincode || '').replace(/\D/g, '');
    if (!String(body.customer.name || '').trim()) {
      return c.json({ error: 'Full name is required' }, 400);
    }
    if (cleanPhone.length < 10) {
      return c.json({ error: 'Enter a valid 10-digit mobile number' }, 400);
    }
    if (!String(body.customer.email || '').includes('@')) {
      return c.json({ error: 'Enter a valid email address' }, 400);
    }
    if (body.shippingAddress && !String(body.shippingAddress.line1 || '').trim()) {
      return c.json({ error: 'Shipping street address is required' }, 400);
    }
    if (body.shippingAddress && cleanPin.length !== 6) {
      return c.json({ error: 'Enter a valid 6-digit PIN code' }, 400);
    }
  }

  // Resolve or create real Customer record in MongoDB from checkout details
  let customerId = body.customerId || null;
  if (!customerId && body.customer?.email) {
    const emailNorm = String(body.customer.email).trim().toLowerCase();
    let existing = db.customers.find((cu) => cu.email.toLowerCase() === emailNorm);
    const addr = body.shippingAddress || {
      line1: body.customer.address || 'Provided at checkout',
      city: body.customer.city || 'Mumbai',
      state: body.customer.state || 'Maharashtra',
      pincode: body.customer.pincode || '400001',
      country: 'India',
    };
    if (!existing) {
      existing = {
        id: `CUST-${101 + db.customers.length}`,
        name: String(body.customer.name || 'Online Customer').trim(),
        email: emailNorm,
        phone: String(body.customer.phone || '').trim(),
        registeredAt: new Date().toISOString().slice(0, 10),
        status: 'Active',
        notes: 'Created from storefront checkout',
        shippingAddress: addr,
        billingAddress: addr,
      };
      db.customers.push(existing);
    } else {
      existing.name = String(body.customer.name || existing.name).trim();
      existing.phone = String(body.customer.phone || existing.phone).trim();
      existing.shippingAddress = addr;
    }
    customerId = existing.id;
  }
  if (!customerId) customerId = db.customers[0]?.id || 'CUST-101';

  // Server-authoritative item pricing from catalog where product exists
  const normalizedItems = items.map((i) => {
    const catalogProd = db.products.find((p) => p.id === (i.productId || i.id));
    const unitPrice = catalogProd ? Number(catalogProd.price) : Number(i.unitPrice ?? i.price ?? 0);
    return {
      productId: catalogProd?.id || i.productId || i.id,
      title: catalogProd?.title || i.title,
      image: catalogProd?.image || i.image,
      sku: catalogProd?.sku || i.sku || `${String(i.id || 'HG').slice(0, 6).toUpperCase()}-A4`,
      variant: i.variant || i.frameFinish || 'A4 Framed',
      size: 'A4',
      frame: 'Framed',
      qty: Math.max(1, Number(i.qty || 1)),
      unitPrice,
      discount: Number(i.discount || 0),
    };
  });

  const subtotal = normalizedItems.reduce((s, i) => s + i.unitPrice * i.qty, 0);

  // Server-side coupon validation if promoCode provided
  let couponDiscount = 0;
  let couponFreeShipping = false;
  let appliedCode = '';
  if (body.promoCode) {
    const norm = String(body.promoCode).trim().toUpperCase();
    const found = db.coupons.find((cp) => cp.code === norm && cp.enabled);
    if (found && subtotal >= found.minOrder) {
      const raw = found.type === 'Percentage' ? (subtotal * found.value) / 100 : found.value;
      couponDiscount = Math.min(found.maxDiscount || raw, Math.round(raw));
      couponFreeShipping = !!found.freeShipping;
      appliedCode = found.code;
      found.usageCount = (found.usageCount || 0) + 1;
      found.ordersGenerated = (found.ordersGenerated || 0) + 1;
      found.discountGiven = (found.discountGiven || 0) + couponDiscount;
      found.revenueGenerated = (found.revenueGenerated || 0) + Math.max(0, subtotal - couponDiscount);
    } else if (norm === 'HANG10' || norm === 'FRAME10') {
      couponDiscount = Math.round(subtotal * 0.1);
      appliedCode = norm;
    }
  } else {
    couponDiscount = Math.max(0, Number(body.couponDiscount || 0));
  }

  const freeThreshold = Number(db.settings?.shipping?.freeShippingThreshold ?? FREE_DELIVERY_THRESHOLD);
  const stdShipping = Number(db.settings?.shipping?.standardCharge ?? FLAT_SHIPPING);
  const codEnabled = db.settings?.payments?.codEnabled !== false;
  const method = body.paymentMethod || 'COD';
  if (method === 'COD' && !codEnabled) {
    return c.json({ error: 'Cash on Delivery is currently disabled.' }, 400);
  }
  const shippingCharge = subtotal > freeThreshold || couponFreeShipping ? 0 : stdShipping;
  const codCharge = method === 'COD' ? Number(db.settings?.payments?.codCharge ?? 49) : 0;
  const taxable = Math.max(0, subtotal - couponDiscount);
  const taxAmount = Math.round(taxable * 0.12);
  const finalAmount = taxable + shippingCharge + codCharge;

  const id = `HG-${2755 + db.orders.length}`;
  const now = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const customerNote = String(body.notes || '').trim();

  const order = {
    id,
    createdAt: now,
    daysAgo: 0,
    customerId,
    source: body.source || 'Website',
    isGuest: body.isGuest ?? false,
    items: normalizedItems,
    payment: {
      method,
      gateway: method === 'COD' ? 'Cash on Delivery' : 'Razorpay',
      transactionId: method === 'COD' ? 'COD-PENDING' : `TXN_${id.replace('-', '')}LIVE`,
      status: method === 'COD' ? 'Pending' : 'Paid',
      subtotal,
      productDiscount: 0,
      couponDiscount,
      couponCode: appliedCode,
      shippingCharge,
      taxAmount,
      codCharge,
      finalAmount,
      refundAmount: 0,
      refundStatus: 'None',
    },
    status: 'New',
    shipping: {
      provider: 'Shiprocket',
      service: 'Surface Express',
      status: 'Not Created',
      awb: '',
      weightKg: Number(db.settings?.shipping?.defaultWeightKg || 1.2),
      dimensions: db.settings?.shipping?.defaultDimensions || '34 × 26 × 6 cm',
      packageType: db.settings?.shipping?.defaultPackageType || 'Rigid Corner-Guard Box',
      pickupAddressId: db.pickupAddresses[0]?.id || 'pk-1',
      mode: 'Surface',
      shippingCost: 0,
      pickupScheduled: false,
      rtoReason: '',
      history: [],
    },
    notes: customerNote ? [{ text: `Customer note: ${customerNote}`, by: 'Customer', time: now }] : [],
    timeline: [
      { title: method === 'COD' ? 'COD order placed via storefront checkout' : 'Order placed via storefront checkout', time: now, by: 'Customer' },
      ...(appliedCode ? [{ title: `Coupon ${appliedCode} applied (−₹${couponDiscount})`, time: now, by: 'System' }] : []),
      ...(method === 'COD' ? [] : [{ title: 'Payment received', time: now, by: 'Razorpay' }]),
    ],
  };

  db.orders.unshift(order);
  const custObj = db.customers.find((cu) => cu.id === customerId);
  await Promise.all([
    upsertEntityDoc('orders', order),
    ...(custObj ? [upsertEntityDoc('customers', custObj)] : []),
    trackServerPurchase(order, body.tracking || {}),
  ]);
  addAudit(`New order ${id} placed (₹${finalAmount})`, 'Storefront');
  return c.json({ data: order }, 201);
});

ordersRoute.patch('/:id', requireAdmin, async (c) => {
  const db = getDb();
  const idx = db.orders.findIndex((o) => o.id === c.req.param('id'));
  if (idx === -1) return c.json({ error: 'Order not found' }, 404);
  const patch = await c.req.json();
  const prev = db.orders[idx];
  const updated = {
    ...prev,
    ...patch,
    payment: patch.payment ? { ...prev.payment, ...patch.payment } : prev.payment,
    shipping: patch.shipping ? { ...prev.shipping, ...patch.shipping } : prev.shipping,
  };
  db.orders[idx] = updated;
  await upsertEntityDoc('orders', updated);
  if (patch.status && patch.status !== prev.status) {
    addAudit(`Updated order ${prev.id} status to ${patch.status}`);
  }
  return c.json({ data: updated });
});

ordersRoute.post('/bulk', requireAdmin, async (c) => {
  const db = getDb();
  const { ids = [], action, status } = await c.req.json();
  if (!Array.isArray(ids) || !ids.length) {
    return c.json({ error: 'No order IDs supplied' }, 400);
  }
  let updated = 0;
  const now = new Date().toLocaleString();
  const changed = [];
  db.orders = db.orders.map((o) => {
    if (!ids.includes(o.id)) return o;
    if (action === 'cancel' && !['Delivered', 'Refunded'].includes(o.status)) {
      updated++;
      const next = {
        ...o,
        status: 'Cancelled',
        shipping: { ...o.shipping, status: 'Cancelled' },
        timeline: [...o.timeline, { title: 'Order cancelled (bulk)', time: now, by: 'Admin' }],
      };
      changed.push(next);
      return next;
    }
    if (action === 'status' && status) {
      updated++;
      const next = {
        ...o,
        status,
        timeline: [...o.timeline, { title: `Bulk updated to ${status}`, time: now, by: 'Admin' }],
      };
      changed.push(next);
      return next;
    }
    return o;
  });
  await Promise.all(changed.map((doc) => upsertEntityDoc('orders', doc)));
  addAudit(`Bulk action "${action}" applied to ${updated} order(s)`);
  return c.json({ updated });
});

ordersRoute.post('/:id/shipment', requireAdmin, async (c) => {
  const db = getDb();
  const order = db.orders.find((o) => o.id === c.req.param('id'));
  if (!order) return c.json({ error: 'Order not found' }, 404);
  const body = await c.req.json().catch(() => ({}));
  const awb = `SR${Math.floor(10000000 + Math.random() * 89999999)}`;
  const now = new Date().toLocaleString();

  order.status = order.status === 'New' || order.status === 'Confirmed' ? 'Ready to ship' : order.status;
  order.shipping = {
    ...order.shipping,
    provider: 'Shiprocket',
    weightKg: Number(body.weightKg || order.shipping.weightKg || 1.2),
    dimensions: body.dimensions || order.shipping.dimensions,
    packageType: body.packageType || order.shipping.packageType,
    mode: body.mode || order.shipping.mode || 'Surface',
    pickupAddressId: body.pickupAddressId || order.shipping.pickupAddressId,
    awb,
    status: 'Pickup Pending',
    pickupScheduled: true,
    shippingCost: Number(body.shippingCost || 58),
    history: [
      { label: 'Shipment created', time: now, detail: 'Shiprocket API adapter' },
      { label: 'Pickup scheduled', time: now, detail: `AWB ${awb}` },
    ],
  };
  order.timeline.push({ title: `Shipment created · AWB ${awb} (Shiprocket)`, time: now, by: 'Admin' });
  await upsertEntityDoc('orders', order);
  addAudit(`Created Shiprocket shipment ${awb} for ${order.id}`);
  return c.json({ data: order });
});

ordersRoute.post('/:id/refund', requireAdmin, async (c) => {
  const db = getDb();
  const order = db.orders.find((o) => o.id === c.req.param('id'));
  if (!order) return c.json({ error: 'Order not found' }, 404);
  const now = new Date().toLocaleString();
  order.status = 'Refunded';
  order.payment.status = 'Refunded';
  order.payment.refundAmount = order.payment.finalAmount;
  order.payment.refundStatus = 'Completed';
  order.timeline.push({ title: `Refunded ₹${order.payment.finalAmount}`, time: now, by: 'Admin' });
  await upsertEntityDoc('orders', order);
  addAudit(`Refunded ₹${order.payment.finalAmount} for ${order.id}`);
  return c.json({ data: order });
});

export default ordersRoute;
