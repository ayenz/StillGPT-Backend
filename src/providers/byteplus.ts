import { AppError } from '../errors.js';
import type { Logger } from '../log.js';

/**
 * BytePlus ModelArk image generation (Seedream) through a custom inference endpoint (`ep-…`).
 *
 * `POST {base}/images/generations` is synchronous: the response carries the finished images. Every successful call is
 * billed by BytePlus, so a call is never retried (an unreadable response cannot tell whether images were made).
 * The endpoint id says nothing about the model behind it, so the Seedream family is configured next to it
 * (BYTEPLUS_IMAGE_FAMILY) and decides resolutions, pixel sizes and the reference limit.
 */

export const BYTEPLUS_RESOLUTIONS = ['1K', '1.5K', '2K', '3K', '4K'] as const;
export type BytePlusResolution = (typeof BYTEPLUS_RESOLUTIONS)[number];

export const SEEDREAM_FAMILIES = ['seedream-5-5', 'seedream-5-0-pro', 'seedream-5-0-flash', 'seedream-5-0-lite', 'seedream-4-5', 'seedream-4-0'] as const;
export type SeedreamFamily = (typeof SEEDREAM_FAMILIES)[number];

type Ratio = '1:1' | '4:3' | '3:4' | '16:9' | '9:16' | '3:2' | '2:3' | '21:9';
type Table = Record<Ratio, [number, number]>;

// Pixel tables from the Seedream API guide: the exact width × height each family makes per resolution and ratio.
const T_1K: Table = { '1:1': [1024, 1024], '4:3': [1152, 864], '3:4': [864, 1152], '16:9': [1424, 800], '9:16': [800, 1424], '3:2': [1248, 832], '2:3': [832, 1248], '21:9': [1568, 672] };
const T_1K_40: Table = { ...T_1K, '16:9': [1280, 720], '9:16': [720, 1280], '21:9': [1512, 648] };
const T_15K: Table = { '1:1': [1536, 1536], '4:3': [1792, 1344], '3:4': [1344, 1792], '16:9': [2048, 1152], '9:16': [1152, 2048], '3:2': [1872, 1248], '2:3': [1248, 1872], '21:9': [2352, 1008] };
const T_2K_PRO: Table = { '1:1': [2048, 2048], '4:3': [2368, 1776], '3:4': [1776, 2368], '16:9': [2816, 1584], '9:16': [1584, 2816], '3:2': [2496, 1664], '2:3': [1664, 2496], '21:9': [3136, 1344] };
const T_2K: Table = { '1:1': [2048, 2048], '4:3': [2304, 1728], '3:4': [1728, 2304], '16:9': [2848, 1600], '9:16': [1600, 2848], '3:2': [2496, 1664], '2:3': [1664, 2496], '21:9': [3136, 1344] };
const T_3K: Table = { '1:1': [3072, 3072], '4:3': [3456, 2592], '3:4': [2592, 3456], '16:9': [4096, 2304], '9:16': [2304, 4096], '3:2': [3744, 2496], '2:3': [2496, 3744], '21:9': [4704, 2016] };
const T_4K: Table = { '1:1': [4096, 4096], '4:3': [4704, 3520], '3:4': [3520, 4704], '16:9': [5504, 3040], '9:16': [3040, 5504], '3:2': [4992, 3328], '2:3': [3328, 4992], '21:9': [6240, 2656] };

export interface SeedreamSpec {
  label: string;
  resolutions: BytePlusResolution[];
  defaultResolution: BytePlusResolution;
  tables: Partial<Record<BytePlusResolution, Table>>;
  /** Most reference/input images per request. */
  maxRefs: number;
  /** Indicative USD per image (BytePlus list price); missing = not published. */
  pricePerImage: Partial<Record<BytePlusResolution, number>>;
  /** Takes `output_format` (5.x; their default is PNG, ~5 MB at 2K). 4.x always answers JPEG. */
  outputFormat: boolean;
}

const PRO_TABLES = { '1K': T_1K, '1.5K': T_15K, '2K': T_2K_PRO };
const PRO_RES: BytePlusResolution[] = ['1K', '1.5K', '2K'];

export const SEEDREAM_SPECS: Record<SeedreamFamily, SeedreamSpec> = {
  'seedream-5-5': { label: 'Seedream 5.5', resolutions: PRO_RES, defaultResolution: '2K', tables: PRO_TABLES, maxRefs: 10, outputFormat: true, pricePerImage: {} },
  'seedream-5-0-pro': { label: 'Seedream 5.0 Pro', resolutions: PRO_RES, defaultResolution: '2K', tables: PRO_TABLES, maxRefs: 10, outputFormat: true, pricePerImage: { '1K': 0.02, '1.5K': 0.02, '2K': 0.04 } },
  'seedream-5-0-flash': { label: 'Seedream 5.0 Flash', resolutions: PRO_RES, defaultResolution: '2K', tables: PRO_TABLES, maxRefs: 10, outputFormat: true, pricePerImage: {} },
  'seedream-5-0-lite': {
    label: 'Seedream 5.0 Lite',
    resolutions: ['2K', '3K', '4K'],
    defaultResolution: '2K',
    tables: { '2K': T_2K, '3K': T_3K, '4K': T_4K },
    maxRefs: 14,
    outputFormat: true, pricePerImage: { '2K': 0.02, '3K': 0.03, '4K': 0.04 },
  },
  'seedream-4-5': { label: 'Seedream 4.5', resolutions: ['2K', '4K'], defaultResolution: '2K', tables: { '2K': T_2K, '4K': T_4K }, maxRefs: 14, outputFormat: false, pricePerImage: { '2K': 0.02, '4K': 0.04 } },
  'seedream-4-0': {
    label: 'Seedream 4.0',
    resolutions: ['1K', '2K', '4K'],
    defaultResolution: '2K',
    tables: { '1K': T_1K_40, '2K': T_2K, '4K': T_4K },
    maxRefs: 14,
    outputFormat: false, pricePerImage: { '1K': 0.01, '2K': 0.02, '4K': 0.04 },
  },
};

const RATIOS: [Ratio, number][] = [
  ['1:1', 1],
  ['4:3', 4 / 3],
  ['3:4', 3 / 4],
  ['16:9', 16 / 9],
  ['9:16', 9 / 16],
  ['3:2', 3 / 2],
  ['2:3', 2 / 3],
  ['21:9', 21 / 9],
];

/** The Seedream ratio closest (log distance) to one of our `WxH` sizes. */
export function seedreamRatio(size: string): Ratio {
  const [w, h] = size.split('x').map(Number) as [number, number];
  const target = w > 0 && h > 0 ? Math.log(w / h) : 0;
  let best: Ratio = '1:1';
  let diff = Infinity;
  for (const [r, v] of RATIOS) {
    const d = Math.abs(Math.log(v) - target);
    if (d < diff - 1e-9) {
      best = r;
      diff = d;
    }
  }
  return best;
}

/** Output pixel size (`WxH`) for one of our sizes at a resolution, or null when the family does not offer it. */
export function seedreamOutputSize(family: SeedreamFamily, resolution: BytePlusResolution, size: string): string | null {
  const table = SEEDREAM_SPECS[family].tables[resolution];
  if (!table) return null;
  const [w, h] = table[seedreamRatio(size)];
  return `${w}x${h}`;
}

export interface BytePlusImage {
  filename: string;
  mimeType: string;
  bytes: Buffer;
  size: string | null;
}

export interface BytePlusOptions {
  /** e.g. https://ark.ap-southeast.bytepluses.com/api/v3 */
  baseUrl: string;
  apiKey: string | null;
  log: Logger;
  fetchImpl?: typeof fetch;
  /** A 4K image can take minutes. Default 300 s. */
  timeoutMs?: number;
}

export const BYTEPLUS_REGIONS = [
  { id: 'ap-southeast', label: 'Asia Pacific (Johor)', base_url: 'https://ark.ap-southeast.bytepluses.com/api/v3' },
  { id: 'eu-west', label: 'Europe (Frankfurt)', base_url: 'https://ark.eu-west.bytepluses.com/api/v3' },
] as const;

/** Seedream family of an official model id (`dola-seedream-5-0-pro-260628` → `seedream-5-0-pro`); null for `ep-…` or unknown versions. */
export function detectSeedreamFamily(modelId: string): SeedreamFamily | null {
  const id = modelId.toLowerCase();
  if (!id.includes('seedream')) return null;
  if (/5[-.]5/.test(id)) return 'seedream-5-5';
  if (/5[-.]0[-.]pro/.test(id)) return 'seedream-5-0-pro';
  if (/5[-.]0[-.]flash/.test(id)) return 'seedream-5-0-flash';
  if (/5[-.]0/.test(id)) return 'seedream-5-0-lite';
  if (/4[-.]5/.test(id)) return 'seedream-4-5';
  if (/4[-.]0/.test(id)) return 'seedream-4-0';
  return null;
}

/** One entry of ModelArk `GET /models`. */
export interface ArkModel {
  id: string;
  name: string;
  version: string;
  status: string;
  domain: string;
}

interface ArkImagesResponse {
  data?: { b64_json?: string; url?: string; size?: string; error?: { code?: string; message?: string } }[];
  usage?: { generated_images?: number; output_tokens?: number; total_tokens?: number };
  error?: { code?: string; message?: string };
}

/** BytePlus error code → our AppError. Content filter codes start with `OutputImageSensitiveContentDetected` / `InputTextSensitiveContentDetected` etc. */
export function byteplusError(status: number, body: unknown): AppError {
  const e = (body as ArkImagesResponse | null)?.error;
  const code = typeof e?.code === 'string' ? e.code : `http_${status}`;
  const message = typeof e?.message === 'string' && e.message ? e.message : `HTTP ${status}`;
  const details = { provider: 'byteplus', byteplus_code: code };
  if (/Sensitive|Risk|Moderation/i.test(code)) return new AppError(422, 'content_rejected', `BytePlus refused the request: ${message}`, details);
  if (/InvalidImage|ImageSize|ImageFormat|image/i.test(code) && status === 400) return new AppError(400, 'invalid_image', message, details);
  if (status === 401 || status === 403 || /AuthenticationError|AccessDenied|ModelNotOpen|InvalidEndpoint|NotFound/i.test(code))
    return new AppError(503, 'provider_unavailable', `BytePlus is unavailable right now (${message})`, details);
  if (status === 429 || /RateLimit|QuotaExceeded|ServerOverloaded/i.test(code)) return new AppError(429, 'provider_busy', `BytePlus is busy; try again shortly (${message})`, details);
  if (status === 400) return new AppError(400, 'validation_error', `BytePlus: ${message}`, details);
  return new AppError(502, 'byteplus_failed', `BytePlus: ${message}`, details);
}

export class BytePlusClient {
  private readonly fetch: typeof fetch;
  private apiKey: string | null;
  private baseUrl: string;

  constructor(private readonly o: BytePlusOptions) {
    this.fetch = o.fetchImpl ?? fetch;
    this.apiKey = o.apiKey;
    this.baseUrl = o.baseUrl;
  }

  configure(c: { apiKey: string | null; baseUrl: string }) {
    this.apiKey = c.apiKey;
    this.baseUrl = c.baseUrl;
  }

  private async send(path: string, init: RequestInit & { timeoutMs: number }, key = this.apiKey): Promise<{ res: Response; json: unknown }> {
    if (!key) throw new AppError(503, 'provider_unavailable', 'BytePlus has no API key', { provider: 'byteplus' });
    let res: Response;
    try {
      res = await this.fetch(`${this.baseUrl.replace(/\/+$/, '')}${path}`, {
        ...init,
        headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(init.timeoutMs),
      });
    } catch (err) {
      const timeout = (err as Error).name === 'TimeoutError';
      throw timeout
        ? new AppError(504, 'byteplus_timeout', 'BytePlus timed out', { provider: 'byteplus' })
        : new AppError(503, 'provider_unavailable', `BytePlus unreachable: ${(err as Error).message}`, { provider: 'byteplus' });
    }
    const json = await res.json().catch(() => null);
    if (!res.ok) {
      const e = byteplusError(res.status, json);
      this.o.log.warn('byteplus.failed', { path, status: res.status, code: e.code, requestId: res.headers.get('x-request-id'), err: e.message });
      throw e;
    }
    return { res, json };
  }

  /** Image generation models visible to the account (ModelArk `GET /models`, `domain: ImageGeneration`). Free; also proves the key works. */
  async listImageModels(key?: string): Promise<ArkModel[]> {
    const { json } = await this.send('/models', { method: 'GET', timeoutMs: 30_000 }, key ?? this.apiKey);
    const data = ((json as { data?: Partial<ArkModel & { modalities?: { output_modalities?: string[] } }>[] } | null)?.data ?? []).filter(
      (m) => typeof m.id === 'string' && (m.domain === 'ImageGeneration' || (m.modalities?.output_modalities?.includes('image') && m.domain !== 'VideoGeneration')),
    );
    return data.map((m) => ({ id: m.id!, name: m.name ?? m.id!, version: m.version ?? '', status: m.status ?? '', domain: m.domain ?? '' }));
  }

  /**
   * One image from `model` (an `ep-…` endpoint or official model id). `images` are data URLs (edit / references).
   * Never retried: BytePlus bills every call it answers.
   */
  async generate(p: { model: string; prompt: string; size: string; images?: string[]; outputFormat?: 'jpeg' | 'png' }): Promise<BytePlusImage> {
    const body = {
      model: p.model,
      ...(p.outputFormat ? { output_format: p.outputFormat } : {}),
      prompt: p.prompt,
      response_format: 'b64_json',
      size: p.size,
      watermark: false,
      ...(p.images?.length ? { image: p.images.length === 1 ? p.images[0] : p.images } : {}),
    };
    const { json } = await this.send('/images/generations', { method: 'POST', body: JSON.stringify(body), timeoutMs: this.o.timeoutMs ?? 300_000 });
    const item = (json as ArkImagesResponse | null)?.data?.[0];
    if (item?.error) throw byteplusError(400, { error: item.error });
    if (!item?.b64_json) throw new AppError(502, 'byteplus_failed', 'BytePlus returned no image', { provider: 'byteplus' });
    const bytes = Buffer.from(item.b64_json, 'base64');
    const png = bytes[0] === 0x89 && bytes[1] === 0x50;
    return { filename: png ? 'seedream.png' : 'seedream.jpg', mimeType: png ? 'image/png' : 'image/jpeg', bytes, size: item.size ?? null };
  }
}
