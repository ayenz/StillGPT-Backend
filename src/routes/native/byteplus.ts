import { Hono } from 'hono';
import type { AppContext } from '../../context.js';
import { byteplusSettingsPatch } from '../../core/byteplus.js';
import type { Env } from '../../http.js';
import { body } from './util.js';

/** /admin/byteplus…: key, region, models, catalog. Mounted under /admin (requireAdmin). The key is never returned. */
export function byteplusAdminRoutes(ctx: AppContext) {
  const app = new Hono<Env>();
  app.get('/admin/byteplus', (c) => c.json(ctx.byteplus.view()));
  app.put('/admin/byteplus', async (c) => c.json(await ctx.byteplus.update(await body(c, byteplusSettingsPatch))));
  app.delete('/admin/byteplus/key', async (c) => c.json(await ctx.byteplus.deleteKey()));
  app.post('/admin/byteplus/catalog/refresh', async (c) => c.json(await ctx.byteplus.refreshCatalog()));
  return app;
}
