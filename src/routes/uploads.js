import crypto from 'node:crypto';
import { Hono } from 'hono';
import { requireAdmin } from '../auth.js';
import { addAudit, getCollection } from '../db.js';
import { isCloudinaryReady, uploadImageToCloudinary } from '../cloudinary.js';

const uploadsRoute = new Hono();

const ALLOWED_MIMES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);
const MAX_BYTES = 3.5 * 1024 * 1024; // 3.5 MB binary (keeps safe under Vercel serverless payload limit)

function parseDataUrl(dataUrl) {
  const m = String(dataUrl || '').match(/^data:(image\/[a-zA-Z+.-]+);base64,(.+)$/);
  if (!m) return null;
  const mime = m[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : m[1].toLowerCase();
  const base64 = m[2];
  const buffer = Buffer.from(base64, 'base64');
  return { mime, base64, buffer };
}

// Public media delivery endpoint (serves MongoDB-backed images permanently with immutable CDN cache)
export const mediaRoute = new Hono();
mediaRoute.get('/:id', async (c) => {
  const id = String(c.req.param('id') || '').replace(/[^a-zA-Z0-9._-]/g, '');
  if (!id) return c.json({ error: 'Invalid media ID' }, 400);
  const col = getCollection();
  const doc = await col.findOne({ _id: `media:${id}`, entity: 'media' });
  if (!doc?.payload?.base64) {
    return c.json({ error: 'Image not found' }, 404);
  }
  const buffer = Buffer.from(doc.payload.base64, 'base64');
  return c.body(buffer, 200, {
    'Content-Type': doc.payload.mime || 'image/jpeg',
    'Cache-Control': 'public, max-age=31536000, immutable',
    'Content-Length': String(buffer.length),
  });
});

uploadsRoute.use('*', requireAdmin);

uploadsRoute.get('/status', (c) => {
  const cloudReady = isCloudinaryReady();
  return c.json({
    provider: cloudReady ? 'cloudinary' : 'mongodb-media',
    configured: true, // Always production-ready (Cloudinary first, MongoDB media fallback)
    cloudinaryReady: cloudReady,
    hasApiKey: Boolean(process.env.CLOUDINARY_API_KEY),
    hasApiSecret: Boolean(process.env.CLOUDINARY_API_SECRET),
    hasCloudName: Boolean(process.env.CLOUDINARY_CLOUD_NAME),
    folder: process.env.CLOUDINARY_FOLDER || 'hangify',
  });
});

uploadsRoute.post('/image', async (c) => {
  const { dataUrl, folder = 'products', filename = '' } = await c.req.json();
  if (!dataUrl || typeof dataUrl !== 'string') {
    return c.json({ error: 'Provide image dataUrl' }, 400);
  }

  const parsed = parseDataUrl(dataUrl);
  if (!parsed || !ALLOWED_MIMES.has(parsed.mime)) {
    return c.json({ error: 'Only JPG, PNG, and WEBP images are supported.' }, 400);
  }
  if (parsed.buffer.length === 0 || parsed.buffer.length > MAX_BYTES) {
    return c.json({ error: 'Image must be under 3.5 MB after compression.' }, 400);
  }

  const safeBase = (filename || 'image')
    .replace(/\.[^.]+$/, '')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/(^-|-$)/g, '')
    .slice(0, 48) || 'img';

  // Prefer Cloudinary CDN when fully configured
  if (isCloudinaryReady()) {
    const publicId = `${safeBase}-${Date.now()}`;
    const uploaded = await uploadImageToCloudinary(dataUrl, { folder, publicId });
    addAudit(`Uploaded image to Cloudinary (${folder}/${uploaded.publicId})`);
    return c.json({ data: { ...uploaded, provider: 'cloudinary' } }, 201);
  }

  // Production persistent MongoDB media fallback (survives Vercel deploys & cold starts!)
  const ext = parsed.mime === 'image/png' ? 'png' : parsed.mime === 'image/webp' ? 'webp' : 'jpg';
  const id = `${safeBase}-${crypto.randomBytes(4).toString('hex')}.${ext}`;
  const col = getCollection();
  const now = new Date().toISOString();

  await col.insertOne({
    _id: `media:${id}`,
    entity: 'media',
    createdAt: now,
    payload: {
      id,
      folder,
      filename: filename || id,
      mime: parsed.mime,
      bytes: parsed.buffer.length,
      base64: parsed.base64,
    },
    updatedAt: now,
  });

  addAudit(`Uploaded product image (${id}, ${Math.round(parsed.buffer.length / 1024)} KB)`);
  return c.json(
    {
      data: {
        url: `/api/media/${id}`,
        publicId: id,
        mime: parsed.mime,
        bytes: parsed.buffer.length,
        provider: 'mongodb-media',
      },
    },
    201
  );
});

export default uploadsRoute;
