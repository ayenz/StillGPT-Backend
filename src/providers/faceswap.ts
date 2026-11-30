import { AppError } from '../errors.js';
import type { Logger } from '../log.js';

/** Options of the inswapper engine (`POST /v1/swap` `options`). */
export interface SwapperOptions {
  target_faces: 'largest' | 'all';
  identity_mode: 'average' | 'frontal';
  det_thresh: number;
  restorer: 'codeformer' | 'gfpgan' | 'off';
  restore_blend: number;
  codeformer_fidelity: number;
}

export interface FaceSwapImage {
  bytes: Buffer;
  mimeType: string;
  width: number;
  height: number;
}

export interface SwapResult extends FaceSwapImage {
  targetFaces: number;
  sourceFaces: number;
  /** Which sidecar swapped: the GPU box or the CPU sidecar (fallback). */
  backend: 'gpu' | 'cpu';
  timingsMs: Record<string, number>;
}

/** The GPU box for `/v1/swap` and `/v1/head-composite` (the sidecar with FACESWAP_DEVICE=cuda, over ZeroTier). */
export interface FaceSwapGpuConfig {
  baseUrl: string;
  apiKey?: string;
  /** Per call, including the wait behind a running upscale on the same GPU; past it the swap falls back to the CPU. */
  timeoutMs: number;
}

/** Square around the target's largest face: `[x, y, side, side]` in original (EXIF-corrected) pixels. */
export type FaceBox = [number, number, number, number];

export interface CropResult {
  /** PNG, size×size. */
  crop: Buffer;
  box: FaceBox;
  faces: number;
}

/** How the sidecar aligned a pasted patch onto the base crop (landmark similarity transform). */
export interface PasteAlignment {
  scale: number;
  rotation_deg: number;
  shift: number;
}

export interface PasteResult extends FaceSwapImage {
  alignment?: PasteAlignment;
}

/** What the sidecar measured on a head composite (selection features, see `headSwapCost`). */
export interface HeadCompositeFeatures {
  /** LAB distance of the hair colour around the face vs the original. */
  hair_dE: number;
  /** Expression change (smile width + mouth height vs inter-ocular distance). */
  d_expr: number;
  /** Cosine similarity (w600k) of the final face to the identity. */
  identity: number;
  /** SIFT/RANSAC alignment found (false: same aspect ratio → uniform scale, or the centred fallback). */
  aligned: boolean;
  fallback: boolean;
  inliers: number;
}

/** `POST /v1/head-composite` `options` (sidecar defaults for everything left out). */
export interface HeadCompositeOptions {
  swapper?: Partial<SwapperOptions>;
  eye_keep?: boolean;
  color_match?: boolean;
  head_mask?: { up?: number; side?: number; down?: number; feather?: number };
  output_format?: 'jpeg' | 'png';
  jpeg_quality?: number;
  /** `oval`: the swapper only replaces brows to chin (fringe and side hair keep the candidate's detail). Default `box`. */
  swap_mask?: 'box' | 'oval';
  /** Enlarge the original (Lanczos) to the candidate's scale before compositing, so the head is not shrunk. */
  upscale_original?: boolean;
}

export interface HeadCompositeResult extends FaceSwapImage {
  features: HeadCompositeFeatures;
  backend: 'gpu' | 'cpu';
  timingsMs: Record<string, number>;
}

export interface FaceSwapReadiness {
  ready: boolean;
  models?: Record<string, unknown>;
  version?: string;
}

export interface FaceSwapOptions {
  /** Base URL of the faceswap sidecar, e.g. http://faceswap:8080 */
  baseUrl: string;
  /** Sent as `X-API-Key`; empty when the sidecar runs without auth. */
  apiKey?: string;
  log: Logger;
  fetchImpl?: typeof fetch;
  /** Per call. CPU inference of a big photo with restoration takes a while. Default 120 s. */
  timeoutMs?: number;
  /** Calls in flight at once; later calls wait in FIFO order. Default 2 (CPU bound). */
  concurrency?: number;
  /** How long a readiness probe result is reused. Default 30 s. */
  readyCacheMs?: number;
  /** `/v1/swap` and `/v1/head-composite` go here first; crop/paste always use `baseUrl`. */
  gpu?: FaceSwapGpuConfig;
}

/** AppError code of a `/v1/face-paste` rejection because the patch's face does not line up with the base. */
export const PATCH_MISALIGNED = 'patch_misaligned';

/** Sidecar `{detail}` codes → our job/API error codes. */
const CODES: Record<string, { status: number; code: string; message: string }> = {
  NO_FACE_IN_TARGET: { status: 400, code: 'no_face_in_target', message: 'No face found in the target image' },
  NO_FACE_IN_SOURCE: { status: 400, code: 'no_face_in_source', message: 'No face found in the face image' },
  // head-composite: Qoder's candidate has no face to swap
  NO_FACE_IN_GENERATED: { status: 400, code: 'no_face_in_generated', message: 'No face found in the generated image' },
  BAD_IMAGE: { status: 400, code: 'faceswap_failed', message: 'Face swap could not read an image' },
  TOO_LARGE: { status: 400, code: 'faceswap_failed', message: 'Image is too large for face swap (max 25 MB / 40 MP)' },
  // face-paste: the edited close-up does not line up with the base (different framing); callers may retry the edit
  PATCH_MISALIGNED: { status: 422, code: PATCH_MISALIGNED, message: 'The edited close-up does not line up with the photo' },
  AUTH_INVALID: { status: 503, code: 'faceswap_unavailable', message: 'Face swap service rejected the API key' },
};

/** The GPU target failed in a way the CPU sidecar may not (down, not ready, wrong key, timeout): fall back. */
class GpuDown extends Error {}

/** Sidecar codes caused by the inputs themselves: the CPU sidecar would answer the same, so no fallback. */
const INPUT_ERRORS = new Set(['NO_FACE_IN_TARGET', 'NO_FACE_IN_SOURCE', 'NO_FACE_IN_GENERATED', 'BAD_IMAGE', 'TOO_LARGE', 'INVALID_REQUEST']);

/**
 * Client for the faceswap sidecar (Python: InsightFace + inswapper + face restore). Images travel as base64 JSON.
 * CPU calls are CPU bound, so only `concurrency` run at once; the rest wait in FIFO order. With `gpu` set, `/v1/swap`
 * tries the GPU box first (when its cached probe says it is ready with swap on CUDA) and falls back to the CPU sidecar
 * when it is unreachable, times out or answers 5xx/401/404; rejections of the inputs end the call without fallback.
 */
export class FaceSwapClient {
  private readonly fetch: typeof fetch;
  private readonly limit: number;
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  private readyCache: { at: number; value: FaceSwapReadiness } | null = null;
  private gpuReadyCache: { at: number; ready: boolean } | null = null;

  constructor(private readonly o: FaceSwapOptions) {
    this.fetch = o.fetchImpl ?? fetch;
    this.limit = Math.max(1, o.concurrency ?? 2);
  }

  async swap(target: Buffer, sources: Buffer[], options: Partial<SwapperOptions> = {}): Promise<SwapResult> {
    const { body, backend } = await this.gpuFirst<SwapResponse>('/v1/swap', { target: b64(target), sources: sources.map(b64), options });
    return toSwap(body, backend);
  }

  /**
   * Head swap composite (`POST /v1/head-composite`): aligns Qoder's `generated` candidate to the `original`, swaps the
   * identity of `sources` into it, keeps the candidate's eyes, blends the head into the original and measures it.
   * Same GPU-first / CPU-fallback policy as `swap`.
   */
  /** ArcFace similarity of the main face in two images (CPU sidecar); null when either has no face. */
  async faceSimilarity(a: Buffer, b: Buffer): Promise<number | null> {
    const r = await this.call<{ similarity: number | null }>('/v1/face-similarity', { a: b64(a), b: b64(b) });
    return typeof r.similarity === 'number' ? r.similarity : null;
  }

  async headComposite(original: Buffer, generated: Buffer, sources: Buffer[], options: HeadCompositeOptions = {}): Promise<HeadCompositeResult> {
    const { body: r, backend } = await this.gpuFirst<HeadCompositeResponse>('/v1/head-composite', {
      original: b64(original),
      generated: b64(generated),
      sources: sources.map(b64),
      options,
    });
    const f = (r.features ?? {}) as Partial<Record<keyof HeadCompositeFeatures, unknown>>;
    const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
    return {
      bytes: Buffer.from(r.image, 'base64'),
      mimeType: r.mime_type,
      width: r.width,
      height: r.height,
      features: {
        hair_dE: num(f.hair_dE, 99),
        d_expr: num(f.d_expr, 1),
        identity: num(f.identity, 0),
        aligned: f.aligned === true,
        fallback: f.fallback === true,
        inliers: num(f.inliers, 0),
      },
      backend,
      timingsMs: r.timings_ms ?? {},
    };
  }

  /** The GPU box when its cached probe says ready (falling back to the CPU sidecar when it fails), else the CPU sidecar. */
  private async gpuFirst<T>(path: string, payload: unknown): Promise<{ body: T; backend: 'gpu' | 'cpu' }> {
    if (this.o.gpu && (await this.gpuReady())) {
      try {
        return { body: await this.gpuRequest<T>(this.o.gpu, path, payload), backend: 'gpu' };
      } catch (err) {
        if (!(err instanceof GpuDown)) throw err;
        this.gpuReadyCache = { at: Date.now(), ready: false };
        this.o.log.warn('faceswap.gpu_fallback', { path, reason: err.message });
      }
    }
    return { body: await this.call<T>(path, payload), backend: 'cpu' };
  }

  /** The GPU box is configured and its (cached) `/health/ready` says ready with the swap models on CUDA. */
  async gpuReady(fresh = false): Promise<boolean> {
    const gpu = this.o.gpu;
    if (!gpu) return false;
    const ttl = this.o.readyCacheMs ?? 30_000;
    if (!fresh && this.gpuReadyCache && Date.now() - this.gpuReadyCache.at < ttl) return this.gpuReadyCache.ready;
    let ready = false;
    try {
      const res = await this.fetch(`${trimSlash(gpu.baseUrl)}/health/ready`, { headers: keyHeader(gpu.apiKey), signal: AbortSignal.timeout(5000) });
      const body = (await res.json().catch(() => ({}))) as { ready?: unknown; models?: { device?: unknown } };
      ready = res.ok && body.ready === true && body.models?.device === 'cuda';
    } catch {
      ready = false;
    }
    this.gpuReadyCache = { at: Date.now(), ready };
    return ready;
  }

  private async gpuRequest<T>(gpu: FaceSwapGpuConfig, path: string, payload: unknown): Promise<T> {
    let res: Response;
    try {
      res = await this.fetch(`${trimSlash(gpu.baseUrl)}${path}`, {
        method: 'POST',
        headers: { ...keyHeader(gpu.apiKey), 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(gpu.timeoutMs),
      });
    } catch (err) {
      throw new GpuDown(`GPU face swap unreachable: ${(err as Error).message}`);
    }
    if (!res.ok) {
      const detail = await errorDetail(res);
      this.o.log.warn('faceswap.failed', { backend: 'gpu', path, status: res.status, detail });
      const known = CODES[detail];
      if (known && INPUT_ERRORS.has(detail) && (res.status === 413 || res.status === 422)) throw new AppError(known.status, known.code, known.message);
      throw new GpuDown(`GPU face swap failed (${res.status} ${detail})`);
    }
    return (await res.json()) as T;
  }

  async crop(image: Buffer, o: { detThresh?: number; expand?: number; size?: number } = {}): Promise<CropResult> {
    const r = await this.call<{ crop: string; box: number[]; faces: number }>('/v1/face-crop', {
      image: b64(image),
      ...(o.detThresh !== undefined ? { det_thresh: o.detThresh } : {}),
      ...(o.expand !== undefined ? { expand: o.expand } : {}),
      ...(o.size !== undefined ? { size: o.size } : {}),
    });
    if (!Array.isArray(r.box) || r.box.length !== 4) throw new AppError(502, 'faceswap_failed', 'Face swap returned no crop box');
    return { crop: Buffer.from(r.crop, 'base64'), box: r.box.map(Number) as FaceBox, faces: r.faces };
  }

  /** Throws AppError code `patch_misaligned` (PATCH_MISALIGNED) when the patch's face does not line up with the base crop. */
  async paste(base: Buffer, patch: Buffer, box: FaceBox): Promise<PasteResult> {
    const r = await this.call<{ image: string; mime_type: string; width: number; height: number; alignment?: PasteAlignment }>('/v1/face-paste', {
      base: b64(base),
      patch: b64(patch),
      box,
    });
    return {
      bytes: Buffer.from(r.image, 'base64'),
      mimeType: r.mime_type,
      width: r.width,
      height: r.height,
      ...(r.alignment && typeof r.alignment === 'object' ? { alignment: r.alignment } : {}),
    };
  }

  /** `GET /health/ready`, cached for `readyCacheMs` (pass `fresh` to probe now). */
  async readiness(fresh = false): Promise<FaceSwapReadiness> {
    const ttl = this.o.readyCacheMs ?? 30_000;
    if (!fresh && this.readyCache && Date.now() - this.readyCache.at < ttl) return this.readyCache.value;
    let value: FaceSwapReadiness;
    try {
      const res = await this.fetch(`${this.base()}/health/ready`, { headers: this.headers(), signal: AbortSignal.timeout(5000) });
      const body = (await res.json().catch(() => ({}))) as { ready?: unknown; models?: Record<string, unknown>; version?: unknown };
      value = { ready: res.ok && body.ready !== false, ...(body.models ? { models: body.models } : {}), ...(typeof body.version === 'string' ? { version: body.version } : {}) };
    } catch {
      value = { ready: false };
    }
    this.readyCache = { at: Date.now(), value };
    return value;
  }

  async ready(fresh = false): Promise<boolean> {
    return (await this.readiness(fresh)).ready;
  }

  private async call<T>(path: string, payload: unknown): Promise<T> {
    if (this.active >= this.limit) await new Promise<void>((r) => this.waiting.push(r));
    else this.active++;
    try {
      return await this.request<T>(path, payload);
    } finally {
      // hand the slot straight to the next waiter (active stays the same), or free it
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    }
  }

  private async request<T>(path: string, payload: unknown): Promise<T> {
    let res: Response;
    try {
      res = await this.fetch(`${this.base()}${path}`, {
        method: 'POST',
        headers: { ...this.headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.o.timeoutMs ?? 120_000),
      });
    } catch (err) {
      this.readyCache = null;
      throw new AppError(503, 'faceswap_unavailable', `Face swap service unreachable: ${(err as Error).message}`);
    }
    if (!res.ok) {
      const detail = await errorDetail(res);
      this.o.log.warn('faceswap.failed', { path, status: res.status, detail });
      const known = CODES[detail];
      if (known) throw new AppError(known.status, known.code, known.message);
      if (res.status === 503) throw new AppError(503, 'faceswap_unavailable', `Face swap service is not ready (${detail})`);
      throw new AppError(502, 'faceswap_failed', `Face swap failed: ${detail}`);
    }
    return (await res.json()) as T;
  }

  private base() {
    return trimSlash(this.o.baseUrl);
  }

  private headers(): Record<string, string> {
    return keyHeader(this.o.apiKey);
  }
}

interface SwapResponse {
  image: string;
  mime_type: string;
  width: number;
  height: number;
  target_faces: number;
  source_faces: number;
  timings_ms?: Record<string, number>;
}

interface HeadCompositeResponse {
  image: string;
  mime_type: string;
  width: number;
  height: number;
  features?: Record<string, unknown>;
  timings_ms?: Record<string, number>;
}

function toSwap(r: SwapResponse, backend: SwapResult['backend']): SwapResult {
  return {
    bytes: Buffer.from(r.image, 'base64'),
    mimeType: r.mime_type,
    width: r.width,
    height: r.height,
    targetFaces: r.target_faces,
    sourceFaces: r.source_faces,
    backend,
    timingsMs: r.timings_ms ?? {},
  };
}

const errorDetail = (res: Response): Promise<string> =>
  res
    .json()
    .then((b: { detail?: unknown }) => (typeof b.detail === 'string' ? b.detail : JSON.stringify(b.detail)))
    .catch(() => res.statusText);

const trimSlash = (url: string) => url.replace(/\/$/, '');
const keyHeader = (key?: string): Record<string, string> => (key ? { 'X-API-Key': key } : {});
const b64 = (b: Buffer) => b.toString('base64');
