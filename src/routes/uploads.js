import { Hono } from 'hono';
import { requireAdmin } from '../auth.js';
import { addAudit } from '../db.js';
import { isCloudinaryReady, uploadImageToCloudinary } from '../cloudinary.js';

const uploadsRoute = new Hono();

uploadsRoute.use('*', requireAdmin);

uploadsRoute.get('/status', (c) => {
  return c.json({
    provider: 'cloudinary',
    configured: isCloudinaryReady(),
    hasApiKey: Boolean(process.env.CLOUDINARY_API_KEY),
    hasApiSecret: Boolean(process.env.CLOUDINARY_API_SECRET),
    hasCloudName: Boolean(process.env.CLOUDINARY_CLOUD_NAME),
    folder: process.env.CLOUDINARY_FOLDER || 'hangify',
  });
});

uploadsRoute.post('/image', async (c) => {
  const { dataUrl, folder = 'products', filename = '' } = await c.req.json();
  if (!dataUrl || typeof dataUrl !== 'string') {
    return c.json({ error: 'Provide base64 image dataUrl' }, 400);
  }
  const cleanId = filename
    ? `${filename.replace(/\.[^.]+$/, '').toLowerCase().replace(/[^a-z0-9-]+/g, '-')}-${Date.now()}`
    : undefined;

  const uploaded = await uploadImageToCloudinary(dataUrl, { folder, publicId: cleanId });
  addAudit(`Uploaded image to Cloudinary (${folder}/${uploaded.publicId})`);
  return c.json({ data: uploaded }, 201);
});

export default uploadsRoute;
