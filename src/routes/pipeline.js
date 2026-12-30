import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Hono } from 'hono';
import { addAudit, getDb, getCollection, reloadEntity, upsertEntityDoc } from '../db.js';
import { requireAdmin } from '../auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const GENERATED_DIR = process.env.VERCEL
  ? '/tmp/hangify_generated'
  : path.resolve(__dirname, '../../../generated_products');
export const PUBLIC_GENERATED_DIR = path.resolve(__dirname, '../../public/generated-assets');
export const INBOX_DIR = process.env.VERCEL
  ? '/tmp/hangify_inbox'
  : path.resolve(__dirname, '../../../automation/poster_inbox');

const pipelineRoute = new Hono();

function safeSegment(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/(^-+|-+$)/g, '');
}

pipelineRoute.use('*', requireAdmin);

pipelineRoute.get('/jobs', async (c) => {
  const col = getCollection();
  const docs = await col.find({ entity: 'pipelineJob' }).sort({ updatedAt: -1 }).limit(50).toArray();
  return c.json({ data: docs.map((d) => d.payload), total: docs.length });
});

pipelineRoute.get('/inbox', (c) => {
  fs.mkdirSync(INBOX_DIR, { recursive: true });
  const files = fs
    .readdirSync(INBOX_DIR)
    .filter((f) => /\.(png|jpe?g|webp)$/i.test(f))
    .map((f) => {
      const stat = fs.statSync(path.join(INBOX_DIR, f));
      return {
        filename: f,
        path: `automation/poster_inbox/${f}`,
        size: stat.size,
        uploadedAt: stat.mtime.toISOString(),
      };
    })
    .sort((a, b) => b.uploadedAt.localeCompare(a.uploadedAt));
  return c.json({ data: files, total: files.length });
});

pipelineRoute.post('/inbox', async (c) => {
  const body = await c.req.json();
  const rawName = safeSegment(body.filename || `poster-${Date.now()}.png`);
  const filename = /\.(png|jpe?g|webp)$/i.test(rawName) ? rawName : `${rawName}.png`;
  if (!body.base64Data) {
    return c.json({ error: 'base64Data is required' }, 400);
  }
  fs.mkdirSync(INBOX_DIR, { recursive: true });
  const clean = String(body.base64Data).replace(/^data:image\/[a-z+]+;base64,/, '');
  const fullPath = path.join(INBOX_DIR, filename);
  fs.writeFileSync(fullPath, Buffer.from(clean, 'base64'));
  return c.json({
    saved: true,
    filename,
    path: `automation/poster_inbox/${filename}`,
  }, 201);
});

pipelineRoute.post('/jobs', async (c) => {
  const col = getCollection();
  const body = await c.req.json();
  const id = body.id || `JOB-${Date.now()}`;
  const now = new Date().toISOString();
  const job = {
    id,
    mode: 'from_poster',
    category: body.category || 'general',
    quantity: Number(body.quantity || 1),
    status: body.status || 'Running',
    products: Array.isArray(body.products) ? body.products : [],
    logs: Array.isArray(body.logs)
      ? body.logs
      : [{ time: now, agent: 'Orchestrator', level: 'info', message: `Started Process Uploaded Poster job (${body.category || 'general'})` }],
    createdAt: now,
    updatedAt: now,
  };
  await col.insertOne({ _id: `pipelineJob:${id}`, entity: 'pipelineJob', payload: job, updatedAt: now });
  addAudit(`Started AI pipeline job ${id} (${job.category}, qty ${job.quantity})`);
  return c.json({ data: job }, 201);
});

pipelineRoute.patch('/jobs/:id', async (c) => {
  const col = getCollection();
  const id = c.req.param('id');
  const existing = await col.findOne({ _id: `pipelineJob:${id}`, entity: 'pipelineJob' });
  if (!existing) return c.json({ error: 'Pipeline job not found' }, 404);
  const patch = await c.req.json();
  const now = new Date().toISOString();
  const mergedLogs = patch.appendLog
    ? [...(existing.payload.logs || []), { time: now, ...patch.appendLog }].slice(-300)
    : patch.logs || existing.payload.logs || [];

  const updated = {
    ...existing.payload,
    ...patch,
    logs: mergedLogs,
    updatedAt: now,
  };
  delete updated.appendLog;

  await col.updateOne(
    { _id: `pipelineJob:${id}` },
    { $set: { payload: updated, updatedAt: now } }
  );
  return c.json({ data: updated });
});

// Save generated artwork/mockup/thumbnail/product.json into structured folder
// generated_products/<slug>/<subfolder>/<filename>
pipelineRoute.post('/assets', async (c) => {
  const body = await c.req.json();
  const slug = safeSegment(body.slug);
  const subfolder = ['artwork', 'mockups', 'thumbnails'].includes(body.subfolder) ? body.subfolder : '';
  const filename = safeSegment(body.filename);
  if (!slug || !filename) {
    return c.json({ error: 'Valid slug and filename are required' }, 400);
  }

  const targetDir = subfolder ? path.join(GENERATED_DIR, slug, subfolder) : path.join(GENERATED_DIR, slug);
  fs.mkdirSync(targetDir, { recursive: true });
  const targetPath = path.join(targetDir, filename);

  if (body.jsonContent !== undefined) {
    fs.writeFileSync(targetPath, JSON.stringify(body.jsonContent, null, 2), 'utf8');
  } else if (body.base64Data) {
    const clean = String(body.base64Data).replace(/^data:image\/[a-z+]+;base64,/, '');
    fs.writeFileSync(targetPath, Buffer.from(clean, 'base64'));
  } else {
    return c.json({ error: 'Provide base64Data or jsonContent' }, 400);
  }

  const relUrl = `/generated-assets/${slug}${subfolder ? `/${subfolder}` : ''}/${filename}`;
  return c.json({
    saved: true,
    path: targetPath,
    url: relUrl,
  }, 201);
});

// Quick check to prevent duplicate slugs or titles before generation
pipelineRoute.post('/check-duplicate', async (c) => {
  const db = getDb();
  const { title = '', slug = '', sku = '' } = await c.req.json();
  const normSlug = safeSegment(slug || title);
  const normTitle = String(title).trim().toLowerCase();
  const normSku = String(sku).trim().toLowerCase();

  const match = db.products.find(
    (p) =>
      (normSlug && p.slug === normSlug) ||
      (normTitle && p.title.toLowerCase() === normTitle) ||
      (normSku && p.sku && p.sku.toLowerCase() === normSku)
  );
  return c.json({ duplicate: !!match, existing: match ? { id: match.id, title: match.title, status: match.status } : null });
});

// List draft products awaiting human approval
pipelineRoute.get('/drafts', async (c) => {
  await reloadEntity('products');
  const db = getDb();
  const drafts = db.products.filter((p) => (p.status || 'Published') === 'Draft');
  return c.json({ data: drafts, total: drafts.length });
});

// Bulk approve & publish selected Drafts ONLY after explicit human action
pipelineRoute.post('/publish-drafts', async (c) => {
  await reloadEntity('products');
  const db = getDb();
  const { ids = [] } = await c.req.json();
  if (!Array.isArray(ids) || !ids.length) {
    return c.json({ error: 'Provide draft product IDs to publish' }, 400);
  }
  const publishedDocs = [];
  db.products = db.products.map((p) => {
    if (ids.includes(p.id) && p.status !== 'Published') {
      const next = { ...p, status: 'Published', publishedAt: new Date().toISOString() };
      publishedDocs.push(next);
      return next;
    }
    return p;
  });
  await Promise.all(publishedDocs.map((doc) => upsertEntityDoc('products', doc)));
  addAudit(`Human-approved & published ${publishedDocs.length} product(s)`);
  return c.json({ published: publishedDocs.length });
});

export default pipelineRoute;
