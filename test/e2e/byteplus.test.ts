import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { files, mediaJobs, usageEvents } from '../../src/db/schema.js';
import { seedreamOutputSize, seedreamRatio } from '../../src/providers/byteplus.js';
import { makePng } from '../mock-qoder/index.js';
import { type Harness, startHarness } from './harness.js';

const KEY = 'ark-test-key-0123456789';
const ENDPOINT = 'ep-20261130000000-test';

interface Call {
  headers: IncomingHttpHeaders;
  body: { model: string; prompt: string; size: string; response_format: string; watermark: boolean; image?: string | string[] };
}

/** Fake ModelArk: POST /api/v3/images/generations → one b64 PNG; `failNext` scripts error replies. */
async function startFakeArk() {
  const calls: Call[] = [];
  const failures: { status: number; code: string }[] = [];
  const server: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const reply = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      if (req.headers.authorization !== `Bearer ${KEY}`) return reply(401, { error: { code: 'AuthenticationError', message: 'bad key' } });
      if (req.method === 'GET' && req.url === '/api/v3/models')
        return reply(200, {
          object: 'list',
          data: [
            { id: 'dola-seedream-6-0-270101', name: 'dola-seedream-6-0', version: '270101', object: 'model', domain: 'ImageGeneration', status: 'Published' },
            { id: 'dola-seedream-5-0-pro-260628', name: 'dola-seedream-5-0-pro', version: '260628', object: 'model', domain: 'ImageGeneration', status: 'Published' },
            { id: 'seedream-4-0-250828', name: 'seedream-4-0', version: '250828', object: 'model', domain: 'ImageGeneration', status: 'Retiring' },
            { id: 'seed-2-0-mini-260428', name: 'seed-2-0-mini', version: '260428', object: 'model', domain: 'LLM', status: 'Published' },
            { id: 'seedance-2-0-260128', name: 'seedance', version: '260128', object: 'model', domain: 'VideoGeneration', status: 'Published' },
          ],
        });
      if (req.method !== 'POST' || req.url !== '/api/v3/images/generations') return reply(404, { error: { code: 'NotFound', message: 'no' } });
      calls.push({ headers: req.headers, body: JSON.parse(raw) });
      const fail = failures.shift();
      if (fail) return reply(fail.status, { error: { code: fail.code, message: `scripted ${fail.code}` } });
      const b = JSON.parse(raw);
      reply(200, { model: b.model, created: 1, data: [{ b64_json: makePng().toString('base64'), size: b.size }], usage: { generated_images: 1 } });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v3`,
    calls,
    failNext: (status: number, code: string) => failures.push({ status, code }),
    reset() {
      calls.length = 0;
      failures.length = 0;
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

let h: Harness;
let ark: Awaited<ReturnType<typeof startFakeArk>>;
beforeAll(async () => {
  ark = await startFakeArk();
  h = await startHarness({
    env: { BYTEPLUS_API_KEY: KEY, BYTEPLUS_IMAGE_MODEL: ENDPOINT, BYTEPLUS_BASE_URL: ark.url, BYTEPLUS_IMAGE_FAMILY: 'seedream-4-5', MEDIA_POLL_INTERVAL_MS: '50' },
  });
});
afterEach(() => ark.reset());
afterAll(async () => {
  await h?.close();
  await ark?.close();
});

const json = async (res: Response) => ({ status: res.status, body: (await res.json()) as any });
const createImage = async (payload: Record<string, unknown>) => json(await h.api('/api/v1/images', { method: 'POST', json: payload }));
const db = () => h.ctx.database.db;
const admin = (path: string, init: { method?: string; json?: unknown } = {}) => h.api(`/api/v1/admin${path}`, { ...init, key: h.admin.apiKey });

async function upload(bytes: Buffer) {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(bytes)], { type: 'image/png' }), 'in.png');
  return (await (await h.api('/api/v1/files', { method: 'POST', body: form })).json()) as { id: string };
}

describe('seedream sizes', () => {
  it('maps our sizes to Seedream ratios and pixel tables', () => {
    expect(seedreamRatio('1024x1024')).toBe('1:1');
    expect(seedreamRatio('1792x1024')).toBe('16:9');
    expect(seedreamRatio('1536x1024')).toBe('3:2');
    expect(seedreamRatio('1024x1280')).toBe('3:4');
    expect(seedreamRatio('2560x1080')).toBe('21:9');
    expect(seedreamOutputSize('seedream-4-5', '2K', '1792x1024')).toBe('2848x1600');
    expect(seedreamOutputSize('seedream-4-5', '4K', '1024x1024')).toBe('4096x4096');
    expect(seedreamOutputSize('seedream-5-0-pro', '2K', '1792x1024')).toBe('2816x1584');
    expect(seedreamOutputSize('seedream-4-5', '1K', '1024x1024')).toBeNull();
  });
});

describe('byteplus provider', () => {
  it('generates one image per job with the endpoint as model and the real pixel size; usage recorded at 0 credits', async () => {
    const r = await createImage({ prompt: 'kucing oranye', provider: 'byteplus', size: '1792x1024', resolution: '4K' });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      status: 'completed',
      request: { provider: 'byteplus', provider_used: 'byteplus', byteplus: { family: 'seedream-4-5', label: 'Seedream 4.5', resolution: '4K', output_size: '5504x3040' } },
    });
    expect(r.body.outputs ?? r.body.files ?? r.body.file_ids).toBeTruthy();
    expect(ark.calls).toHaveLength(1);
    expect(ark.calls[0]!.body).toMatchObject({ model: ENDPOINT, prompt: 'kucing oranye', size: '5504x3040', response_format: 'b64_json', watermark: false });
    expect(ark.calls[0]!.body.image).toBeUndefined();
    // Seedream 5.x rejects it (default is a single image anyway)
    expect(ark.calls[0]!.body).not.toHaveProperty('sequential_image_generation');
    expect(h.qoder.state.sessions.size).toBe(0);
    const usage = await db().select().from(usageEvents).where(eq(usageEvents.jobId, r.body.id));
    expect(usage).toEqual([expect.objectContaining({ model: 'byteplus:seedream-4-5@4K', creditsTotal: 0 })]);
    expect(r.body.request.byteplus).toMatchObject({ model_id: 'env', family_label: 'Seedream 4.5' });
    // stored as our own JPEG q95 (Seedream's PNGs are ~5 MB; its JPEG option is ~q75 4:2:0)
    const out = await db().select().from(files).where(eq(files.jobId, r.body.id));
    expect(out.map((f) => f.mimeType)).toEqual(['image/jpeg']);
    expect(out[0]!.filename).toBe('seedream.jpg');
  });

  it('defaults to the family resolution and sends input images as data URLs', async () => {
    const a = await upload(makePng());
    const b = await upload(makePng());
    const r = await createImage({ prompt: 'gabungkan', provider: 'byteplus', input_file_ids: [a.id, b.id] });
    expect(r.body).toMatchObject({ status: 'completed', request: { byteplus: { resolution: '2K', output_size: '2048x2048' } } });
    const image = ark.calls[0]!.body.image as string[];
    expect(image).toHaveLength(2);
    expect(image[0]).toMatch(/^data:image\/png;base64,/);
  });

  it('runs a batch as n jobs', async () => {
    const r = await createImage({ prompt: 'anjing', provider: 'byteplus', n: 3 });
    expect(r.body.jobs).toHaveLength(3);
    expect(ark.calls).toHaveLength(3);
  });

  it('validates resolution', async () => {
    const bad = await createImage({ prompt: 'x', provider: 'byteplus', resolution: '1K' });
    expect(bad.status).toBe(400);
    expect(bad.body.error.message).toContain('2K, 4K');
    const notByteplus = await createImage({ prompt: 'x', provider: 'qoder', resolution: '2K' });
    expect(notByteplus.status).toBe(400);
    expect(ark.calls).toHaveLength(0);
  });

  it('maps a content filter refusal and never falls back', async () => {
    ark.failNext(400, 'OutputImageSensitiveContentDetected');
    const r = await createImage({ prompt: 'x', provider: 'byteplus' });
    expect(r.body).toMatchObject({ status: 'failed', error: { code: 'content_rejected' } });
    expect(ark.calls).toHaveLength(1);
    expect(h.qoder.state.sessions.size).toBe(0);
  });

  it('auto never picks byteplus', async () => {
    const r = await createImage({ prompt: 'kucing', provider: 'auto' });
    expect(r.body.request.provider_used).toBe('qoder');
    expect(ark.calls).toHaveLength(0);
  });

  it('a job resumed after the call was sent fails instead of paying twice', async () => {
    const r = await createImage({ prompt: 'x', provider: 'byteplus', async: true });
    await new Promise((res) => setTimeout(res, 300));
    ark.reset();
    const patch = { byteplus: { model_id: 'env', family: 'seedream-4-5', resolution: '2K', output_size: '2048x2048', sent_at: new Date().toISOString() } };
    const [job] = await db()
      .update(mediaJobs)
      .set({ status: 'queued', request: sql`${mediaJobs.request} || ${JSON.stringify(patch)}::jsonb` })
      .where(eq(mediaJobs.id, r.body.id))
      .returning();
    await (h.ctx.media as any).run(job);
    const after = await json(await h.api(`/api/v1/jobs/${r.body.id}`));
    expect(after.body.error?.code).toBe('byteplus_interrupted');
    expect(ark.calls).toHaveLength(0);
  });

  it('lists byteplus in /models with resolutions and output sizes', async () => {
    const models = await json(await h.api('/api/v1/models'));
    const bp = models.body.image_providers.find((p: any) => p.id === 'byteplus');
    expect(bp).toMatchObject({
      available: true,
      edits: true,
      max_edit_inputs: 3,
      label: 'Seedream 4.5',
      default_model: 'env',
      models: [expect.objectContaining({ id: 'env', family: 'seedream-4-5' })],
      resolutions: ['2K', '4K'],
      default_resolution: '2K',
      price_per_image_usd: { '2K': 0.02, '4K': 0.04 },
    });
    expect(bp.output_sizes['2K']['1792x1024']).toBe('2848x1600');
    expect(JSON.stringify(models.body)).not.toContain(ENDPOINT);
  });
});

describe('byteplus admin', () => {
  it('is admin only', async () => {
    expect((await h.api('/api/v1/admin/byteplus')).status).toBe(403);
    expect((await h.api('/api/v1/admin/byteplus/catalog/refresh', { method: 'POST' })).status).toBe(403);
  });

  it('shows env defaults without leaking the key', async () => {
    const v = await json(await admin('/byteplus'));
    expect(v.body).toMatchObject({ configured: true, source: 'env', enabled: true, base_url: ark.url, default_model: 'env' });
    expect(v.body.families.map((f: any) => f.id)).toContain('seedream-5-0-pro');
    expect(v.body.regions.length).toBeGreaterThan(0);
    expect(JSON.stringify(v.body)).not.toContain(KEY);
  });

  it('rejects a bad key and keeps the old one', async () => {
    const r = await json(await admin('/byteplus', { method: 'PUT', json: { api_key: 'wrong-key-123456' } }));
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('byteplus_key_invalid');
    expect((await json(await admin('/byteplus'))).body.source).toBe('env');
  });

  it('fetches the image model catalog with detected families', async () => {
    const r = await json(await admin('/byteplus/catalog/refresh', { method: 'POST' }));
    expect(r.status).toBe(200);
    expect(r.body.status.ok).toBe(true);
    expect(r.body.catalog.fetched_at).toBeTruthy();
    expect(r.body.catalog.models).toEqual([
      expect.objectContaining({ id: 'dola-seedream-6-0-270101', family: null }),
      expect.objectContaining({ id: 'dola-seedream-5-0-pro-260628', family: 'seedream-5-0-pro' }),
      expect.objectContaining({ id: 'seedream-4-0-250828', family: 'seedream-4-0', status: 'Retiring' }),
    ]);
  });

  it('saves catalog + custom models; users pick one with byteplus_model', async () => {
    const put = await json(
      await admin('/byteplus', {
        method: 'PUT',
        json: {
          models: [
            { model: 'dola-seedream-5-0-pro-260628', label: 'Seedream 5.0 Pro', family: 'seedream-5-0-pro', source: 'catalog' },
            { model: ENDPOINT, label: 'Endpoint gw', family: 'seedream-4-0', source: 'custom' },
            { model: 'dola-seedream-6-0-270101', label: 'Seedream 6 (off)', family: 'seedream-5-5', source: 'catalog', enabled: false },
          ],
        },
      }),
    );
    expect(put.status).toBe(200);
    const custom = put.body.models.find((m: any) => m.source === 'custom');
    expect(custom.id).toMatch(/^bpm_/);
    expect(put.body.models[0].id).toBe('dola-seedream-5-0-pro-260628');

    const setDefault = await json(await admin('/byteplus', { method: 'PUT', json: { default_model: custom.id } }));
    expect(setDefault.body.default_model).toBe(custom.id);

    const models = await json(await h.api('/api/v1/models'));
    const bp = models.body.image_providers.find((p: any) => p.id === 'byteplus');
    expect(bp.models.map((m: any) => m.id)).toEqual(['dola-seedream-5-0-pro-260628', custom.id]);
    expect(bp).toMatchObject({ default_model: custom.id, label: 'Endpoint gw', resolutions: ['1K', '2K', '4K'] });
    expect(JSON.stringify(bp)).not.toContain(ENDPOINT);

    // default model → the custom endpoint
    const a = await createImage({ prompt: 'x', provider: 'byteplus', resolution: '1K' });
    expect(a.body).toMatchObject({ status: 'completed', request: { byteplus: { model_id: custom.id, label: 'Endpoint gw', output_size: '1024x1024' } } });
    expect(ark.calls.at(-1)!.body.model).toBe(ENDPOINT);

    // an explicit catalog model is sent as itself
    const b = await createImage({ prompt: 'x', provider: 'byteplus', byteplus_model: 'dola-seedream-5-0-pro-260628', size: '1792x1024' });
    expect(b.body).toMatchObject({ status: 'completed', request: { byteplus: { output_size: '2816x1584' } } });
    expect(ark.calls.at(-1)!.body.model).toBe('dola-seedream-5-0-pro-260628');

    // disabled / unknown models and other providers
    expect((await createImage({ prompt: 'x', provider: 'byteplus', byteplus_model: 'dola-seedream-6-0-270101' })).body.error.code).toBe('model_not_found');
    expect((await createImage({ prompt: 'x', provider: 'qoder', byteplus_model: custom.id })).status).toBe(400);
  });

  it('a default outside the list is rejected; switching off hides the provider', async () => {
    expect((await admin('/byteplus', { method: 'PUT', json: { default_model: 'nope' } })).status).toBe(400);
    await admin('/byteplus', { method: 'PUT', json: { enabled: false } });
    const models = await json(await h.api('/api/v1/models'));
    expect(models.body.image_providers.find((p: any) => p.id === 'byteplus')).toMatchObject({ available: false, models: [] });
    expect((await createImage({ prompt: 'x', provider: 'byteplus' })).body.error.code).toBe('provider_unavailable');
    await admin('/byteplus', { method: 'PUT', json: { enabled: true } });
  });
});
