import { and, eq, isNull } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { AppContext } from '../../context.js';
import { mediaJobs } from '../../db/schema.js';
import { batchViewOf, IMAGE_SIZES, SEEDREAM_UPSCALE_FACE_MIN, UPSCALE_ENGINES, type ImageBatchView, type ImageRequest, imageBatchJson, isTerminal, jobTopic, MAX_IMAGE_BATCH, type MediaJobEvent, type MediaJobView, mediaJobJson, type VideoRequest } from '../../core/media.js';
import { MAX_VARIATIONS, VARIATION_AXES } from '../../core/variations.js';
import { WEBHOOK_EVENTS } from '../../core/webhooks.js';
import { badRequest } from '../../errors.js';
import type { Env } from '../../http.js';
import { seedreamOutputSize } from '../../providers/byteplus.js';
import { FOLAX_PROMPT_MAX, FOLAX_RATIOS } from '../../providers/folax.js';
import { UPSCALE_MAX_PIXELS, UPSCALE_MODES, UPSCALE_SCALES } from '../../providers/upscale.js';
import { assertUploadSize, body, fileView, formFiles, limitParam, type SseEvent, saveUpload, sse } from './util.js';

/** Media bodies are validated by MediaService; here we only map snake_case → the service request. */
const JOB_STATUSES = ['queued', 'in_progress', 'completed', 'failed'] as const;

const imageBody = z.object({
  prompt: z.unknown(),
  size: z.unknown().optional(),
  enhance: z.unknown().optional(),
  input_file_ids: z.unknown().optional(),
  provider: z.unknown().optional(),
  /** Provider `byteplus` only: 1K / 1.5K / 2K / 3K / 4K (what the configured Seedream family offers). */
  resolution: z.unknown().optional(),
  /** Provider `byteplus` only: id of one of the admin's BytePlus models (`GET /models` → image_providers byteplus `models`). */
  byteplus_model: z.unknown().optional(),
  /** 1–10 parallel jobs (Qoder: 1 image each, Folax: 2 each); when present the response is a batch instead of a single job. */
  n: z.unknown().optional(),
  /** true or {vary, keep}: every image gets its own variation of the prompt. */
  variations: z.unknown().optional(),
  /** The user's typed text when `prompt` is already enhanced; used by `variations`. */
  user_prompt: z.unknown().optional(),
  async: z.boolean().optional(),
  callback_url: z.unknown().optional(),
  /** false: keep the job(s) out of the gallery and off the user's devices (bulk generation); still readable by id. */
  gallery: z.boolean().optional(),
});

const upscaleBody = z.object({
  scale: z.union(UPSCALE_SCALES.map((n) => z.literal(n))).optional(),
  mode: z.enum(UPSCALE_MODES).optional(),
  /** `seedream`: AI upscale on BytePlus (sharper; small details may change). Default `esrgan`. */
  engine: z.enum(UPSCALE_ENGINES).optional(),
  callback_url: z.string().optional(),
});

const videoBody = z.object({
  prompt: z.unknown(),
  seconds: z.unknown().optional(),
  resolution: z.unknown().optional(),
  ratio: z.unknown().optional(),
  audio: z.unknown().optional(),
  first_frame_file_id: z.unknown().optional(),
  last_frame_file_id: z.unknown().optional(),
  reference_file_ids: z.unknown().optional(),
  enhance: z.unknown().optional(),
  provider: z.unknown().optional(),
  callback_url: z.unknown().optional(),
});

const enhanceBody = z.object({
  prompt: z.string(),
  kind: z.enum(['image', 'video']).optional(),
  purpose: z.string().max(200).optional(),
  style: z.string().max(200).optional(),
  model: z.string().min(1).optional(),
  /** Images the prompt goes with: image edits, or a video's frames / references. */
  input_file_ids: z.array(z.string()).max(3).optional(),
  first_frame_file_id: z.string().min(1).optional(),
  last_frame_file_id: z.string().min(1).optional(),
  reference_file_ids: z.array(z.string()).max(10).optional(),
});

const axes = z.array(z.enum(VARIATION_AXES));
const variationsBody = z.object({
  prompt: z.string(),
  kind: z.enum(['image', 'video']).optional(),
  reference_file_ids: z.array(z.string()).optional(),
  first_frame_file_id: z.string().min(1).optional(),
  vary: axes.optional(),
  keep: axes.optional(),
  avoid: z.array(z.string()).optional(),
  n: z.number().int().min(1).max(MAX_VARIATIONS).optional(),
  /** The user's own words before enhancing: details they asked for stay unless `vary` is sent. */
  user_prompt: z.string().optional(),
  model: z.string().min(1).optional(),
});

/** POST /files, GET /files/:id */
export function fileRoutes(ctx: AppContext) {
  const app = new Hono<Env>();

  app.post('/files', async (c) => {
    assertUploadSize(c);
    const form = await c.req.parseBody({ all: true }).catch(() => {
      throw badRequest('Expected multipart/form-data with a `file` field', 'invalid_multipart');
    });
    const [file] = formFiles(form, 'file');
    if (!file) throw badRequest('Missing `file` field', 'validation_error');
    const saved = await saveUpload(ctx.store, c.get('user').id, file);
    return c.json(fileView(saved, ctx.store), 201);
  });

  app.get('/files/:id', async (c) => {
    const userId = c.get('user').id;
    const file = await ctx.store.get(c.req.param('id'), userId);
    // the creation this file came from, while it is still in the gallery (not trashed)
    let jobId: string | null = null;
    if (file.jobId) {
      const [job] = await ctx.database.db
        .select({ id: mediaJobs.id })
        .from(mediaJobs)
        .where(and(eq(mediaJobs.id, file.jobId), eq(mediaJobs.userId, userId), isNull(mediaJobs.deletedAt)));
      jobId = job?.id ?? null;
    }
    return c.json({ ...fileView(file, ctx.store), job_id: jobId });
  });

  return app;
}

/** /images, /videos, /jobs */
export function mediaJobRoutes(ctx: AppContext) {
  const app = new Hono<Env>();

  app.post('/images', async (c) => {
    const b = await body(c, imageBody);
    const req = {
      userId: c.get('user').id,
      prompt: b.prompt,
      size: b.size,
      enhance: b.enhance,
      inputFileIds: b.input_file_ids,
      provider: b.provider,
      resolution: b.resolution,
      byteplusModel: b.byteplus_model,
      variations: b.variations,
      userPrompt: b.user_prompt,
      callbackUrl: b.callback_url,
      ...(b.gallery === false ? { extra: { hidden: true } } : {}),
    } as ImageRequest;
    if (b.n !== undefined) {
      const batch = await ctx.media.createImageBatch(req, typeof b.n === 'number' ? b.n : Number.NaN, { wait: !b.async });
      return c.json(imageBatchJson(batch), b.async ? 202 : 200);
    }
    if (b.async) return c.json(mediaJobJson(await ctx.media.createImageJob(req)), 202);
    return c.json(mediaJobJson(await ctx.media.generateImage(req)));
  });

  /** Upscale 2x/4x on the upscale sidecar (GPU, CPU fallback; ~30–90 s). Free, no limits. Always async: 202. */
  app.post('/images/:fileId/upscale', async (c) => {
    const b = await body(c, upscaleBody);
    const job = await ctx.media.upscale({ userId: c.get('user').id, fileId: c.req.param('fileId'), scale: b.scale, mode: b.mode, engine: b.engine, callbackUrl: b.callback_url });
    return c.json(mediaJobJson(job), 202);
  });

  /** What the upscale dialog offers; `gpu` = the fast backend answered its (cached) readiness probe. */
  app.get('/upscale/config', async (c) =>
    c.json({
      available: !!ctx.upscaler,
      gpu: ctx.upscaler ? await ctx.upscaler.gpuReady() : false,
      max_pixels: UPSCALE_MAX_PIXELS,
      scales: UPSCALE_SCALES,
      modes: UPSCALE_MODES,
      default_scale: 4,
      default_mode: 'natural',
      // AI upscale on Seedream: BytePlus's default model at its largest resolution
      seedream: (() => {
        const m = ctx.byteplus.available ? ctx.byteplus.defaultModel() : null;
        return m
          ? { available: true, label: m.label, resolution: m.spec.resolutions[m.spec.resolutions.length - 1], face_change_threshold: SEEDREAM_UPSCALE_FACE_MIN }
          : { available: false };
      })(),
    }),
  );

  app.post('/videos', async (c) => {
    const b = await body(c, videoBody);
    const req = {
      userId: c.get('user').id,
      prompt: b.prompt,
      seconds: b.seconds,
      resolution: b.resolution,
      ratio: b.ratio,
      audio: b.audio,
      firstFrameFileId: b.first_frame_file_id,
      lastFrameFileId: b.last_frame_file_id,
      referenceFileIds: b.reference_file_ids,
      enhance: b.enhance,
      provider: b.provider,
      callbackUrl: b.callback_url,
    } as VideoRequest;
    return c.json(mediaJobJson(await ctx.media.createVideoJob(req)), 202);
  });

  /** The gallery: newest first, `?cursor=<next_cursor>` for the next page until `has_more` is false. */
  app.get('/jobs', async (c) => {
    const kind = c.req.query('kind') || undefined;
    if (kind !== undefined && kind !== 'image' && kind !== 'video') throw badRequest('kind must be image or video', 'validation_error');
    const statusParam = c.req.query('status');
    const statuses = statusParam ? statusParam.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
    const bad = statuses?.filter((s) => !(JOB_STATUSES as readonly string[]).includes(s));
    if (bad?.length) throw badRequest(`status must be one or more of ${JOB_STATUSES.join(', ')}`, 'validation_error', { param: 'status' });
    const page = await ctx.media.listJobsPage(c.get('user').id, {
      kind,
      batchId: c.req.query('batch_id') || undefined,
      statuses: statuses as MediaJobView['status'][] | undefined,
      limit: limitParam(c.req.query('limit'), 20, 100),
      cursor: c.req.query('cursor') || undefined,
    });
    return c.json({ data: page.items.map(mediaJobJson), next_cursor: page.nextCursor, has_more: page.nextCursor !== null });
  });

  app.get('/jobs/:id', async (c) => c.json(mediaJobJson(await ctx.media.getJob(c.req.param('id'), c.get('user').id))));

  app.get('/jobs/:id/events', async (c) => {
    const id = c.req.param('id');
    const userId = c.get('user').id;
    await ctx.media.getJob(id, userId); // 404 before switching to SSE
    return sse(c, (signal) => jobEvents(ctx, id, userId, signal));
  });

  app.get('/images/batches/:id', async (c) => c.json(imageBatchJson(await ctx.media.getBatch(c.req.param('id'), c.get('user').id))));

  app.get('/images/batches/:id/events', async (c) => {
    const batch = await ctx.media.getBatch(c.req.param('id'), c.get('user').id); // 404 before switching to SSE
    return sse(c, (signal) => batchEvents(ctx, batch, c.get('user').id, signal));
  });

  return app;
}

/**
 * SSE of a whole batch: `batch` snapshot, then `progress` (per job, with the batch's progress), `job.completed` /
 * `job.failed` as each image finishes, and a final `batch.done` with the aggregate (status completed|partial|failed).
 */
async function* batchEvents(ctx: AppContext, initial: ImageBatchView, userId: string, signal: AbortSignal): AsyncGenerator<SseEvent> {
  const queue: MediaJobEvent[] = [];
  let wake: (() => void) | undefined;
  const unsubscribes = initial.jobs.map((j) =>
    ctx.bus.subscribe<MediaJobEvent>(jobTopic(j.id), (e) => {
      queue.push(e);
      wake?.();
    }),
  );
  const onAbort = () => wake?.();
  signal.addEventListener('abort', onAbort, { once: true });
  let seq = 0;
  try {
    // re-read after subscribing so nothing that finished in between is missed
    const batch = await ctx.media.getBatch(initial.id, userId);
    const jobs = new Map<string, MediaJobView>(batch.jobs.map((j) => [j.id, j]));
    const current = () => batchViewOf(batch.id, [...jobs.values()]);
    yield { event: 'batch', data: imageBatchJson(batch), id: ++seq };
    while (!signal.aborted && !batch.jobs.every((j) => isTerminal(jobs.get(j.id)!.status))) {
      if (!queue.length) await new Promise<void>((r) => (wake = r));
      wake = undefined;
      while (queue.length) {
        const e = queue.shift()!;
        if (e.type === 'progress') {
          const j = jobs.get(e.id);
          if (!j || isTerminal(j.status)) continue;
          jobs.set(e.id, { ...j, status: e.status, progress: e.progress });
          yield { event: 'progress', data: { id: e.id, status: e.status, progress: e.progress, batch_progress: current().progress }, id: ++seq };
          continue;
        }
        if (isTerminal(jobs.get(e.job.id)?.status ?? 'queued')) continue;
        jobs.set(e.job.id, e.job);
        yield { event: `job.${e.type}`, data: mediaJobJson(e.job), id: ++seq };
      }
    }
    if (!signal.aborted) yield { event: 'batch.done', data: imageBatchJson(current()), id: ++seq };
  } finally {
    for (const u of unsubscribes) u();
    signal.removeEventListener('abort', onAbort);
  }
}

/** Snapshot first, then bus events until the job is terminal. Subscribes before the snapshot so nothing slips through. */
async function* jobEvents(ctx: AppContext, id: string, userId: string, signal: AbortSignal): AsyncGenerator<SseEvent> {
  const queue: MediaJobEvent[] = [];
  let wake: (() => void) | undefined;
  const unsubscribe = ctx.bus.subscribe<MediaJobEvent>(jobTopic(id), (e) => {
    queue.push(e);
    wake?.();
  });
  const onAbort = () => wake?.();
  signal.addEventListener('abort', onAbort, { once: true });
  let seq = 0;
  try {
    const job = await ctx.media.getJob(id, userId);
    yield { event: 'job', data: mediaJobJson(job), id: ++seq };
    if (isTerminal(job.status)) return;
    while (!signal.aborted) {
      if (!queue.length) await new Promise<void>((r) => (wake = r));
      wake = undefined;
      while (queue.length) {
        const e = queue.shift()!;
        if (e.type === 'progress') {
          yield { event: 'progress', data: { id: e.id, status: e.status, progress: e.progress }, id: ++seq };
          continue;
        }
        yield { event: e.type, data: mediaJobJson(e.job), id: ++seq };
        return;
      }
    }
  } finally {
    unsubscribe();
    signal.removeEventListener('abort', onAbort);
  }
}

/** BytePlus Seedream (explicit choice only): the admin's enabled models with resolutions, real output pixels and price. */
function byteplusProvider(ctx: AppContext) {
  const models = ctx.byteplus.usableModels().map((m) => ({
    id: m.id,
    label: m.label,
    family: m.family,
    family_label: m.spec.label,
    resolutions: m.spec.resolutions,
    default_resolution: m.spec.defaultResolution,
    max_edit_inputs: Math.min(3, m.spec.maxRefs),
    output_sizes: Object.fromEntries(m.spec.resolutions.map((r) => [r, Object.fromEntries(IMAGE_SIZES.map((s) => [s, seedreamOutputSize(m.family, r, s)]))])),
    price_per_image_usd: m.spec.pricePerImage,
  }));
  const def = ctx.byteplus.defaultModel();
  const top = models.find((m) => m.id === def?.id);
  if (!top) return { id: 'byteplus', available: false, edits: false, images_per_call: 1, max_n: MAX_IMAGE_BATCH, models: [], default_model: null };
  const { id: _id, ...defaults } = top;
  return { id: 'byteplus', available: true, edits: true, images_per_call: 1, max_n: MAX_IMAGE_BATCH, sizes: IMAGE_SIZES, default_model: top.id, models, ...defaults };
}

/** `image_providers` and `video_providers` sections of GET /models. */
export function imageProviders(ctx: AppContext) {
  return {
    image_providers: [
      { id: 'qoder', available: true, edits: true, images_per_call: 1, max_n: MAX_IMAGE_BATCH, sizes: IMAGE_SIZES },
      {
        id: 'folax',
        available: !!ctx.folax,
        // edits: explicit provider "folax", exactly 1 input image, n = 1, shared weekly quota (GET /folax/status)
        edits: !!ctx.folax,
        max_edit_inputs: 1,
        images_per_call: 2,
        max_n: MAX_IMAGE_BATCH,
        ratios: FOLAX_RATIOS,
        prompt_max: FOLAX_PROMPT_MAX,
      },
      byteplusProvider(ctx),
    ],
    default_image_provider: ctx.config.IMAGE_PROVIDER_DEFAULT,
    video_providers: [
      { id: 'qoder', available: true, modes: ['text_to_video', 'first_frame_to_video', 'reference_to_video'] },
      // image-to-video only; fixed 5 s / 720p / no audio / aspect of the image; vendor watermark; shared weekly quota
      { id: 'folax', available: !!ctx.folax, modes: ['first_frame_to_video'], seconds: 5, resolution: '720P', audio: false, watermark: true },
    ],
    default_video_provider: 'qoder',
  };
}

/** POST /prompts/enhance and /prompts/variations. */
export function promptRoutes(ctx: AppContext) {
  const app = new Hono<Env>();

  app.post('/prompts/enhance', async (c) => {
    const b = await body(c, enhanceBody);
    const userId = c.get('user').id;
    await ctx.usage.assertWithinLimit(userId);
    return c.json(
      await ctx.enhancer.enhance({
        userId,
        prompt: b.prompt,
        kind: b.kind,
        purpose: b.purpose,
        style: b.style,
        model: b.model,
        inputFileIds: b.input_file_ids,
        firstFrameFileId: b.first_frame_file_id,
        lastFrameFileId: b.last_frame_file_id,
        referenceFileIds: b.reference_file_ids,
      }),
    );
  });

  /** POST /prompts/variations — the "Other variation" button: rewrites a prompt so outfit, colours, background… change. */
  app.post('/prompts/variations', async (c) => {
    const b = await body(c, variationsBody);
    const userId = c.get('user').id;
    await ctx.usage.assertWithinLimit(userId);
    return c.json(
      await ctx.variator.vary({
        userId,
        prompt: b.prompt,
        kind: b.kind,
        referenceFileIds: b.reference_file_ids,
        firstFrameFileId: b.first_frame_file_id,
        vary: b.vary,
        keep: b.keep,
        avoid: b.avoid,
        n: b.n,
        userPrompt: b.user_prompt,
        model: b.model,
      }),
    );
  });

  return app;
}

/** /webhooks */
export function webhookRoutes(ctx: AppContext) {
  const app = new Hono<Env>();
  const view = (w: { id: string; url: string; events: string[]; createdAt: Date }) => ({ id: w.id, url: w.url, events: w.events, created_at: w.createdAt.toISOString() });

  app.get('/webhooks', async (c) => c.json({ data: (await ctx.webhooks.list(c.get('user').id)).map(view), available_events: WEBHOOK_EVENTS }));

  app.post('/webhooks', async (c) => {
    const b = await body(c, z.object({ url: z.string().min(1), events: z.array(z.enum(WEBHOOK_EVENTS)).min(1) }));
    const hook = await ctx.webhooks.create(c.get('user').id, b);
    return c.json({ ...view(hook), secret: hook.secret }, 201);
  });

  app.delete('/webhooks/:id', async (c) => {
    await ctx.webhooks.remove(c.get('user').id, c.req.param('id'));
    return c.body(null, 204);
  });

  app.post('/webhooks/:id/test', async (c) => c.json(await ctx.webhooks.sendTest(c.get('user').id, c.req.param('id'))));

  return app;
}
