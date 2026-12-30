import { Hono } from 'hono';
import { getCollection, getDb, reloadEntity } from '../db.js';
import { requireAdmin } from '../auth.js';

const analyticsV1 = new Hono();

const ALLOWED_EVENTS = new Set([
  'page_view',
  'product_view',
  'search',
  'add_to_cart',
  'remove_from_cart',
  'cart_view',
  'checkout_started',
  'shipping_submitted',
  'payment_attempted',
  'payment_failed',
  'purchase_completed',
  'session_ping',
]);

const BOT_RE =
  /bot|crawl|spider|slurp|mediapartners|facebookexternalhit|whatsapp|telegram|discord|lighthouse|headless|phantom|puppeteer|playwright|pingdom|uptimerobot|curl\/|wget\/|python-requests|node-fetch|go-http-client/i;

function parseUA(ua = '') {
  const s = String(ua || '');
  let device = 'Desktop';
  if (/ipad|tablet|playbook|silk/i.test(s) || (/android/i.test(s) && !/mobile/i.test(s))) {
    device = 'Tablet';
  } else if (/mobi|iphone|ipod|android|blackberry|opera mini|iemobile/i.test(s)) {
    device = 'Mobile';
  }

  let browser = 'Other';
  if (/edg\//i.test(s)) browser = 'Edge';
  else if (/opr\/|opera/i.test(s)) browser = 'Opera';
  else if (/chrome|crios/i.test(s) && !/edg\//i.test(s)) browser = 'Chrome';
  else if (/safari/i.test(s) && !/chrome|crios/i.test(s)) browser = 'Safari';
  else if (/firefox|fxios/i.test(s)) browser = 'Firefox';

  return { device, browser };
}

function getGeoFromHeaders(c) {
  const city = decodeURIComponent(c.req.header('x-vercel-ip-city') || '').trim();
  const region = decodeURIComponent(c.req.header('x-vercel-ip-country-region') || '').trim();
  const country = (c.req.header('x-vercel-ip-country') || 'IN').trim();
  const parts = [city, region, country].filter(Boolean);
  return {
    city: city || '',
    region: region || '',
    country,
    label: parts.length ? parts.join(', ') : 'India (approx.)',
  };
}

function parseSourceLabel(referrer = '', utmSource = '', utmMedium = '') {
  if (utmSource) {
    return utmMedium ? `${utmSource} / ${utmMedium}` : String(utmSource);
  }
  const ref = String(referrer || '').trim();
  if (!ref) return 'Direct';
  try {
    const host = new URL(ref).hostname.replace(/^www\./, '').toLowerCase();
    if (!host || host.includes('hangify') || host.includes('localhost')) return 'Direct';
    if (host.includes('instagram')) return 'Instagram';
    if (host.includes('facebook') || host.includes('fb.')) return 'Facebook';
    if (host.includes('google')) return 'Google Search';
    if (host.includes('youtube') || host.includes('youtu.be')) return 'YouTube';
    if (host.includes('whatsapp')) return 'WhatsApp';
    if (host.includes('twitter') || host === 'x.com' || host.includes('t.co')) return 'X / Twitter';
    return host;
  } catch {
    return 'Direct';
  }
}

function rangeToDates(range = '30d') {
  const now = Date.now();
  const dayMs = 86400000;
  if (range === 'today') {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    return { fromMs: start.getTime(), toMs: now, prevFromMs: start.getTime() - dayMs, prevToMs: start.getTime(), days: 1 };
  }
  if (range === '7d') return { fromMs: now - 7 * dayMs, toMs: now, prevFromMs: now - 14 * dayMs, prevToMs: now - 7 * dayMs, days: 7 };
  if (range === '90d') return { fromMs: now - 90 * dayMs, toMs: now, prevFromMs: now - 180 * dayMs, prevToMs: now - 90 * dayMs, days: 90 };
  if (range === 'all') return { fromMs: 0, toMs: now + dayMs, prevFromMs: 0, prevToMs: 0, days: 30 };
  return { fromMs: now - 30 * dayMs, toMs: now, prevFromMs: now - 60 * dayMs, prevToMs: now - 30 * dayMs, days: 30 };
}

function pctChange(curr, prev) {
  if (!prev && !curr) return 0;
  if (!prev) return 100;
  return Math.round(((curr - prev) / prev) * 1000) / 10;
}

function safeId(str, maxLen = 80) {
  return String(str || '').replace(/[^a-zA-Z0-9._-]/g, '').slice(0, maxLen);
}

// ------------------------------------------------------------------
// Authoritative Server-Side Purchase Tracker (called by orders.js / payments.js)
// ------------------------------------------------------------------
export async function trackServerPurchase(order, tracking = {}) {
  if (!order?.id) return;
  try {
    const col = getCollection();
    const visitorId = safeId(tracking.visitorId) || `srv_${order.customerId || 'guest'}`;
    const sessionId = safeId(tracking.sessionId) || `srv_sess_${order.id}`;
    const now = new Date().toISOString();
    const eventId = `purchase_${order.id}`;

    const evDoc = {
      _id: `ev:${eventId}`,
      entity: 'analyticsEvent',
      createdAt: now,
      visitorId,
      sessionId,
      type: 'purchase_completed',
      path: '/#/checkout',
      payload: {
        eventId,
        visitorId,
        sessionId,
        type: 'purchase_completed',
        path: '/#/checkout',
        orderId: order.id,
        revenue: Number(order.payment?.finalAmount || 0),
        paymentMethod: order.payment?.method || 'COD',
        paymentStatus: order.payment?.status || 'Pending',
        itemCount: (order.items || []).reduce((s, i) => s + Number(i.qty || 1), 0),
        items: (order.items || []).map((i) => ({
          productId: i.productId,
          title: i.title,
          qty: Number(i.qty || 1),
          price: Number(i.unitPrice || 0),
        })),
        device: tracking.device || 'Desktop',
        browser: tracking.browser || 'Other',
        source: tracking.lastTouchSource || tracking.firstTouchSource || 'Direct',
        serverVerified: true,
        createdAt: now,
      },
      updatedAt: now,
    };

    await col.replaceOne({ _id: evDoc._id }, evDoc, { upsert: true });

    // Attach order linkage to visitor profile if present
    await col.updateOne(
      { _id: `av:${visitorId}` },
      {
        $set: {
          'payload.lastSeen': now,
          'payload.customerId': order.customerId || null,
          updatedAt: now,
        },
        $inc: {
          'payload.orderCount': 1,
          'payload.totalSpent': Number(order.payment?.finalAmount || 0),
        },
        $setOnInsert: {
          _id: `av:${visitorId}`,
          entity: 'analyticsVisitor',
          createdAt: now,
          'payload.visitorId': visitorId,
          'payload.firstSeen': now,
          'payload.sessionCount': 1,
          'payload.firstTouchSource': tracking.firstTouchSource || 'Direct',
          'payload.lastTouchSource': tracking.lastTouchSource || 'Direct',
          'payload.device': tracking.device || 'Desktop',
          'payload.browser': tracking.browser || 'Other',
          'payload.location': 'India (approx.)',
        },
      },
      { upsert: true }
    );
  } catch (err) {
    console.error('[trackServerPurchase error]', err.message);
  }
}

// ------------------------------------------------------------------
// Public Event Collection Endpoint (Batched, Deduplicated, Bot-Filtered)
// ------------------------------------------------------------------
analyticsV1.post('/events', async (c) => {
  const ua = c.req.header('user-agent') || '';
  if (BOT_RE.test(ua)) {
    return c.json({ accepted: 0, filtered: 'bot' });
  }
  if (c.req.header('x-hangify-internal') === '1') {
    return c.json({ accepted: 0, filtered: 'internal' });
  }

  const body = await c.req.json().catch(() => ({}));
  const rawEvents = Array.isArray(body.events) ? body.events : body.type ? [body] : [];
  if (!rawEvents.length) {
    return c.json({ accepted: 0, error: 'No events supplied' }, 400);
  }

  const { device, browser } = parseUA(ua);
  const geo = getGeoFromHeaders(c);
  const col = getCollection();
  const nowIso = new Date().toISOString();

  const evOps = [];
  const visitorUpdates = new Map();
  const sessionUpdates = new Map();
  let accepted = 0;

  for (const raw of rawEvents.slice(0, 30)) {
    if (!raw || raw.internal === true) continue;
    const type = String(raw.type || '').trim();
    if (!ALLOWED_EVENTS.has(type)) continue;

    const visitorId = safeId(raw.visitorId);
    const sessionId = safeId(raw.sessionId);
    const eventId = safeId(raw.eventId) || `${sessionId}_${type}_${Date.now()}_${Math.floor(Math.random() * 9999)}`;
    if (!visitorId || !sessionId) continue;

    const evTime = raw.timestamp && !Number.isNaN(Date.parse(raw.timestamp))
      ? new Date(raw.timestamp).toISOString()
      : nowIso;
    const pagePath = String(raw.path || '/').slice(0, 200);
    const sourceLabel = parseSourceLabel(raw.referrer, raw.utmSource, raw.utmMedium);
    const firstTouchSource = raw.firstTouchSource ? String(raw.firstTouchSource).slice(0, 80) : sourceLabel;
    const lastTouchSource = raw.lastTouchSource ? String(raw.lastTouchSource).slice(0, 80) : sourceLabel;

    // Store meaningful events (skip pure session_ping clutter from event timeline)
    if (type !== 'session_ping') {
      accepted++;
      evOps.push({
        replaceOne: {
          filter: { _id: `ev:${eventId}` },
          replacement: {
            _id: `ev:${eventId}`,
            entity: 'analyticsEvent',
            createdAt: evTime,
            visitorId,
            sessionId,
            type,
            path: pagePath,
            payload: {
              eventId,
              visitorId,
              sessionId,
              type,
              path: pagePath,
              productId: raw.productId ? String(raw.productId).slice(0, 100) : null,
              productTitle: raw.productTitle ? String(raw.productTitle).slice(0, 140) : null,
              productCategory: raw.productCategory ? String(raw.productCategory).slice(0, 60) : null,
              price: raw.price != null ? Number(raw.price) : null,
              qty: raw.qty != null ? Math.max(1, Number(raw.qty)) : null,
              query: raw.query ? String(raw.query).slice(0, 100) : null,
              orderId: raw.orderId ? String(raw.orderId).slice(0, 60) : null,
              revenue: raw.revenue != null ? Number(raw.revenue) : null,
              paymentMethod: raw.paymentMethod ? String(raw.paymentMethod).slice(0, 40) : null,
              reason: raw.reason ? String(raw.reason).slice(0, 140) : null,
              device,
              browser,
              location: geo.label,
              source: sourceLabel,
              firstTouchSource,
              lastTouchSource,
              referrer: raw.referrer ? String(raw.referrer).slice(0, 200) : '',
              createdAt: evTime,
            },
            updatedAt: nowIso,
          },
          upsert: true,
        },
      });
    }

    // Track per-visitor summary
    if (!visitorUpdates.has(visitorId)) {
      visitorUpdates.set(visitorId, {
        visitorId,
        firstSeen: evTime,
        lastSeen: evTime,
        firstTouchSource,
        lastTouchSource,
        device,
        browser,
        location: geo.label,
        country: geo.country,
        city: geo.city,
        lastPath: pagePath,
      });
    } else {
      const v = visitorUpdates.get(visitorId);
      if (evTime > v.lastSeen) {
        v.lastSeen = evTime;
        v.lastPath = pagePath;
        v.lastTouchSource = lastTouchSource;
      }
    }

    // Track per-session summary
    if (!sessionUpdates.has(sessionId)) {
      sessionUpdates.set(sessionId, {
        sessionId,
        visitorId,
        startedAt: evTime,
        lastActivityAt: evTime,
        landingPage: pagePath,
        exitPage: pagePath,
        pageViews: type === 'page_view' ? 1 : 0,
        eventCount: type === 'session_ping' ? 0 : 1,
        source: lastTouchSource,
        device,
        browser,
        location: geo.label,
      });
    } else {
      const s = sessionUpdates.get(sessionId);
      if (evTime < s.startedAt) {
        s.startedAt = evTime;
        s.landingPage = pagePath;
      }
      if (evTime >= s.lastActivityAt) {
        s.lastActivityAt = evTime;
        s.exitPage = pagePath;
      }
      if (type === 'page_view') s.pageViews += 1;
      if (type !== 'session_ping') s.eventCount += 1;
    }
  }

  if (evOps.length) {
    await col.bulkWrite(evOps, { ordered: false });
  }

  // Upsert sessions & count new sessions per visitor
  for (const s of sessionUpdates.values()) {
    const existingSess = await col.findOne({ _id: `as:${s.sessionId}` });
    if (!existingSess) {
      await col.insertOne({
        _id: `as:${s.sessionId}`,
        entity: 'analyticsSession',
        createdAt: s.startedAt,
        visitorId: s.visitorId,
        payload: s,
        updatedAt: nowIso,
      });
      // Increment visitor session count
      await col.updateOne(
        { _id: `av:${s.visitorId}` },
        {
          $inc: { 'payload.sessionCount': 1 },
          $set: {
            'payload.lastSeen': s.lastActivityAt,
            'payload.lastTouchSource': s.source,
            'payload.device': s.device,
            'payload.browser': s.browser,
            'payload.location': s.location,
            updatedAt: nowIso,
          },
          $setOnInsert: {
            _id: `av:${s.visitorId}`,
            entity: 'analyticsVisitor',
            createdAt: s.startedAt,
            'payload.visitorId': s.visitorId,
            'payload.firstSeen': s.startedAt,
            'payload.firstTouchSource': visitorUpdates.get(s.visitorId)?.firstTouchSource || s.source,
            'payload.orderCount': 0,
            'payload.totalSpent': 0,
          },
        },
        { upsert: true }
      );
    } else {
      const prev = existingSess.payload || {};
      const startedMs = Date.parse(prev.startedAt || s.startedAt);
      const lastMs = Math.max(Date.parse(prev.lastActivityAt || s.lastActivityAt), Date.parse(s.lastActivityAt));
      const durationSec = Math.max(0, Math.min(7200, Math.round((lastMs - startedMs) / 1000)));
      await col.updateOne(
        { _id: `as:${s.sessionId}` },
        {
          $set: {
            'payload.lastActivityAt': new Date(lastMs).toISOString(),
            'payload.exitPage': s.exitPage,
            'payload.durationSec': durationSec,
            'payload.device': s.device,
            'payload.browser': s.browser,
            'payload.location': s.location,
            updatedAt: nowIso,
          },
          $inc: {
            'payload.pageViews': s.pageViews,
            'payload.eventCount': s.eventCount,
          },
        }
      );
      await col.updateOne(
        { _id: `av:${s.visitorId}` },
        {
          $set: {
            'payload.lastSeen': new Date(lastMs).toISOString(),
            'payload.lastTouchSource': s.source,
            updatedAt: nowIso,
          },
        }
      );
    }
  }

  return c.json({ accepted });
});

// ------------------------------------------------------------------
// Protected Admin Query Endpoints (Modules 01–05)
// ------------------------------------------------------------------

// 01. Analytics Overview
analyticsV1.get('/overview', requireAdmin, async (c) => {
  const range = c.req.query('range') || '30d';
  const { fromMs, toMs, prevFromMs, prevToMs, days } = rangeToDates(range);
  const col = getCollection();

  await reloadEntity('orders');
  const db = getDb();

  const [evDocs, sessDocs] = await Promise.all([
    col.find({ entity: 'analyticsEvent' }).toArray(),
    col.find({ entity: 'analyticsSession' }).toArray(),
  ]);

  const inWindow = (iso, a, b) => {
    const t = Date.parse(iso || '');
    return Number.isFinite(t) && t >= a && t <= b;
  };

  const eventsCurr = evDocs.map((d) => d.payload).filter((e) => inWindow(e.createdAt, fromMs, toMs));
  const eventsPrev = evDocs.map((d) => d.payload).filter((e) => inWindow(e.createdAt, prevFromMs, prevToMs));
  const sessCurr = sessDocs.map((d) => d.payload).filter((s) => inWindow(s.startedAt, fromMs, toMs));
  const sessPrev = sessDocs.map((d) => d.payload).filter((s) => inWindow(s.startedAt, prevFromMs, prevToMs));

  const validOrdersCurr = db.orders.filter((o) => !['Cancelled', 'Refunded'].includes(o.status) && inWindow(o.createdAt, fromMs, toMs));
  const validOrdersPrev = db.orders.filter((o) => !['Cancelled', 'Refunded'].includes(o.status) && inWindow(o.createdAt, prevFromMs, prevToMs));

  const summarize = (evs, sess, ords) => {
    const visitorSet = new Set(sess.map((s) => s.visitorId));
    evs.forEach((e) => visitorSet.add(e.visitorId));
    const sessionsByVisitor = new Map();
    sess.forEach((s) => sessionsByVisitor.set(s.visitorId, (sessionsByVisitor.get(s.visitorId) || 0) + 1));
    const returningVisitors = [...sessionsByVisitor.values()].filter((cnt) => cnt > 1).length;

    const pageViews = evs.filter((e) => e.type === 'page_view').length;
    const productViews = evs.filter((e) => e.type === 'product_view').length;
    const addToCart = evs.filter((e) => e.type === 'add_to_cart').length;
    const checkoutStarted = evs.filter((e) => e.type === 'checkout_started').length;
    const totalOrders = ords.length;
    const totalRevenue = ords.reduce((s, o) => s + Number(o.payment?.finalAmount || 0), 0);
    const uniqueVisitors = visitorSet.size;
    const conversionRate = uniqueVisitors > 0 ? Math.round((totalOrders / uniqueVisitors) * 1000) / 10 : 0;
    const aov = totalOrders > 0 ? Math.round(totalRevenue / totalOrders) : 0;

    return {
      totalVisitors: sess.length,
      uniqueVisitors,
      totalSessions: sess.length,
      returningVisitors,
      pageViews,
      productViews,
      addToCart,
      checkoutStarted,
      totalOrders,
      totalRevenue,
      conversionRate,
      aov,
    };
  };

  const current = summarize(eventsCurr, sessCurr, validOrdersCurr);
  const previous = summarize(eventsPrev, sessPrev, validOrdersPrev);

  const deltas = {};
  for (const k of Object.keys(current)) {
    deltas[k] = range === 'all' ? 0 : pctChange(current[k], previous[k]);
  }

  // Daily traffic & revenue series
  const bucketCount = Math.min(days, 30);
  const series = [];
  for (let i = bucketCount - 1; i >= 0; i--) {
    const d = new Date(Date.now() - i * 86400000);
    const key = d.toISOString().slice(0, 10);
    const label = d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
    const daySess = sessCurr.filter((s) => String(s.startedAt || '').startsWith(key));
    const dayPv = eventsCurr.filter((e) => e.type === 'page_view' && String(e.createdAt || '').startsWith(key)).length;
    const dayOrds = validOrdersCurr.filter((o) => String(o.createdAt || '').startsWith(key));
    series.push({
      date: key,
      label,
      visitors: new Set(daySess.map((s) => s.visitorId)).size,
      sessions: daySess.length,
      pageViews: dayPv,
      orders: dayOrds.length,
      revenue: dayOrds.reduce((s, o) => s + Number(o.payment?.finalAmount || 0), 0),
    });
  }

  return c.json({ data: { range, current, previous, deltas, series } });
});

// 02. Visitors & Sessions
analyticsV1.get('/visitors', requireAdmin, async (c) => {
  const range = c.req.query('range') || '30d';
  const typeFilter = c.req.query('type') || 'All';
  const deviceFilter = c.req.query('device') || 'All';
  const q = (c.req.query('q') || '').trim().toLowerCase();
  const { fromMs, toMs } = rangeToDates(range);

  const col = getCollection();
  const [visDocs, sessDocs] = await Promise.all([
    col.find({ entity: 'analyticsVisitor' }).toArray(),
    col.find({ entity: 'analyticsSession' }).toArray(),
  ]);

  const sessByVisitor = new Map();
  for (const d of sessDocs) {
    const s = d.payload;
    if (!s?.visitorId) continue;
    if (!sessByVisitor.has(s.visitorId)) sessByVisitor.set(s.visitorId, []);
    sessByVisitor.get(s.visitorId).push(s);
  }

  let rows = visDocs
    .map((d) => d.payload)
    .filter((v) => {
      const t = Date.parse(v.lastSeen || '');
      return !Number.isFinite(t) || (t >= fromMs && t <= toMs);
    })
    .map((v) => {
      const sessions = (sessByVisitor.get(v.visitorId) || []).sort((a, b) =>
        (b.startedAt || '').localeCompare(a.startedAt || '')
      );
      const latest = sessions[0] || {};
      const totalSessions = Math.max(Number(v.sessionCount || 0), sessions.length || 1);
      const totalPages = sessions.reduce((s, x) => s + Number(x.pageViews || 0), 0);
      const avgDurationSec = sessions.length
        ? Math.round(sessions.reduce((s, x) => s + Number(x.durationSec || 0), 0) / sessions.length)
        : 0;
      const pagesPerSession = sessions.length
        ? Math.round((totalPages / sessions.length) * 10) / 10
        : 0;

      return {
        visitorId: v.visitorId,
        visitorType: totalSessions > 1 ? 'Returning' : 'New',
        firstVisit: v.firstSeen || latest.startedAt || '',
        lastVisit: v.lastSeen || latest.lastActivityAt || '',
        sessionCount: totalSessions,
        avgDurationSec,
        pagesPerSession,
        landingPage: latest.landingPage || '/',
        exitPage: latest.exitPage || '/',
        trafficSource: v.lastTouchSource || v.firstTouchSource || latest.source || 'Direct',
        firstTouchSource: v.firstTouchSource || 'Direct',
        device: v.device || latest.device || 'Desktop',
        browser: v.browser || latest.browser || 'Other',
        location: v.location || latest.location || 'India (approx.)',
        orderCount: Number(v.orderCount || 0),
        totalSpent: Number(v.totalSpent || 0),
      };
    });

  if (typeFilter !== 'All') rows = rows.filter((r) => r.visitorType === typeFilter);
  if (deviceFilter !== 'All') rows = rows.filter((r) => r.device === deviceFilter);
  if (q) {
    rows = rows.filter((r) =>
      `${r.visitorId} ${r.trafficSource} ${r.location} ${r.browser} ${r.landingPage}`
        .toLowerCase()
        .includes(q)
    );
  }

  rows.sort((a, b) => (b.lastVisit || '').localeCompare(a.lastVisit || ''));
  return c.json({ data: rows.slice(0, 200), total: rows.length });
});

// 03. Customer Journey (single visitor cross-session timeline)
analyticsV1.get('/visitors/:visitorId', requireAdmin, async (c) => {
  const visitorId = c.req.param('visitorId');
  const col = getCollection();

  const [visDoc, sessDocs, evDocs] = await Promise.all([
    col.findOne({ _id: `av:${visitorId}` }),
    col.find({ entity: 'analyticsSession', visitorId }).toArray(),
    col.find({ entity: 'analyticsEvent', visitorId }).toArray(),
  ]);

  if (!visDoc && !evDocs.length) {
    return c.json({ error: 'Visitor not found' }, 404);
  }

  const sessions = sessDocs
    .map((d) => d.payload)
    .sort((a, b) => (b.startedAt || '').localeCompare(a.startedAt || ''));

  const timeline = evDocs
    .map((d) => d.payload)
    .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));

  return c.json({
    data: {
      visitor: visDoc?.payload || {
        visitorId,
        firstTouchSource: timeline[timeline.length - 1]?.firstTouchSource || 'Direct',
        lastTouchSource: timeline[0]?.lastTouchSource || 'Direct',
        sessionCount: sessions.length || 1,
      },
      sessions,
      timeline,
    },
  });
});

// 04. Conversion Funnel (9 stages)
analyticsV1.get('/funnel', requireAdmin, async (c) => {
  const range = c.req.query('range') || '30d';
  const deviceFilter = c.req.query('device') || 'All';
  const { fromMs, toMs } = rangeToDates(range);
  const col = getCollection();

  const evDocs = await col.find({ entity: 'analyticsEvent' }).toArray();
  const events = evDocs
    .map((d) => d.payload)
    .filter((e) => {
      const t = Date.parse(e.createdAt || '');
      if (!Number.isFinite(t) || t < fromMs || t > toMs) return false;
      if (deviceFilter !== 'All' && e.device !== deviceFilter) return false;
      return true;
    });

  const uniqueFor = (types) => {
    const s = new Set();
    for (const e of events) {
      if (types.includes(e.type)) s.add(e.visitorId);
    }
    return s.size;
  };

  const stagesDef = [
    { key: 'store_visits', label: 'Store Visits', types: ['page_view', 'product_view'] },
    { key: 'product_views', label: 'Product Views', types: ['product_view'] },
    { key: 'add_to_cart', label: 'Add to Cart', types: ['add_to_cart'] },
    { key: 'cart_views', label: 'Cart Views', types: ['cart_view'] },
    { key: 'checkout_started', label: 'Checkout Started', types: ['checkout_started'] },
    { key: 'shipping_submitted', label: 'Shipping Info Submitted', types: ['shipping_submitted'] },
    { key: 'payment_attempted', label: 'Payment Attempted', types: ['payment_attempted'] },
    { key: 'payment_failed', label: 'Payment Failed', types: ['payment_failed'], isBranch: true },
    { key: 'purchase_completed', label: 'Purchase Completed', types: ['purchase_completed'] },
  ];

  const stages = [];
  let prevCount = 0;
  let topCount = 0;

  for (let i = 0; i < stagesDef.length; i++) {
    const st = stagesDef[i];
    const count = uniqueFor(st.types);
    if (i === 0) {
      topCount = count;
      prevCount = count;
    }
    const base = st.isBranch ? uniqueFor(['payment_attempted']) : prevCount;
    const convPct = base > 0 ? Math.min(100, Math.round((count / base) * 1000) / 10) : 0;
    const dropOffPct = st.isBranch ? 0 : base > 0 ? Math.max(0, Math.round(((base - count) / base) * 1000) / 10) : 0;
    const overallPct = topCount > 0 ? Math.min(100, Math.round((count / topCount) * 1000) / 10) : 0;

    stages.push({
      key: st.key,
      label: st.label,
      visitors: count,
      conversionPct: i === 0 ? 100 : convPct,
      dropOffPct: i === 0 ? 0 : dropOffPct,
      overallPct: i === 0 ? 100 : overallPct,
      isBranch: Boolean(st.isBranch),
    });

    if (!st.isBranch) prevCount = count;
  }

  return c.json({ data: { range, device: deviceFilter, totalVisitors: topCount, stages } });
});

// 05. Product Analytics
analyticsV1.get('/products', requireAdmin, async (c) => {
  const range = c.req.query('range') || '30d';
  const { fromMs, toMs } = rangeToDates(range);
  const col = getCollection();

  await Promise.all([reloadEntity('products'), reloadEntity('orders')]);
  const db = getDb();

  const evDocs = await col.find({ entity: 'analyticsEvent' }).toArray();
  const events = evDocs
    .map((d) => d.payload)
    .filter((e) => {
      const t = Date.parse(e.createdAt || '');
      return Number.isFinite(t) && t >= fromMs && t <= toMs && e.productId;
    });

  const statsMap = new Map();
  const ensure = (prod) => {
    if (!statsMap.has(prod.id)) {
      statsMap.set(prod.id, {
        productId: prod.id,
        title: prod.title,
        image: prod.image,
        category: prod.category,
        price: Number(prod.price || 0),
        views: 0,
        uniqueViewerSet: new Set(),
        addToCart: 0,
        removeFromCart: 0,
        unitsSold: 0,
        revenue: 0,
      });
    }
    return statsMap.get(prod.id);
  };

  for (const p of db.products) ensure(p);

  for (const e of events) {
    if (!statsMap.has(e.productId)) {
      statsMap.set(e.productId, {
        productId: e.productId,
        title: e.productTitle || e.productId,
        image: '',
        category: e.productCategory || '',
        price: Number(e.price || 0),
        views: 0,
        uniqueViewerSet: new Set(),
        addToCart: 0,
        removeFromCart: 0,
        unitsSold: 0,
        revenue: 0,
      });
    }
    const row = statsMap.get(e.productId);
    if (e.type === 'product_view') {
      row.views += 1;
      row.uniqueViewerSet.add(e.visitorId);
    } else if (e.type === 'add_to_cart') {
      row.addToCart += Number(e.qty || 1);
    } else if (e.type === 'remove_from_cart') {
      row.removeFromCart += Number(e.qty || 1);
    }
  }

  for (const o of db.orders) {
    if (['Cancelled', 'Refunded'].includes(o.status)) continue;
    const t = Date.parse(o.createdAt || '');
    if (Number.isFinite(t) && (t < fromMs || t > toMs)) continue;
    for (const item of o.items || []) {
      if (!statsMap.has(item.productId)) continue;
      const row = statsMap.get(item.productId);
      row.unitsSold += Number(item.qty || 1);
      row.revenue += Number(item.unitPrice || 0) * Number(item.qty || 1);
    }
  }

  const rows = [...statsMap.values()].map((r) => {
    const uniqueViewers = r.uniqueViewerSet.size;
    const conversionRate = uniqueViewers > 0 ? Math.round((r.unitsSold / uniqueViewers) * 1000) / 10 : 0;
    return {
      productId: r.productId,
      title: r.title,
      image: r.image,
      category: r.category,
      price: r.price,
      views: r.views,
      uniqueViewers,
      addToCart: r.addToCart,
      removeFromCart: r.removeFromCart,
      unitsSold: r.unitsSold,
      revenue: r.revenue,
      conversionRate,
    };
  });

  rows.sort((a, b) => b.revenue - a.revenue || b.views - a.views);
  return c.json({ data: rows, total: rows.length });
});

export default analyticsV1;
