import { Hono } from 'hono';
import { addAudit, deleteEntityDoc, getDb, reloadEntity, upsertEntityDoc } from '../db.js';
import { extractToken, findValidSession, requireAdmin } from '../auth.js';

export const productsRoute = new Hono();

productsRoute.get('/', async (c) => {
  await reloadEntity('products');
  const db = getDb();
  const q = (c.req.query('q') || '').trim().toLowerCase();
  const category = c.req.query('category') || 'All';
  const status = c.req.query('status') || 'All';
  const scope = c.req.query('scope') || 'public';

  // Protect Draft & Archived products from appearing on the live public storefront
  let canSeeAll = false;
  if (scope === 'admin' || status !== 'All') {
    const token = extractToken(c);
    const session = await findValidSession(token);
    canSeeAll = !!session;
  }

  const data = db.products.filter((p) => {
    const st = p.status || 'Published';
    if (!canSeeAll && st !== 'Published') return false;
    if (category !== 'All' && p.category !== category) return false;
    if (canSeeAll && status !== 'All' && st !== status) return false;
    if (q && !`${p.title} ${p.sku || ''} ${p.category}`.toLowerCase().includes(q)) return false;
    return true;
  });
  return c.json({ data, total: data.length });
});

productsRoute.get('/:id', async (c) => {
  await reloadEntity('products');
  const db = getDb();
  const prod = db.products.find((p) => p.id === c.req.param('id'));
  if (!prod) return c.json({ error: 'Product not found' }, 404);
  return c.json({ data: prod });
});

productsRoute.post('/', requireAdmin, async (c) => {
  await reloadEntity('products');
  const db = getDb();
  const body = await c.req.json();
  if (!body.title?.trim()) return c.json({ error: 'Product title is required' }, 400);
  const slug = (body.slug || body.title).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
  const dup = db.products.find(
    (p) =>
      p.slug === slug ||
      (body.sku && p.sku && p.sku.toLowerCase() === String(body.sku).toLowerCase())
  );
  if (dup && !body.allowDuplicate) {
    return c.json({ error: `Duplicate product detected: "${dup.title}" (${dup.slug})` }, 409);
  }
  const prod = {
    ...body,
    id: body.id || `${slug}-${Math.floor(100 + Math.random() * 899)}`,
    slug,
    price: Math.max(99, Number(body.price) || 499),
    mrp: Math.max(Number(body.price) || 499, Number(body.mrp) || 699),
    // Default safely to Draft when created via AI pipeline unless explicitly published by admin
    status: body.createdByPipeline ? 'Draft' : body.status || 'Draft',
    createdAt: new Date().toISOString().slice(0, 10),
  };
  db.products.unshift(prod);
  await upsertEntityDoc('products', prod);
  addAudit(`Created product ${prod.title} (${prod.status})`);
  return c.json({ data: prod }, 201);
});

productsRoute.post('/:id/publish', requireAdmin, async (c) => {
  await reloadEntity('products');
  const db = getDb();
  const idx = db.products.findIndex((p) => p.id === c.req.param('id'));
  if (idx === -1) return c.json({ error: 'Product not found' }, 404);
  db.products[idx] = {
    ...db.products[idx],
    status: 'Published',
    publishedAt: new Date().toISOString(),
  };
  await upsertEntityDoc('products', db.products[idx]);
  addAudit(`Approved & published product ${db.products[idx].title}`);
  return c.json({ data: db.products[idx] });
});

productsRoute.patch('/:id', requireAdmin, async (c) => {
  await reloadEntity('products');
  const db = getDb();
  const idx = db.products.findIndex((p) => p.id === c.req.param('id'));
  if (idx === -1) return c.json({ error: 'Product not found' }, 404);
  const patch = await c.req.json();
  db.products[idx] = { ...db.products[idx], ...patch };
  await upsertEntityDoc('products', db.products[idx]);
  addAudit(`Updated product ${db.products[idx].title}`);
  return c.json({ data: db.products[idx] });
});

productsRoute.delete('/:id', requireAdmin, async (c) => {
  await reloadEntity('products');
  const db = getDb();
  const id = c.req.param('id');
  const existing = db.products.find((p) => p.id === id);
  if (!existing) return c.json({ error: 'Product not found' }, 404);
  db.products = db.products.filter((p) => p.id !== id);
  await deleteEntityDoc('products', id);
  addAudit(`Deleted product ${existing.title}`);
  return c.json({ deleted: id });
});

productsRoute.post('/bulk', requireAdmin, async (c) => {
  await reloadEntity('products');
  const db = getDb();
  const { ids = [], patch = {} } = await c.req.json();
  const updatedDocs = [];
  db.products = db.products.map((p) => {
    if (!ids.includes(p.id)) return p;
    const next = {
      ...p,
      ...(patch.category ? { category: patch.category } : {}),
      ...(patch.status ? { status: patch.status } : {}),
      ...(typeof patch.priceDelta === 'number' && patch.priceDelta !== 0
        ? { price: Math.max(99, p.price + patch.priceDelta) }
        : {}),
    };
    updatedDocs.push(next);
    return next;
  });
  await Promise.all(updatedDocs.map((doc) => upsertEntityDoc('products', doc)));
  addAudit(`Bulk updated ${updatedDocs.length} product(s)`);
  return c.json({ updated: updatedDocs.length });
});

export const categoriesRoute = new Hono();

categoriesRoute.get('/', async (c) => {
  await reloadEntity('categories');
  const db = getDb();
  const data = [...db.categories].sort((a, b) => (a.displayOrder || 0) - (b.displayOrder || 0));
  return c.json({ data, total: data.length });
});

categoriesRoute.post('/', requireAdmin, async (c) => {
  await reloadEntity('categories');
  const db = getDb();
  const body = await c.req.json();
  if (!body.name?.trim()) return c.json({ error: 'Category name is required' }, 400);
  const slug = (body.slug || body.name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
  const cat = {
    ...body,
    id: body.id || `cat-${slug}-${Math.floor(10 + Math.random() * 89)}`,
    slug,
    parentId: body.parentId || null,
    status: body.status || 'Published',
    displayOrder: Number(body.displayOrder) || db.categories.length + 1,
    createdAt: new Date().toISOString().slice(0, 10),
  };
  db.categories.push(cat);
  await upsertEntityDoc('categories', cat);
  addAudit(`Created category ${cat.name}`);
  return c.json({ data: cat }, 201);
});

categoriesRoute.patch('/:id', requireAdmin, async (c) => {
  await reloadEntity('categories');
  const db = getDb();
  const idx = db.categories.findIndex((cat) => cat.id === c.req.param('id'));
  if (idx === -1) return c.json({ error: 'Category not found' }, 404);
  const patch = await c.req.json();
  db.categories[idx] = { ...db.categories[idx], ...patch };
  await upsertEntityDoc('categories', db.categories[idx]);
  return c.json({ data: db.categories[idx] });
});

categoriesRoute.delete('/:id', requireAdmin, async (c) => {
  await reloadEntity('categories');
  const db = getDb();
  const id = c.req.param('id');
  db.categories = db.categories.filter((cat) => cat.id !== id);
  await deleteEntityDoc('categories', id);
  addAudit(`Deleted category ${id}`);
  return c.json({ deleted: id });
});
