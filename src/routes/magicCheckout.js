import crypto from 'node:crypto';
import { Hono } from 'hono';
import { addAudit, getCollection, getDb, saveDb } from '../db.js';

const magicCheckoutRoute = new Hono();

const FREE_DELIVERY_THRESHOLD = 799; // INR
const FLAT_SHIPPING_INR = 79;
const RAZORPAY_API = 'https://api.razorpay.com/v1';

function getConfig() {
  const keyId = (process.env.RAZORPAY_KEY_ID || '').trim();
  const keySecret = (process.env.RAZORPAY_KEY_SECRET || '').trim();
  const webhookSecret = (process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();
  return {
    keyId,
    keySecret,
    webhookSecret,
    configured: Boolean(keyId && keySecret),
  };
}

function getCodFeeInr(db) {
  return Number(db.settings?.payments?.codCharge ?? 49);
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

function calcLineItemsSubtotalInr(db, rawLineItems = [], fallbackAmountPaise = 0) {
  if (!Array.isArray(rawLineItems) || rawLineItems.length === 0) {
    return fallbackAmountPaise > 0 ? fallbackAmountPaise / 100 : 0;
  }
  return rawLineItems.reduce((sum, li) => {
    const qty = Math.max(1, Number(li.quantity ?? li.qty ?? 1));
    // Match catalog product if sku/item_id is present; else trust Razorpay line item price (paise)
    const skuOrId = String(li.sku || li.item_id || li.product_id || '').toLowerCase();
    const matched = skuOrId
      ? db.products.find(
          (p) =>
            p.id.toLowerCase() === skuOrId ||
            (p.sku && p.sku.toLowerCase() === skuOrId)
        )
      : null;
    if (matched) return sum + Number(matched.price) * qty;
    const pricePaise = Number(li.offer_price ?? li.price ?? li.unit_price ?? 0);
    return sum + (pricePaise / 100) * qty;
  }, 0);
}

function evaluateCoupon(db, codeRaw, subtotalInr) {
  const code = String(codeRaw || '').trim().toUpperCase();
  if (!code) return { ok: false, reason: 'Coupon code is required.' };

  const found = (db.coupons || []).find((cp) => cp.code?.toUpperCase() === code);
  if (found) {
    if (!found.enabled) {
      return { ok: false, reason: `Coupon ${code} is currently inactive.` };
    }
    if (found.expiryDate && found.expiryDate < new Date().toISOString().slice(0, 10)) {
      return { ok: false, reason: `Coupon ${code} has expired.` };
    }
    if (subtotalInr < Number(found.minOrder || 0)) {
      return {
        ok: false,
        reason: `Minimum order value for ${code} is ₹${found.minOrder}.`,
      };
    }
    const isPct = found.type === 'Percentage';
    const rawInr = isPct ? (subtotalInr * Number(found.value || 0)) / 100 : Number(found.value || 0);
    const maxInr = Number(found.maxDiscount || rawInr);
    const discountInr = Math.min(rawInr, maxInr > 0 ? maxInr : rawInr);
    return {
      ok: true,
      code: found.code,
      description: found.description || (isPct ? `${found.value}% off on your order` : `Flat ₹${found.value} off`),
      valueType: isPct ? 'percentage' : 'fixed_amount',
      value: isPct ? Number(found.value) : Math.round(Number(found.value) * 100),
      discountInr: Math.round(discountInr),
      discountPaise: Math.round(discountInr * 100),
      freeShipping: Boolean(found.freeShipping),
    };
  }

  // Fallback storefront welcome coupon
  if (code === 'HANG10' || code === 'FRAME10') {
    const discountInr = Math.round(subtotalInr * 0.1);
    return {
      ok: true,
      code,
      description: '10% off your Hangify order',
      valueType: 'percentage',
      value: 10,
      discountInr,
      discountPaise: discountInr * 100,
      freeShipping: false,
    };
  }

  return { ok: false, reason: `Coupon "${code}" is invalid or not applicable.` };
}

async function finalizeMagicOrder({ rzpOrderId, rzpPaymentId = '', paymentMethodOverride = '', rzpOrderPayload = null }) {
  const db = getDb();
  const col = getCollection();

  // Idempotency: return existing Hangify order if already finalized by /verify or /webhook
  const existingOrder = db.orders.find(
    (o) =>
      o.payment?.razorpayOrderId === rzpOrderId ||
      (rzpPaymentId && o.payment?.transactionId === rzpPaymentId)
  );
  if (existingOrder) return { order: existingOrder, duplicate: true };

  const sessionDoc = await col.findOne({ _id: `magicSession:${rzpOrderId}` });
  const session = sessionDoc?.payload || null;

  // Fetch full Magic Checkout order details from Razorpay API if not supplied
  const cfg = getConfig();
  let rzpOrder = rzpOrderPayload;
  if (!rzpOrder && cfg.configured) {
    const r = await fetch(`${RAZORPAY_API}/orders/${encodeURIComponent(rzpOrderId)}`, {
      headers: { Authorization: authHeader(cfg.keyId, cfg.keySecret) },
    });
    if (r.ok) rzpOrder = await r.json();
  }

  const custDetails = rzpOrder?.customer_details || {};
  const shipAddrRaw = custDetails.shipping_address || {};
  const methodRaw = String(paymentMethodOverride || rzpOrder?.method || '').toLowerCase();
  const isCod = Boolean(rzpOrder?.cod_fee > 0 || methodRaw === 'cod' || session?.isCod);
  const method = isCod ? 'COD' : methodRaw === 'card' ? 'Card' : 'UPI';

  const shippingAddress = {
    line1: [shipAddrRaw.line1, shipAddrRaw.line2].filter(Boolean).join(', ') || 'Provided via Magic Checkout',
    city: shipAddrRaw.city || 'Mumbai',
    state: shipAddrRaw.state || 'Maharashtra',
    pincode: String(shipAddrRaw.zipcode || shipAddrRaw.pincode || '400001'),
    country: shipAddrRaw.country || 'India',
  };

  const email = String(custDetails.email || session?.customer?.email || `magic-${rzpOrderId}@hangify.in`)
    .trim()
    .toLowerCase();
  const name = String(custDetails.name || shipAddrRaw.name || session?.customer?.name || 'Magic Checkout Customer').trim();
  const phone = String(custDetails.contact || shipAddrRaw.contact || session?.customer?.phone || '').trim();

  // Upsert customer in MongoDB
  let customer = db.customers.find((cu) => cu.email.toLowerCase() === email);
  if (!customer) {
    customer = {
      id: `CUST-${101 + db.customers.length}`,
      name,
      email,
      phone,
      registeredAt: new Date().toISOString().slice(0, 10),
      status: 'Active',
      notes: 'Created via Razorpay Magic Checkout',
      shippingAddress,
      billingAddress: shippingAddress,
    };
    db.customers.push(customer);
  } else {
    customer.name = name || customer.name;
    customer.phone = phone || customer.phone;
    customer.shippingAddress = shippingAddress;
  }

  const items = (session?.items || []).length
    ? session.items
    : (rzpOrder?.line_items || []).map((li) => ({
        productId: li.sku || 'magic-item',
        title: li.name || 'Hangify A4 Framed Poster',
        image: li.image_url || '/images/prod_porsche_setup.jpg',
        sku: li.sku || 'HG-A4',
        variant: 'Matte Black',
        size: 'A4',
        frame: 'Framed',
        qty: Math.max(1, Number(li.quantity || 1)),
        unitPrice: Math.round(Number(li.offer_price ?? li.price ?? 0) / 100),
        discount: 0,
      }));

  const subtotal = items.reduce((s, i) => s + Number(i.unitPrice) * Number(i.qty), 0);
  const promoCode = rzpOrder?.promotions?.[0]?.code || session?.promoCode || '';
  const couponRes = promoCode ? evaluateCoupon(db, promoCode, subtotal) : { ok: false, discountInr: 0, freeShipping: false };
  const couponDiscount = couponRes.ok ? couponRes.discountInr : 0;

  if (couponRes.ok) {
    const found = db.coupons.find((cp) => cp.code === couponRes.code);
    if (found) {
      found.usageCount = (found.usageCount || 0) + 1;
      found.ordersGenerated = (found.ordersGenerated || 0) + 1;
      found.discountGiven = (found.discountGiven || 0) + couponDiscount;
      found.revenueGenerated = (found.revenueGenerated || 0) + Math.max(0, subtotal - couponDiscount);
    }
  }

  const shippingCharge =
    typeof rzpOrder?.shipping_fee === 'number'
      ? Math.round(rzpOrder.shipping_fee / 100)
      : subtotal > FREE_DELIVERY_THRESHOLD || couponRes.freeShipping
      ? 0
      : FLAT_SHIPPING_INR;

  const codCharge = isCod
    ? typeof rzpOrder?.cod_fee === 'number' && rzpOrder.cod_fee > 0
      ? Math.round(rzpOrder.cod_fee / 100)
      : getCodFeeInr(db)
    : 0;

  const taxable = Math.max(0, subtotal - couponDiscount);
  const taxAmount = Math.round(taxable * 0.12);
  const finalAmount =
    typeof rzpOrder?.amount === 'number' && rzpOrder.amount > 0
      ? Math.round(rzpOrder.amount / 100)
      : taxable + shippingCharge + codCharge;

  const id = `HG-${2755 + db.orders.length}`;
  const now = new Date().toISOString().slice(0, 16).replace('T', ' ');

  const order = {
    id,
    createdAt: now,
    daysAgo: 0,
    customerId: customer.id,
    source: 'Magic Checkout',
    isGuest: false,
    items,
    payment: {
      method,
      gateway: isCod ? 'Cash on Delivery (Magic)' : 'Razorpay Magic Checkout',
      razorpayOrderId: rzpOrderId,
      transactionId: isCod ? 'COD-PENDING' : rzpPaymentId || `RZP_${rzpOrderId}`,
      status: isCod ? 'Pending' : 'Paid',
      subtotal,
      productDiscount: 0,
      couponDiscount,
      couponCode: couponRes.ok ? couponRes.code : '',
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
    notes: session?.notes ? [{ text: `Customer note: ${session.notes}`, by: 'Customer', time: now }] : [],
    timeline: [
      { title: `Order placed via Razorpay Magic Checkout (${method})`, time: now, by: 'Customer' },
      ...(couponRes.ok ? [{ title: `Coupon ${couponRes.code} applied (−₹${couponDiscount})`, time: now, by: 'Razorpay Magic' }] : []),
      ...(isCod ? [] : [{ title: `Payment verified (${rzpPaymentId || rzpOrderId})`, time: now, by: 'Razorpay' }]),
    ],
  };

  db.orders.unshift(order);
  saveDb();

  if (sessionDoc) {
    await col.updateOne(
      { _id: `magicSession:${rzpOrderId}` },
      { $set: { 'payload.status': 'Completed', 'payload.hangifyOrderId': id, updatedAt: new Date().toISOString() } }
    );
  }
  addAudit(`New Magic Checkout order ${id} (${method}, ₹${finalAmount})`, 'Magic Checkout');
  return { order, duplicate: false };
}

// ------------------------------------------------------------------
// 1. Public Status (never exposes secrets)
// ------------------------------------------------------------------
magicCheckoutRoute.get('/status', (c) => {
  const cfg = getConfig();
  return c.json({
    provider: 'razorpay_magic_checkout',
    configured: cfg.configured,
    keyId: cfg.configured ? cfg.keyId : null,
    webhookConfigured: Boolean(cfg.webhookSecret),
    freeDeliveryAbove: FREE_DELIVERY_THRESHOLD,
    codFee: getCodFeeInr(getDb()),
  });
});

// ------------------------------------------------------------------
// 2. Create Razorpay Magic Checkout Order (server-authoritative)
// ------------------------------------------------------------------
magicCheckoutRoute.post('/create-order', async (c) => {
  const cfg = getConfig();
  if (!cfg.configured) {
    return c.json(
      {
        error:
          'Razorpay Magic Checkout keys are missing. Add RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET to server/.env and restart the backend.',
      },
      503
    );
  }

  const db = getDb();
  const body = await c.req.json();
  const rawItems = Array.isArray(body.items) ? body.items : [];
  if (!rawItems.length) {
    return c.json({ error: 'Cart is empty.' }, 400);
  }

  const normalizedItems = rawItems.map((i) => {
    const prod = db.products.find((p) => p.id === (i.productId || i.id));
    const unitPrice = prod ? Number(prod.price) : Math.max(99, Number(i.unitPrice ?? i.price ?? 499));
    return {
      productId: prod?.id || i.productId || i.id,
      title: prod?.title || i.title || 'Hangify A4 Framed Poster',
      image: prod?.image || i.image || '/images/prod_porsche_setup.jpg',
      sku: prod?.sku || i.sku || `HG-${String(i.id || 'A4').slice(0, 8).toUpperCase()}`,
      variant: i.variant || i.frameFinish || 'Matte Black',
      size: 'A4',
      frame: 'Framed',
      qty: Math.max(1, Number(i.qty || 1)),
      unitPrice,
      discount: 0,
    };
  });

  const subtotalInr = normalizedItems.reduce((s, i) => s + i.unitPrice * i.qty, 0);
  const lineItemsTotalPaise = Math.round(subtotalInr * 100);
  const shippingPreviewPaise = subtotalInr > FREE_DELIVERY_THRESHOLD ? 0 : FLAT_SHIPPING_INR * 100;

  // Build official Razorpay Magic Checkout `line_items` array (amounts in paise)
  const lineItems = normalizedItems.map((i) => {
    const imgUrl = i.image.startsWith('http') ? i.image : undefined;
    return {
      sku: i.sku,
      variant_id: i.productId,
      price: Math.round(i.unitPrice * 100),
      offer_price: Math.round(i.unitPrice * 100),
      tax_amount: 0,
      quantity: i.qty,
      name: i.title.slice(0, 120),
      description: 'Matte Black A4 Framed Poster · 300 GSM',
      weight: 450, // grams per framed A4 poster
      ...(imgUrl ? { image_url: imgUrl } : {}),
    };
  });

  const payload = {
    // Per Razorpay Magic Checkout spec, amount must initially equal line_items_total
    // (shipping fee & COD fee are added dynamically by /shipping-info)
    amount: lineItemsTotalPaise,
    currency: 'INR',
    receipt: `hg_mc_${Date.now()}`,
    line_items_total: lineItemsTotalPaise,
    line_items: lineItems,
    notes: {
      store: 'Hangify',
      source: 'Magic Checkout',
    },
  };

  const rzpRes = await fetch(`${RAZORPAY_API}/orders`, {
    method: 'POST',
    headers: {
      Authorization: authHeader(cfg.keyId, cfg.keySecret),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  const rzpJson = await rzpRes.json().catch(() => ({}));
  if (!rzpRes.ok || !rzpJson.id) {
    return c.json(
      { error: rzpJson.error?.description || `Razorpay order creation failed (${rzpRes.status})` },
      502
    );
  }

  // Persist pending session so /verify and /webhook share exact catalog snapshot
  const col = getCollection();
  const now = new Date().toISOString();
  await col.insertOne({
    _id: `magicSession:${rzpJson.id}`,
    entity: 'magicSession',
    payload: {
      rzpOrderId: rzpJson.id,
      items: normalizedItems,
      customer: body.customer || null,
      notes: String(body.notes || '').trim(),
      promoCode: String(body.promoCode || '').trim().toUpperCase(),
      status: 'Pending',
      createdAt: now,
    },
    updatedAt: now,
  });

  return c.json({
    order_id: rzpJson.id,
    key_id: cfg.keyId,
    amount: rzpJson.amount,
    currency: rzpJson.currency,
    line_items_total: lineItemsTotalPaise,
  });
});

// ------------------------------------------------------------------
// 3. Razorpay Magic Callback: Shipping Info API (Public / Unauthenticated)
//    URL to register in Razorpay Dashboard -> Magic Checkout -> Shipping Setup -> API:
//    https://api-hangify-in.vercel.app/api/magic-checkout/shipping-info
// ------------------------------------------------------------------
async function handleShippingInfo(c) {
  let db = null;
  try { db = getDb(); } catch { db = null; }
  let body = {};
  let rawText = '';
  const queryZip = (
    c.req.query('zipcode') ||
    c.req.query('zip_code') ||
    c.req.query('zip') ||
    c.req.query('pincode') ||
    c.req.query('postal_code') ||
    ''
  ).trim();

  if (c.req.method === 'POST') {
    rawText = await c.req.text().catch(() => '');
    try {
      body = rawText ? JSON.parse(rawText) : {};
    } catch {
      body = {};
    }
  } else {
    body = {
      order_id: c.req.query('order_id') || '',
      addresses: [
        {
          id: c.req.query('address_id') || 'addr_1',
          // Default to a valid sample Indian pincode on bare GET health-check pings
          // so Razorpay's endpoint validator always sees valid schema + zipcode
          zipcode: queryZip || '700001',
          country: c.req.query('country') || 'IN',
        },
      ],
    };
  }

  let incomingAddresses = Array.isArray(body.addresses) ? body.addresses : [];
  if (incomingAddresses.length === 0) {
    const fallbackZip = String(
      body.zipcode || body.zip_code || body.zip || body.pincode || body.postal_code || queryZip || '700001'
    ).trim();
    incomingAddresses = [
      {
        id: String(body.address_id || 'addr_1'),
        zipcode: fallbackZip,
        state_code: body.state_code || undefined,
        country: String(body.country || 'IN'),
      },
    ];
  }

  let subtotalInr = db
    ? calcLineItemsSubtotalInr(db, body.line_items, Number(body.line_items_total || 0))
    : Number(body.line_items_total || 0) / 100;

  // If Razorpay didn't send line_items in the shipping call and DB is warm, look up saved magicSession
  if (db && subtotalInr <= 0 && body.order_id) {
    try {
      const col = getCollection();
      const sdoc = await col.findOne({ _id: `magicSession:${body.order_id}` });
      if (sdoc?.payload?.items?.length) {
        subtotalInr = sdoc.payload.items.reduce((s, i) => s + Number(i.unitPrice) * Number(i.qty), 0);
      }
    } catch {
      /* ignore lookup error */
    }
  }

  const freeShipping = subtotalInr > FREE_DELIVERY_THRESHOLD;
  const codFeePaise = Math.round((db ? getCodFeeInr(db) : 49) * 100);
  const shippingFeePaise = freeShipping ? 0 : FLAT_SHIPPING_INR * 100;

  const addresses = incomingAddresses.map((addr, idx) => {
    const addrId = String(addr.id || addr.address_id || `addr_${idx + 1}`);
    const rawZip = String(
      addr.zipcode || addr.zip_code || addr.zip || addr.pincode || addr.postal_code || queryZip || ''
    ).replace(/\D/g, '');
    const serviceable = rawZip.length === 6 && !rawZip.startsWith('0');
    return {
      id: addrId,
      zipcode: rawZip,
      ...(addr.state_code ? { state_code: String(addr.state_code) } : {}),
      country: String(addr.country || 'IN'),
      shipping_methods: [
        {
          id: 'hangify-standard',
          name: freeShipping ? 'Free Standard Delivery' : 'Standard Delivery',
          description: freeShipping
            ? 'Delivered in 3–5 business days · Free above ₹799'
            : 'Delivered in 3–5 business days · Free above ₹799',
          serviceable,
          shipping_fee: serviceable ? shippingFeePaise : 0,
          cod: serviceable,
          cod_serviceable: serviceable,
          cod_fee: serviceable ? codFeePaise : 0,
        },
      ],
    };
  });

  const respPayload = { addresses };

  // Save lightweight non-PII diagnostic trace
  try {
    const col = getCollection();
    const now = new Date().toISOString();
    await col.insertOne({
      _id: `magicDebug:${Date.now()}-${Math.floor(Math.random() * 999)}`,
      entity: 'magicDebug',
      payload: {
        path: c.req.path,
        method: c.req.method,
        bodyKeys: Object.keys(body),
        orderId: body.order_id || '',
        incomingCount: incomingAddresses.length,
        sampleZip: incomingAddresses[0]
          ? String(incomingAddresses[0].zipcode || incomingAddresses[0].zip_code || incomingAddresses[0].pincode || '')
          : '',
        sampleKeys: incomingAddresses[0] ? Object.keys(incomingAddresses[0]) : [],
        subtotalInr,
        firstServiceable: addresses[0]?.shipping_methods?.[0]?.serviceable ?? null,
        time: now,
      },
      updatedAt: now,
    });
  } catch {
    /* ignore log write failure */
  }

  return c.json(respPayload);
}

magicCheckoutRoute.post('/shipping-info', handleShippingInfo);
magicCheckoutRoute.get('/shipping-info', handleShippingInfo);
magicCheckoutRoute.post('/shipping-info/', handleShippingInfo);
magicCheckoutRoute.get('/shipping-info/', handleShippingInfo);
magicCheckoutRoute.post('/shipping_info', handleShippingInfo);
magicCheckoutRoute.get('/shipping_info', handleShippingInfo);
magicCheckoutRoute.post('/shipping_info/', handleShippingInfo);
magicCheckoutRoute.get('/shipping_info/', handleShippingInfo);

// Catch-all diagnostic so ANY unexpected Magic Checkout callback URL gets logged
magicCheckoutRoute.use('*', async (c, next) => {
  await next();
  if (c.req.path !== '/api/magic-checkout/debug-shipping' && c.req.path !== '/api/magic-checkout/status' && c.res.status === 404) {
    try {
      const col = getCollection();
      const now = new Date().toISOString();
      await col.insertOne({
        _id: `magicDebug:404-${Date.now()}`,
        entity: 'magicDebug',
        payload: { path: c.req.path, method: c.req.method, status: 404, time: now },
        updatedAt: now,
      });
    } catch { /* ignore */ }
  }
});

// Read-only recent non-PII shipping callback trace
magicCheckoutRoute.get('/debug-shipping', async (c) => {
  const col = getCollection();
  const docs = await col.find({ entity: 'magicDebug' }).sort({ updatedAt: -1 }).limit(10).toArray();
  return c.json({ total: docs.length, calls: docs.map((d) => d.payload) });
});

// ------------------------------------------------------------------
// 4. Razorpay Magic Callback: Get Promotions API (Public / Unauthenticated)
//    URL: https://<your-domain>/api/magic-checkout/get-promotions
// ------------------------------------------------------------------
magicCheckoutRoute.post('/get-promotions', async (c) => {
  const db = getDb();
  const today = new Date().toISOString().slice(0, 10);

  const promotions = (db.coupons || [])
    .filter((cp) => cp.enabled && (!cp.expiryDate || cp.expiryDate >= today))
    .map((cp) => {
      const isPct = cp.type === 'Percentage';
      return {
        code: cp.code,
        description: cp.description || (isPct ? `${cp.value}% off on your order` : `Flat ₹${cp.value} off`),
        value: isPct ? Number(cp.value) : Math.round(Number(cp.value) * 100),
        value_type: isPct ? 'percentage' : 'fixed_amount',
        minimum_order_value: Math.round(Number(cp.minOrder || 0) * 100),
        reference_id: cp.id || cp.code,
      };
    });

  // Always include HANG10 welcome offer if not already in MongoDB coupons
  if (!promotions.some((p) => p.code.toUpperCase() === 'HANG10')) {
    promotions.push({
      code: 'HANG10',
      description: '10% off your first Hangify order',
      value: 10,
      value_type: 'percentage',
      minimum_order_value: 0,
      reference_id: 'HANG10',
    });
  }

  return c.json({ promotions });
});

// ------------------------------------------------------------------
// 5. Razorpay Magic Callback: Apply Promotion API (Public / Unauthenticated)
//    URL: https://<your-domain>/api/magic-checkout/apply-promotion
// ------------------------------------------------------------------
magicCheckoutRoute.post('/apply-promotion', async (c) => {
  const db = getDb();
  const body = await c.req.json().catch(() => ({}));
  const code = body.code || body.promotion?.code || '';
  const subtotalInr = calcLineItemsSubtotalInr(db, body.line_items, Number(body.order_amount || body.line_items_total || 0));

  const res = evaluateCoupon(db, code, subtotalInr);
  if (!res.ok) {
    return c.json(
      {
        failure_code: 'INVALID_PROMOTION',
        failure_reason: res.reason,
      },
      200
    );
  }

  return c.json({
    success: true,
    code: res.code,
    discount_amount: res.discountPaise,
    value: res.value,
    value_type: res.valueType,
    description: res.description,
  });
});

// ------------------------------------------------------------------
// 6. Verify Signature & Save Final Order in MongoDB
// ------------------------------------------------------------------
magicCheckoutRoute.post('/verify', async (c) => {
  const cfg = getConfig();
  if (!cfg.configured) {
    return c.json({ error: 'Razorpay keys not configured on server.' }, 503);
  }
  const body = await c.req.json();
  const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = body;
  if (!razorpay_order_id) {
    return c.json({ error: 'Missing razorpay_order_id.' }, 400);
  }

  // Prepaid orders MUST pass HMAC-SHA256 signature verification
  if (razorpay_payment_id && razorpay_signature) {
    const expected = crypto
      .createHmac('sha256', cfg.keySecret)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest('hex');
    if (!timingSafeHexEqual(expected, razorpay_signature)) {
      return c.json({ error: 'Payment signature verification failed.' }, 400);
    }
  } else {
    // Confirm COD/status directly from Razorpay API before saving
    const check = await fetch(`${RAZORPAY_API}/orders/${encodeURIComponent(razorpay_order_id)}`, {
      headers: { Authorization: authHeader(cfg.keyId, cfg.keySecret) },
    });
    if (!check.ok) {
      return c.json({ error: 'Unable to verify order with Razorpay.' }, 400);
    }
    const rzpOrder = await check.json();
    const { order, duplicate } = await finalizeMagicOrder({
      rzpOrderId: razorpay_order_id,
      rzpPaymentId: razorpay_payment_id || '',
      paymentMethodOverride: rzpOrder.cod_fee > 0 ? 'cod' : rzpOrder.method || 'cod',
      rzpOrderPayload: rzpOrder,
    });
    return c.json({ verified: true, duplicate, data: order });
  }

  const { order, duplicate } = await finalizeMagicOrder({
    rzpOrderId: razorpay_order_id,
    rzpPaymentId: razorpay_payment_id,
  });
  return c.json({ verified: true, duplicate, data: order });
});

// ------------------------------------------------------------------
// 7. Razorpay Webhook (`order.paid` / `payment.captured`)
//    URL: https://<your-domain>/api/magic-checkout/webhook
// ------------------------------------------------------------------
magicCheckoutRoute.post('/webhook', async (c) => {
  const cfg = getConfig();
  const rawBody = await c.req.text();
  const sig = c.req.header('x-razorpay-signature') || '';

  if (!cfg.webhookSecret) {
    return c.json({ error: 'RAZORPAY_WEBHOOK_SECRET not configured.' }, 503);
  }
  const expected = crypto.createHmac('sha256', cfg.webhookSecret).update(rawBody).digest('hex');
  if (!timingSafeHexEqual(expected, sig)) {
    return c.json({ error: 'Invalid webhook signature.' }, 400);
  }

  const evt = JSON.parse(rawBody || '{}');
  if (evt.event === 'order.paid' || evt.event === 'payment.captured') {
    const paymentEntity = evt.payload?.payment?.entity || {};
    const orderEntity = evt.payload?.order?.entity || {};
    const rzpOrderId = orderEntity.id || paymentEntity.order_id;
    if (rzpOrderId) {
      await finalizeMagicOrder({
        rzpOrderId,
        rzpPaymentId: paymentEntity.id || '',
        paymentMethodOverride: paymentEntity.method || '',
        rzpOrderPayload: orderEntity.id ? orderEntity : null,
      });
    }
  }
  return c.json({ received: true });
});

export default magicCheckoutRoute;
