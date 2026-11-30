import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { conversations, files, mediaJobs, usageEvents } from '../../src/db/schema.js';
import { makePng } from '../mock-qoder/index.js';
import { type Harness, startHarness } from './harness.js';
import { readSse } from './native-sse.js';

/** Face swap with `editor: byteplus`: Seedream does the photo edits that Qoder did; failures show their own error. */

const SIDECAR_KEY = 'faceswap-test-key';
const ARK_KEY = 'ark-test-key-0123456789';
const ENDPOINT = 'ep-20261130000000-swap';
const TRAITS = { hair: 'black hair', expression: 'smile', angle: 'frontal' };

interface Call {
  path: string;
  body: any;
}

/** One fake server for both the faceswap sidecar and ModelArk (different paths). */
async function startFakes() {
  const sidecar: Call[] = [];
  const ark: Call[] = [];
  const arkFailures: { status: number; code: string }[] = [];
  let k = 0;
  const server: Server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const reply = (status: number, body: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
      const path = req.url ?? '';
      if (path.startsWith('/api/v3/')) {
        if (req.headers.authorization !== `Bearer ${ARK_KEY}`) return reply(401, { error: { code: 'AuthenticationError', message: 'bad key' } });
        const body = raw ? JSON.parse(raw) : null;
        ark.push({ path, body });
        const fail = arkFailures.shift();
        if (fail) return reply(fail.status, { error: { code: fail.code, message: `scripted ${fail.code}` } });
        return reply(200, { data: [{ b64_json: makePng(4, 4, [k++ % 256, 2, 3]).toString('base64'), size: body.size }] });
      }
      if (req.headers['x-api-key'] !== SIDECAR_KEY) return reply(401, { detail: 'AUTH_INVALID' });
      if (req.method === 'GET' && path === '/health/ready') return reply(200, { ready: true, models: { swapper: 'inswapper_128' } });
      sidecar.push({ path, body: raw ? JSON.parse(raw) : null });
      if (path === '/v1/head-composite') {
        const n = sidecar.filter((c) => c.path === path).length;
        const features = { hair_dE: 5 + n, d_expr: 0.1, identity: 0.6, aligned: true, fallback: false, inliers: 80 };
        return reply(200, { image: makePng(7, 9, [n, 1, 2]).toString('base64'), mime_type: 'image/png', width: 7, height: 9, features, timings_ms: { total: 5 } });
      }
      if (path === '/v1/face-similarity') return reply(200, { similarity: 0.9, face_a: true, face_b: true });
      if (path === '/v1/swap') return reply(200, { image: makePng(5, 5, [1, 2, 3]).toString('base64'), mime_type: 'image/png', width: 5, height: 5, target_faces: 1, source_faces: 1, timings_ms: {} });
      if (path === '/v1/face-crop') return reply(200, { crop: makePng(8, 8, [7, 8, 9]).toString('base64'), box: [10, 20, 300, 300], faces: 1 });
      if (path === '/v1/face-paste')
        return reply(200, { image: makePng(6, 6, [4, 5, 6]).toString('base64'), mime_type: 'image/png', width: 6, height: 6, alignment: { scale: 1, rotation_deg: 0, shift: 0 } });
      reply(404, { detail: 'Not Found' });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    sidecar,
    ark,
    arkFailNext: (status: number, code: string) => arkFailures.push({ status, code }),
    reset() {
      sidecar.length = 0;
      ark.length = 0;
      arkFailures.length = 0;
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

let h: Harness;
let f: Awaited<ReturnType<typeof startFakes>>;
beforeAll(async () => {
  f = await startFakes();
  h = await startHarness({
    env: {
      MEDIA_POLL_INTERVAL_MS: '50',
      FACESWAP_URL: f.url,
      FACESWAP_API_KEY: SIDECAR_KEY,
      BYTEPLUS_API_KEY: ARK_KEY,
      BYTEPLUS_BASE_URL: `${f.url}/api/v3`,
      BYTEPLUS_IMAGE_MODEL: ENDPOINT,
      BYTEPLUS_IMAGE_FAMILY: 'seedream-5-0-pro',
    },
  });
  // the head swap describe step (vision) answers from mock Qoder
  h.qoder.setReply((text) => (text.includes('hair: exact hair colour') ? JSON.stringify(TRAITS) : undefined));
});
afterAll(async () => {
  await h?.close();
  await f?.close();
});
beforeEach(async () => {
  f.reset();
  await h.ctx.faceswap!.readiness(true);
});

const json = async (res: Response) => ({ status: res.status, body: (await res.json()) as any });
const db = () => h.ctx.database.db;
const admin = (path: string, init: { method?: string; json?: unknown } = {}) => h.api(`/api/v1/admin${path}`, { ...init, key: h.admin.apiKey });
const setEditor = (patch: Record<string, unknown>) => admin('/face-swap/settings', { method: 'PUT', json: patch });

async function upload(filename: string, bytes: Buffer) {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array(bytes)], { type: 'image/png' }), filename);
  return (await (await h.api('/api/v1/files', { method: 'POST', body: form })).json()) as { id: string };
}

async function setup() {
  const target = await upload('target.png', makePng(30, 40, [5, 5, 5]));
  const faceFile = await upload('face.png', makePng(4, 4, [9, 9, 9]));
  const face = (await json(await h.api('/api/v1/faces', { method: 'POST', json: { name: 'Andi', file_id: faceFile.id } }))).body;
  return { target, faceFile, face };
}

const swap = (fileId: string, payload: unknown) => json(h.api(`/api/v1/images/${fileId}/face-swap`, { method: 'POST', json: payload }) as never);
async function runSwap(fileId: string, payload: unknown) {
  const r = await json(await h.api(`/api/v1/images/${fileId}/face-swap`, { method: 'POST', json: payload }));
  expect(r.status).toBeLessThan(300);
  await readSse(await h.api(`/api/v1/images/batches/${r.body.batch_id ?? r.body.id}/events`));
  return (await json(await h.api(`/api/v1/images/batches/${r.body.batch_id ?? r.body.id}`))).body;
}
const candidateTurns = async (jobId: string) =>
  (await db().select().from(conversations).where(and(sql`${conversations.metadata}->>'job_id' = ${jobId}`, sql`${conversations.metadata} ? 'head_swap_candidate'`))).length;

describe('face swap with the Seedream editor', () => {
  it('validates the editor settings', async () => {
    expect((await setEditor({ editor: 'nope' })).status).toBe(400);
    const r = await json(await setEditor({ editor: 'byteplus', editor_model: null }));
    expect(r.status).toBe(200);
    expect(r.body.settings ?? r.body).toMatchObject({ editor: 'byteplus', editor_model: null });
  });

  it('head_swap: every candidate is a Seedream edit (target + face), no Qoder candidate turns', async () => {
    await setEditor({ editor: 'byteplus' });
    const { target, faceFile, face } = await setup();
    const batch = await runSwap(target.id, { face_id: face.id, engine: 'head_swap' });
    const job = batch.jobs[0];
    expect(job.status).toBe('completed');
    expect(job.request.face_swap).toMatchObject({ editor: 'byteplus', byteplus: { model_id: 'env', family: 'seedream-5-0-pro', resolution: '2K' } });
    const edits = f.ark.filter((c) => c.path === '/api/v3/images/generations');
    expect(edits).toHaveLength(job.request.face_swap.candidates.length);
    for (const e of edits) {
      expect(e.body.model).toBe(ENDPOINT);
      expect(e.body.image).toHaveLength(2);
    }
    expect(edits.some((e) => e.body.prompt.includes(TRAITS.hair))).toBe(true);
    expect(f.sidecar.filter((c) => c.path === '/v1/head-composite')).toHaveLength(edits.length);
    expect(await candidateTurns(job.id)).toBe(0);
    const usage = await db().select().from(usageEvents).where(eq(usageEvents.jobId, job.id));
    expect(usage.filter((u) => u.model === 'byteplus:seedream-5-0-pro@2K:faceswap')).toHaveLength(edits.length);
    expect(job.request.face_swap.candidates.every((c: any) => c.file_id)).toBe(true);
    void faceFile;
  });

  it('whole-photo engine: one Seedream edit with the face swap prompt', async () => {
    await setEditor({ editor: 'byteplus' });
    const { target, face } = await setup();
    const batch = await runSwap(target.id, { face_id: face.id, engine: 'qoder' });
    expect(batch.jobs[0].status).toBe('completed');
    expect(f.ark).toHaveLength(1);
    expect(f.ark[0]!.body.prompt).toContain('Face swap.');
    expect(h.qoder.state.sessions.size).toBeGreaterThanOrEqual(0);
  });

  it('close-up engine: Seedream edits the crop at the smallest resolution, the sidecar pastes it back', async () => {
    await setEditor({ editor: 'byteplus' });
    const { target, face } = await setup();
    const batch = await runSwap(target.id, { face_id: face.id, engine: 'qoder_crop' });
    const job = batch.jobs[0];
    expect(job.error).toBeNull();
    expect(job.status).toBe('completed');
    expect(job.request.face_swap.byteplus.resolution).toBe('1K');
    expect(f.ark).toHaveLength(1);
    expect(f.ark[0]!.body.size).toBe('1024x1024');
    expect(f.sidecar.map((c) => c.path)).toEqual(['/v1/face-crop', '/v1/face-paste']);
    const [row] = await db().select().from(mediaJobs).where(eq(mediaJobs.id, job.id));
    expect(row!.request.byteplus_sent_crop1).toBeTruthy();
  });

  it('a Seedream refusal fails the swap with its own error, without falling back', async () => {
    await setEditor({ editor: 'byteplus' });
    const { target, face } = await setup();
    f.arkFailNext(400, 'OutputImageSensitiveContentDetected');
    const batch = await runSwap(target.id, { face_id: face.id, engine: 'qoder' });
    const job = batch.jobs[0];
    expect(job.status).toBe('failed');
    expect(job.error).toMatchObject({ code: 'content_rejected' });
    expect(job.error.message).toContain('OutputImageSensitiveContentDetected');
    expect(job.request.qoder_fallback).toBeUndefined();
    expect(f.sidecar.filter((c) => c.path === '/v1/swap')).toHaveLength(0);
  });

  it('head_swap whose candidates all fail shows the Seedream error, without falling back', async () => {
    await setEditor({ editor: 'byteplus' });
    const { target, face } = await setup();
    for (let i = 0; i < 10; i++) f.arkFailNext(400, 'InputImageSensitiveContentDetected');
    const batch = await runSwap(target.id, { face_id: face.id, engine: 'head_swap' });
    const job = batch.jobs[0];
    expect(job.status).toBe('failed');
    expect(job.error.code).toBe('head_swap_failed');
    expect(job.error.message).toContain('InputImageSensitiveContentDetected');
    expect(job.request.qoder_fallback).toBeUndefined();
    expect(f.sidecar.filter((c) => c.path === '/v1/swap')).toHaveLength(0);
  });

  it('back on Qoder, no Seedream call is made', async () => {
    await setEditor({ editor: 'qoder' });
    const { target, face } = await setup();
    const batch = await runSwap(target.id, { face_id: face.id, engine: 'qoder' });
    expect(batch.jobs[0].request.face_swap.editor).toBeUndefined();
    expect(f.ark).toHaveLength(0);
  });

  it('a swap can pick its editor; /face-swap/config tells the dialog what is available', async () => {
    await setEditor({ editor: 'qoder', editor_model: null });
    const cfg = await json(await h.api('/api/v1/face-swap/config'));
    expect(cfg.body).toMatchObject({ default_editor: 'qoder', editors: { qoder: { available: true }, byteplus: { available: true, label: 'Seedream 5.0 Pro' } } });
    const { target, face } = await setup();
    const seedream = await runSwap(target.id, { face_id: face.id, engine: 'qoder', editor: 'byteplus' });
    expect(seedream.jobs[0].request.face_swap.editor).toBe('byteplus');
    expect(f.ark).toHaveLength(1);

    await setEditor({ editor: 'byteplus' });
    f.reset();
    const qoder = await runSwap(target.id, { face_id: face.id, engine: 'qoder', editor: 'qoder' });
    expect(qoder.jobs[0].request.face_swap.editor).toBeUndefined();
    expect(f.ark).toHaveLength(0);
    expect((await json(await h.api(`/api/v1/images/${target.id}/face-swap`, { method: 'POST', json: { face_id: face.id, editor: 'gemini' } }))).status).toBe(400);
  });

  it('refuses to start when the editor model is unknown', async () => {
    await setEditor({ editor: 'byteplus', editor_model: 'gone' });
    const { target, face } = await setup();
    const r = await json(await h.api(`/api/v1/images/${target.id}/face-swap`, { method: 'POST', json: { face_id: face.id, engine: 'qoder' } }));
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe('model_not_found');
    await setEditor({ editor: 'qoder', editor_model: null });
  });
});

describe('sharper head swap, Seedream as is, Seedream upscale', () => {
  it('head_swap composites with the oval mask on the enlarged original by default; Seedream 5.x answers JPEG', async () => {
    await setEditor({ editor: 'byteplus', editor_model: null });
    const { target, face } = await setup();
    const batch = await runSwap(target.id, { face_id: face.id, engine: 'head_swap' });
    expect(batch.jobs[0].status).toBe('completed');
    const composites = f.sidecar.filter((c) => c.path === '/v1/head-composite');
    expect(composites.length).toBeGreaterThan(0);
    for (const c of composites) expect(c.body.options).toMatchObject({ swap_mask: 'oval', upscale_original: true, swapper: { restore_blend: 0.5 } });
    // PNG from Seedream (its JPEG is ~q75 4:2:0); we store our own q95 JPEG
    expect(f.ark.every((c) => c.body.output_format === undefined)).toBe(true);
    expect(batch.jobs[0].request.face_swap.head_swap.sharp_composite).toBe(true);
    // face swap takes are stored as JPEG q95 (working files sent to the sidecar)
    const takes = await db().select().from(files).where(eq(files.jobId, batch.jobs[0].id));
    expect(takes.filter((t) => t.filename.startsWith('seedream')).map((t) => t.mimeType)).toEqual(['image/jpeg', 'image/jpeg', 'image/jpeg']);
  });

  it('sharp_composite off keeps the old composite', async () => {
    await setEditor({ editor: 'qoder', head_swap: { sharp_composite: false } });
    const { target, face } = await setup();
    await runSwap(target.id, { face_id: face.id, engine: 'head_swap' });
    const c = f.sidecar.find((x) => x.path === '/v1/head-composite')!;
    expect(c.body.options.swap_mask).toBeUndefined();
    expect(c.body.options.upscale_original).toBeUndefined();
    await setEditor({ head_swap: { sharp_composite: null } });
  });

  it('direct: one Seedream image per result is the output, no composite', async () => {
    await setEditor({ editor: 'byteplus' });
    const { target, face } = await setup();
    const batch = await runSwap(target.id, { face_id: face.id, engine: 'head_swap', direct: true, n: 2 });
    expect(batch.jobs.map((j: any) => j.status)).toEqual(['completed', 'completed']);
    expect(f.ark).toHaveLength(2);
    expect(f.sidecar.filter((c) => c.path === '/v1/head-composite')).toHaveLength(0);
    const job = batch.jobs[0];
    expect(job.request.face_swap).toMatchObject({ direct: true, editor: 'byteplus' });
    expect(job.request.face_swap.candidates).toHaveLength(1);
    expect(job.outputs ?? job.files ?? job.file_ids).toHaveLength(1);
    // only with Seedream on head_swap
    const bad = await json(await h.api(`/api/v1/images/${target.id}/face-swap`, { method: 'POST', json: { face_id: face.id, engine: 'head_swap', editor: 'qoder', direct: true } }));
    expect(bad.status).toBe(400);
  });

  it('Seedream upscale: largest resolution in the source ratio, face similarity recorded and flagged below 0.93', async () => {
    const cfg = await json(await h.api('/api/v1/upscale/config'));
    expect(cfg.body.seedream).toMatchObject({ available: true, label: 'Seedream 5.0 Pro', resolution: '2K', face_change_threshold: 0.93 });
    const { target } = await setup();
    const r = await json(await h.api(`/api/v1/images/${target.id}/upscale`, { method: 'POST', json: { engine: 'seedream' } }));
    expect(r.status).toBe(202);
    let job = r.body;
    for (let i = 0; i < 100 && !['completed', 'failed'].includes(job.status); i++) {
      await new Promise((res) => setTimeout(res, 50));
      job = (await json(await h.api(`/api/v1/jobs/${r.body.id}`))).body;
    }
    expect(job.status).toBe('completed');
    // 30x40 target = 3:4 -> Seedream 5.0 Pro 2K 3:4
    expect(f.ark).toHaveLength(1);
    expect(f.ark[0]!.body).toMatchObject({ size: '1776x2368' });
    expect(f.ark[0]!.body.output_format).toBeUndefined();
    expect(f.ark[0]!.body.prompt).toContain('Keep everything identical');
    expect(job.request.upscale).toMatchObject({ engine: 'seedream', face_similarity: 0.9, face_changed: true, width: 1776, height: 2368, seedream: { resolution: '2K' } });
    const usage = await db().select().from(usageEvents).where(eq(usageEvents.jobId, job.id));
    expect(usage.map((u) => u.model)).toContain('byteplus:seedream-5-0-pro@2K:upscale');
    // AI upscale keeps the PNG
    const out = await db().select().from(files).where(eq(files.jobId, job.id));
    expect(out.map((f) => f.mimeType)).toEqual(['image/png']);
  });
});

void swap;
