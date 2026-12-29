import { Hono } from 'hono';
import { addAudit } from '../db.js';
import {
  createSession,
  extractToken,
  getAdminAccount,
  requireAdmin,
  revokeSession,
  updateAdminPassword,
  verifyPassword,
} from '../auth.js';

const authRoute = new Hono();

authRoute.post('/login', async (c) => {
  const { email = '', password = '' } = await c.req.json().catch(() => ({}));
  const admin = await getAdminAccount();

  const emailMatch = String(email).trim().toLowerCase() === admin.email.toLowerCase();
  const passMatch = emailMatch && verifyPassword(String(password), admin.passwordHash);

  if (!passMatch) {
    return c.json({ error: 'Invalid admin email or password' }, 401);
  }

  const { token, expiresAt } = await createSession(admin);
  addAudit(`Admin signed in (${admin.email})`, admin.name);
  return c.json({
    token,
    expiresAt,
    admin: { name: admin.name, email: admin.email, role: admin.role },
  });
});

authRoute.post('/logout', async (c) => {
  const token = extractToken(c);
  if (token) await revokeSession(token);
  return c.json({ ok: true });
});

authRoute.get('/me', requireAdmin, (c) => {
  return c.json({ admin: c.get('admin') });
});

authRoute.post('/change-password', requireAdmin, async (c) => {
  const { currentPassword = '', newPassword = '' } = await c.req.json().catch(() => ({}));
  if (String(newPassword).length < 8) {
    return c.json({ error: 'New password must be at least 8 characters' }, 400);
  }
  const admin = await getAdminAccount();
  if (!verifyPassword(String(currentPassword), admin.passwordHash)) {
    return c.json({ error: 'Current password is incorrect' }, 400);
  }
  await updateAdminPassword(String(newPassword));
  const { token, expiresAt } = await createSession(admin);
  addAudit('Admin password changed (all prior sessions revoked)', admin.name);
  return c.json({
    ok: true,
    token,
    expiresAt,
    admin: { name: admin.name, email: admin.email, role: admin.role },
  });
});

export default authRoute;
