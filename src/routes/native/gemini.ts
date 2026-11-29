import { Hono } from 'hono';
import { z } from 'zod';
import type { AppContext } from '../../context.js';
import { GEMINI_MODEL_ID, geminiSettingsPatch } from '../../core/gemini.js';
import type { Env } from '../../http.js';
import { body } from './util.js';

/** GET /gemini/status (any signed-in user): can Gemini features run? */
export function geminiRoutes(ctx: AppContext) {
  const app = new Hono<Env>();
  app.get('/gemini/status', (c) => {
    const g = ctx.gemini;
    return c.json({ configured: g.configured, enabled: g.enabled, ok: g.enabled ? (g.client.knownDown() ? false : g.client.status().ok) : false });
  });
  return app;
}

/** /admin/gemini…: key, switches, models, provider order per helper feature. Mounted under /admin (requireAdmin). The key is never returned. */
export function geminiAdminRoutes(ctx: AppContext) {
  const app = new Hono<Env>();
  app.get('/admin/gemini', (c) => c.json(ctx.gemini.view()));

  app.put('/admin/gemini', async (c) => c.json(await ctx.gemini.update(await body(c, geminiSettingsPatch))));

  app.delete('/admin/gemini/key', async (c) => c.json(await ctx.gemini.deleteKey()));

  app.post('/admin/gemini/test', async (c) => {
    const b = await body(c, z.object({ model: GEMINI_MODEL_ID.optional(), prompt: z.string().max(4000).optional() }).strict());
    return c.json(await ctx.gemini.test(b));
  });

  app.get('/admin/gemini/models', async (c) => c.json({ models: await ctx.gemini.models() }));
  return app;
}
