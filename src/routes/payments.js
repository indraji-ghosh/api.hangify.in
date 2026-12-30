import crypto from 'node:crypto';
import { Hono } from 'hono';
import { addAudit, getCollection, getDb, reloadEntity, reloadSettings, upsertEntityDoc } from '../db.js';
import { trackServerPurchase } from './analyticsV1.js';

const paymentsRoute = new Hono();

const FREE_DELIVERY_THRESHOLD = 799;
const FLAT_SHIPPING_INR = 79;
const RAZORPAY_API = 'https://api.razorpay.com/v1';

function getConfig() {
  const keyId = (process.env.RAZORPAY_KEY_ID || '').trim();
  const keySecret = (process.env.RAZORPAY_KEY_SECRET || '').trim();
  return {
    keyId,
    keySecret,
    configured: Boolean(keyId && keySecret),
  };
}

function authHeader(keyId, keySecret) {
  return `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`;
}

function timingSafeHexEqual(expected, received) {
  if (!expected || !received) return false;
  const a = Buffer.from(String(expected), 'utf8');
  const b = Buffer.from(String(received), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function computeOrderAmounts(db, rawItems, promoCode = '') {
  const normalizedItems = rawItems.map((i) => {
    const catalogProd = db.products.find((p) => p.id === (i.productId || i.id));
    const unitPrice = catalogProd ? Number(catalogProd.price) : Math.max(99, Number(i.unitPrice ?? i.price ?? 0));
    return {
      productId: catalogProd?.id || i.productId || i.id,
      title: catalogProd?.title || i.title || 'Hangify A4 Framed Poster',
      image: catalogProd?.image || i.image || '/images/prod_porsche_setup.jpg',
      sku: catalogProd?.sku || i.sku || `HG-${String(i.id || 'A4').slice(0, 6).toUpperCase()}`,
      variant: i.variant || i.frameFinish || 'Matte Black',
      size: 'A4',
      frame: 'Framed',
      qty: Math.max(1, Number(i.qty || 1)),
      unitPrice,
      discount: 0,
    };
  });

  const subtotal = normalizedItems.reduce((s, i) => s + i.unitPrice * i.qty, 0);

  let couponDiscount = 0;
  let couponFreeShipping = false;
  let appliedCode = '';
  const norm = String(promoCode || '').trim().toUpperCase();
  if (norm) {
    const found = (db.coupons || []).find((cp) => cp.code?.toUpperCase() === norm && cp.enabled);
    if (found && subtotal >= Number(found.minOrder || 0)) {
      const raw = found.type === 'Percentage' ? (subtotal * Number(found.value)) / 100 : Number(found.value);
      couponDiscount = Math.min(Number(found.maxDiscount || raw) || raw, Math.round(raw));
      couponFreeShipping = Boolean(found.freeShipping);
      appliedCode = found.code;
    } else if (norm === 'HANG10' || norm === 'FRAME10') {
      couponDiscount = Math.round(subtotal * 0.1);
      appliedCode = norm;
    }
  }

  const freeThreshold = Number(db.settings?.shipping?.freeShippingThreshold ?? FREE_DELIVERY_THRESHOLD);
  const stdShipping = Number(db.settings?.shipping?.standardCharge ?? FLAT_SHIPPING_INR);
  const shippingCharge = subtotal > freeThreshold || couponFreeShipping ? 0 : stdShipping;
  const taxable = Math.max(0, subtotal - couponDiscount);
  const taxAmount = Math.round(taxable * 0.12);
  const finalAmount = taxable + shippingCharge;

  return {
    normalizedItems,
    subtotal,
    couponDiscount,
    appliedCode,
    shippingCharge,
    taxAmount,
    finalAmount,
  };
}

// Public readiness status (never exposes secret)
paymentsRoute.get('/razorpay/status', (c) => {
  const cfg = getConfig();
  return c.json({
    provider: 'razorpay',
    configured: cfg.configured,
    keyId: cfg.configured ? cfg.keyId : null,
  });
});

// Create standard Razorpay order using server-authoritative catalog pricing
paymentsRoute.post('/razorpay/create-order', async (c) => {
  const cfg = getConfig();
  if (!cfg.configured) {
    return c.json({ error: 'Razorpay API keys are not configured on the server.' }, 503);
  }

  await reloadSettings();
  const db = getDb();
  const body = await c.req.json();
  const rawItems = Array.isArray(body.items) ? body.items : [];
  if (!rawItems.length) {
    return c.json({ error: 'Your bag is empty.' }, 400);
  }

  const customer = body.customer || {};
  const shippingAddress = body.shippingAddress || {};
  const cleanPhone = String(customer.phone || '').replace(/\D/g, '');
  const cleanPin = String(shippingAddress.pincode || '').replace(/\D/g, '');

  if (!String(customer.name || '').trim()) return c.json({ error: 'Full name is required.' }, 400);
  if (cleanPhone.length < 10) return c.json({ error: 'Enter a valid 10-digit mobile number.' }, 400);
  if (!String(customer.email || '').includes('@')) return c.json({ error: 'Enter a valid email address.' }, 400);
  if (!String(shippingAddress.line1 || '').trim()) return c.json({ error: 'Shipping address is required.' }, 400);
  if (cleanPin.length !== 6) return c.json({ error: 'Enter a valid 6-digit PIN code.' }, 400);

  const calc = computeOrderAmounts(db, rawItems, body.promoCode);
  const amountPaise = Math.round(calc.finalAmount * 100);
  if (amountPaise < 100) {
    return c.json({ error: 'Order amount must be at least ₹1.' }, 400);
  }

  const rzpRes = await fetch(`${RAZORPAY_API}/orders`, {
    method: 'POST',
    headers: {
      Authorization: authHeader(cfg.keyId, cfg.keySecret),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      amount: amountPaise,
      currency: 'INR',
      receipt: `hg_${Date.now()}`,
      notes: {
        store: 'Hangify',
        customerName: String(customer.name).trim().slice(0, 60),
        customerEmail: String(customer.email).trim().slice(0, 80),
      },
    }),
  });

  const rzpJson = await rzpRes.json().catch(() => ({}));
  if (!rzpRes.ok || !rzpJson.id) {
    return c.json(
      { error: rzpJson.error?.description || `Razorpay order creation failed (${rzpRes.status})` },
      502
    );
  }

  return c.json({
    order_id: rzpJson.id,
    key_id: cfg.keyId,
    amount: rzpJson.amount,
    currency: rzpJson.currency,
    finalAmount: calc.finalAmount,
  });
});

// Verify Razorpay HMAC-SHA256 signature and save Paid order in MongoDB
paymentsRoute.post('/razorpay/verify', async (c) => {
  const cfg = getConfig();
  if (!cfg.configured) {
    return c.json({ error: 'Razorpay API keys are not configured on the server.' }, 503);
  }

  const body = await c.req.json();
  const {
    razorpay_order_id,
    razorpay_payment_id,
    razorpay_signature,
    items = [],
    customer = {},
    shippingAddress = {},
    promoCode = '',
    notes = '',
  } = body;

  if (!razorpay_order_id || !razorpay_payment_id || !razorpay_signature) {
    return c.json({ error: 'Missing Razorpay payment verification fields.' }, 400);
  }

  const expected = crypto
    .createHmac('sha256', cfg.keySecret)
    .update(`${razorpay_order_id}|${razorpay_payment_id}`)
    .digest('hex');

  if (!timingSafeHexEqual(expected, razorpay_signature)) {
    return c.json({ error: 'Payment signature verification failed.' }, 400);
  }

  await reloadEntity('orders');
  await reloadEntity('customers');
  await reloadSettings();
  const db = getDb();

  // Idempotency: return existing order if already recorded
  const existing = db.orders.find(
    (o) =>
      o.payment?.transactionId === razorpay_payment_id ||
      o.payment?.razorpayOrderId === razorpay_order_id
  );
  if (existing) {
    return c.json({ verified: true, duplicate: true, data: existing });
  }

  // Upsert customer in MongoDB
  const emailNorm = String(customer.email || '').trim().toLowerCase();
  let custDoc = db.customers.find((cu) => cu.email.toLowerCase() === emailNorm);
  const addr = {
    line1: String(shippingAddress.line1 || '').trim(),
    city: String(shippingAddress.city || '').trim(),
    state: String(shippingAddress.state || 'Maharashtra').trim(),
    pincode: String(shippingAddress.pincode || '').trim(),
    country: 'India',
  };
  if (!custDoc) {
    custDoc = {
      id: `CUST-${101 + db.customers.length}`,
      name: String(customer.name || 'Online Customer').trim(),
      email: emailNorm,
      phone: String(customer.phone || '').trim(),
      registeredAt: new Date().toISOString().slice(0, 10),
      status: 'Active',
      notes: 'Created via Razorpay online checkout',
      shippingAddress: addr,
      billingAddress: addr,
    };
    db.customers.push(custDoc);
  } else {
    custDoc.name = String(customer.name || custDoc.name).trim();
    custDoc.phone = String(customer.phone || custDoc.phone).trim();
    custDoc.shippingAddress = addr;
  }

  const calc = computeOrderAmounts(db, items, promoCode);

  if (calc.appliedCode) {
    const found = (db.coupons || []).find((cp) => cp.code === calc.appliedCode);
    if (found) {
      found.usageCount = (found.usageCount || 0) + 1;
      found.ordersGenerated = (found.ordersGenerated || 0) + 1;
      found.discountGiven = (found.discountGiven || 0) + calc.couponDiscount;
      found.revenueGenerated = (found.revenueGenerated || 0) + Math.max(0, calc.subtotal - calc.couponDiscount);
    }
  }

  // Detect exact payment method used (upi / card / netbanking / wallet) via Razorpay API
  let methodLabel = 'Online (Razorpay)';
  try {
    const pRes = await fetch(`${RAZORPAY_API}/payments/${encodeURIComponent(razorpay_payment_id)}`, {
      headers: { Authorization: authHeader(cfg.keyId, cfg.keySecret) },
    });
    if (pRes.ok) {
      const pJson = await pRes.json();
      const m = String(pJson.method || '').toLowerCase();
      if (m === 'upi') methodLabel = 'UPI';
      else if (m === 'card') methodLabel = 'Card';
      else if (m === 'netbanking') methodLabel = 'Net Banking';
      else if (m === 'wallet') methodLabel = 'Wallet';
    }
  } catch {
    /* non-blocking */
  }

  const id = `HG-${2755 + db.orders.length}`;
  const now = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const customerNote = String(notes || '').trim();

  const order = {
    id,
    createdAt: now,
    daysAgo: 0,
    customerId: custDoc.id,
    source: 'Website',
    isGuest: false,
    items: calc.normalizedItems,
    payment: {
      method: methodLabel,
      gateway: 'Razorpay',
      razorpayOrderId: razorpay_order_id,
      transactionId: razorpay_payment_id,
      status: 'Paid',
      subtotal: calc.subtotal,
      productDiscount: 0,
      couponDiscount: calc.couponDiscount,
      couponCode: calc.appliedCode,
      shippingCharge: calc.shippingCharge,
      taxAmount: calc.taxAmount,
      codCharge: 0,
      finalAmount: calc.finalAmount,
      refundAmount: 0,
      refundStatus: 'None',
    },
    status: 'Confirmed',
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
      { title: 'Order placed via Hangify checkout', time: now, by: 'Customer' },
      ...(calc.appliedCode ? [{ title: `Coupon ${calc.appliedCode} applied (−₹${calc.couponDiscount})`, time: now, by: 'System' }] : []),
      { title: `Payment verified via Razorpay (${methodLabel} · ${razorpay_payment_id})`, time: now, by: 'Razorpay' },
    ],
  };

  db.orders.unshift(order);
  await Promise.all([
    upsertEntityDoc('orders', order),
    upsertEntityDoc('customers', custDoc),
    trackServerPurchase(order, body.tracking || {}),
  ]);
  addAudit(`Paid Razorpay order ${id} (${methodLabel}, ₹${calc.finalAmount})`, 'Storefront');

  return c.json({ verified: true, data: order });
});

export default paymentsRoute;
