import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { DB } from '../db/client.js';
import { type ContentBlock, kv } from '../db/schema.js';
import { AppError, badRequest } from '../errors.js';
import type { Logger } from '../log.js';
import { GeminiClient, type GeminiImage } from '../providers/gemini.js';
import { SHRINKABLE_IMAGE_TYPES, shrinkImage } from './attachments.js';
import type { MediaStore } from './storage.js';

/**
 * Gemini (Google AI Studio) settings, the shared client and the provider order of the helper steps.
 *
 * Settings live in `kv` (`gemini.settings`) and apply without a restart. The key comes from there, else from
 * GEMINI_API_KEY. Per helper feature the admin picks where Gemini goes in the chain:
 *  - `first`: Gemini → Qoder → Folax
 *  - `fallback`: Qoder → Gemini → Folax
 *  - `off`: Qoder → Folax (as before)
 */

export const GEMINI_FEATURES = ['titler', 'enhancer', 'variations', 'vision'] as const;
export type GeminiFeature = (typeof GEMINI_FEATURES)[number];
export const GEMINI_MODES = ['first', 'fallback', 'off'] as const;
export type GeminiMode = (typeof GEMINI_MODES)[number];

export const GEMINI_DEFAULT_MODEL = 'gemini-3.5-flash-lite';
/** Helper models after the configured one: all fast and usable on the free tier (2026-11-29). */
export const GEMINI_HELPER_FALLBACKS = ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-flash-lite-latest'] as const;

/** Chat models offered as `gemini/<id>` (plus the admin-configured helper/vision models). */
export const GEMINI_CHAT_MODELS = [
  { id: 'gemini-3.5-flash', name: 'Gemini 3.5 Flash' },
  { id: 'gemini-3.5-flash-lite', name: 'Gemini 3.5 Flash-Lite' },
  { id: 'gemini-3.1-flash-lite', name: 'Gemini 3.1 Flash-Lite' },
  { id: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
] as const;
export const GEMINI_MODEL_PREFIX = 'gemini/';
/** True for any `gemini/…` id (valid or not), so such ids never silently fall back to a Qoder model. */
export const isGeminiModelId = (id: string | null | undefined) => (id ?? '').trim().toLowerCase().startsWith(GEMINI_MODEL_PREFIX);

/** Google model ids we accept from admins: `gemini-3.5-flash`, `gemma-4-31b-it`… */
export const GEMINI_MODEL_ID = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[a-z0-9][a-z0-9._-]*$/i, 'must be a Gemini model id like gemini-3.5-flash-lite');

/** Model ids of Google's list that are not text generators (image, speech, music, embeddings, live, agents…). */
const NON_TEXT_MODEL = /image|tts|embed|live|lyria|audio|robotics|computer-use|banana|imagen|veo|aqa|transcribe|deep-research|antigravity|genie|decision/i;

const KEY = 'gemini.settings';

interface Stored {
  api_key?: string;
  enabled?: boolean;
  model?: string;
  vision_model?: string;
  features?: Partial<Record<GeminiFeature, GeminiMode>>;
  chat_models?: boolean;
  updated_at?: string;
}

export interface GeminiSettingsView {
  configured: boolean;
  source: 'db' | 'env' | null;
  key_hint: string | null;
  enabled: boolean;
  model: string;
  vision_model: string;
  features: Record<GeminiFeature, GeminiMode>;
  chat_models: boolean;
  status: ReturnType<GeminiClient['status']>;
}

const modeSchema = z.enum(GEMINI_MODES);

export const geminiSettingsPatch = z
  .object({
    api_key: z.string().trim().min(10, 'api_key looks too short').max(500).optional(),
    enabled: z.boolean().optional(),
    model: GEMINI_MODEL_ID.optional(),
    vision_model: GEMINI_MODEL_ID.optional(),
    features: z
      .object({ titler: modeSchema.optional(), enhancer: modeSchema.optional(), variations: modeSchema.optional(), vision: modeSchema.optional() })
      .strict()
      .optional(),
    chat_models: z.boolean().optional(),
  })
  .strict();
export type GeminiSettingsPatch = z.infer<typeof geminiSettingsPatch>;

/** `AQ.Ab8…S5zg`: enough to recognise a key, never enough to use it. */
export const keyHint = (key: string) => (key.length <= 12 ? `…${key.slice(-2)}` : `${key.slice(0, 6)}…${key.slice(-4)}`);

export class GeminiService {
  readonly client: GeminiClient;
  private stored: Stored = {};

  constructor(
    private readonly d: { db: DB; log: Logger; envKey?: string | null; baseUrl: string; fetchImpl?: typeof fetch; concurrency?: number },
  ) {
    this.client = new GeminiClient({ apiKey: d.envKey ?? null, baseUrl: d.baseUrl, log: d.log, fetchImpl: d.fetchImpl, concurrency: d.concurrency });
  }

  async load(): Promise<void> {
    const [row] = await this.d.db.select().from(kv).where(eq(kv.key, KEY));
    this.stored = (row?.value as Stored | undefined) ?? {};
    this.client.setApiKey(this.apiKey());
  }

  private apiKey(): string | null {
    return this.stored.api_key || this.d.envKey || null;
  }

  get configured() {
    return !!this.apiKey();
  }

  /** Configured and switched on (the admin switch defaults to on once a key exists). */
  get enabled() {
    return this.configured && this.stored.enabled !== false;
  }

  get model() {
    return this.stored.model ?? GEMINI_DEFAULT_MODEL;
  }

  get visionModel() {
    return this.stored.vision_model ?? GEMINI_DEFAULT_MODEL;
  }

  /** `gemini/<model>` chat models are offered. */
  get chatModels() {
    return this.enabled && this.stored.chat_models !== false;
  }

  features(): Record<GeminiFeature, GeminiMode> {
    return Object.fromEntries(GEMINI_FEATURES.map((f) => [f, this.stored.features?.[f] ?? 'first'])) as Record<GeminiFeature, GeminiMode>;
  }

  /** Where Gemini goes for `feature` right now: `off` when not configured, switched off or the key is known bad. */
  modeFor(feature: GeminiFeature): GeminiMode {
    if (!this.enabled || this.client.knownDown()) return 'off';
    return this.features()[feature];
  }

  /** Helper model chain: the configured model (or vision model), then the fast free-tier ones. */
  helperModels(feature: GeminiFeature): string[] {
    return [...new Set([feature === 'vision' ? this.visionModel : this.model, ...GEMINI_HELPER_FALLBACKS])];
  }

  /** Chat model ids (without `gemini/`) users may pick. */
  chatModelIds(): string[] {
    return [...new Set([...GEMINI_CHAT_MODELS.map((m) => m.id), this.model, this.visionModel])];
  }

  /** Chat models with display names (`Gemini 3.5 Flash (via Google)`). */
  chatModelList(): { id: string; name: string }[] {
    return this.chatModelIds().map((id) => ({ id, name: `${GEMINI_CHAT_MODELS.find((m) => m.id === id)?.name ?? id} (via Google)` }));
  }

  /** `gemini/Gemini-3.5-Flash` → `gemini-3.5-flash`; 400 model_not_found for one we do not offer. */
  chatModelName(id: string): string {
    const name = id.trim().toLowerCase().slice(GEMINI_MODEL_PREFIX.length);
    if (!this.chatModelIds().includes(name))
      throw badRequest(`Unknown Gemini model '${id}'; use one of ${this.chatModelIds().map((m) => GEMINI_MODEL_PREFIX + m).join(', ')}`, 'model_not_found', { param: 'model' });
    return name;
  }

  view(): GeminiSettingsView {
    const key = this.apiKey();
    return {
      configured: !!key,
      source: this.stored.api_key ? 'db' : this.d.envKey ? 'env' : null,
      key_hint: key ? keyHint(key) : null,
      enabled: this.enabled,
      model: this.model,
      vision_model: this.visionModel,
      features: this.features(),
      chat_models: this.stored.chat_models !== false,
      status: this.client.status(),
    };
  }

  /** Saves a partial update; a new `api_key` is checked with Google first (400 `gemini_key_invalid` when rejected). */
  async update(patch: GeminiSettingsPatch): Promise<GeminiSettingsView> {
    if (patch.api_key) await this.checkKey(patch.api_key);
    const next: Stored = {
      ...this.stored,
      ...(patch.api_key ? { api_key: patch.api_key } : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.model ? { model: patch.model } : {}),
      ...(patch.vision_model ? { vision_model: patch.vision_model } : {}),
      ...(patch.features ? { features: { ...this.stored.features, ...Object.fromEntries(Object.entries(patch.features).filter(([, v]) => v)) } } : {}),
      ...(patch.chat_models !== undefined ? { chat_models: patch.chat_models } : {}),
      updated_at: new Date().toISOString(),
    };
    await this.save(next);
    const { api_key: _key, ...logged } = patch;
    this.d.log.info('gemini.settings_updated', { ...logged, api_key_changed: !!patch.api_key });
    return this.view();
  }

  /** Forgets the admin-set key (GEMINI_API_KEY applies again, if set). */
  async deleteKey(): Promise<GeminiSettingsView> {
    const { api_key: _gone, ...rest } = this.stored;
    await this.save({ ...rest, updated_at: new Date().toISOString() });
    this.d.log.info('gemini.key_removed', { env_fallback: !!this.d.envKey });
    return this.view();
  }

  /** Text models of Google's list (no image/speech/embedding/live…), with what we know about each. */
  async models(): Promise<{ id: string; label: string; usable: boolean | null }[]> {
    if (!this.configured) throw new AppError(400, 'gemini_not_configured', 'Gemini has no API key');
    const all = await this.client.listModels();
    return all
      .filter((m) => m.methods.includes('generateContent') && !NON_TEXT_MODEL.test(m.id))
      .map((m) => ({ id: m.id, label: m.label, usable: this.client.modelUsable(m.id) }));
  }

  /** Admin test call on one model (no fallback); never throws. */
  async test(o: { model?: string; prompt?: string }): Promise<{ ok: boolean; model: string; ms: number; reply?: string; error?: string }> {
    const model = o.model ?? this.model;
    const started = Date.now();
    if (!this.configured) return { ok: false, model, ms: 0, error: 'Gemini is not configured (no API key)' };
    try {
      const r = await this.client.generate({ model, prompt: o.prompt?.trim() || 'Reply with one short friendly sentence that confirms you work.', timeoutMs: 60_000 });
      return { ok: true, model: r.model, ms: r.ms, reply: r.text.slice(0, 4000) };
    } catch (err) {
      const e = err instanceof AppError ? err : new AppError(502, 'gemini_failed', (err as Error).message);
      return { ok: false, model, ms: Date.now() - started, error: `${e.code}: ${e.message}` };
    }
  }

  private async checkKey(key: string) {
    try {
      await this.client.listModels(key);
    } catch (err) {
      if (err instanceof AppError && (err.code === 'gemini_auth_invalid' || err.code === 'gemini_bad_request'))
        throw badRequest('Google rejected this API key', 'gemini_key_invalid', { param: 'api_key' });
      throw err;
    }
  }

  private async save(next: Stored) {
    await this.d.db
      .insert(kv)
      .values({ key: KEY, value: next })
      .onConflictDoUpdate({ target: kv.key, set: { value: next, updatedAt: new Date() } });
    this.stored = next;
    this.client.setApiKey(this.apiKey());
  }

  /**
   * One helper call (titles, enhancer, variations, image descriptions): `content` text and images in, the first reply
   * `parse` can use out, as `{model: 'gemini/<id>', value}`; null when Gemini failed or the reply was unusable. Images
   * need `store` + `userId`. The full prompt is sent (Gemini has no Folax word filter).
   */
  async ask<T>(o: {
    feature: GeminiFeature;
    log: Logger;
    /** Log key: `titler` → `titler.gemini`. */
    what: string;
    content: ContentBlock[];
    parse: (text: string) => T | null;
    store?: MediaStore;
    userId?: string;
    timeoutMs?: number;
    json?: boolean;
  }): Promise<{ model: string; value: T } | null> {
    if (!this.enabled || this.client.knownDown()) return null;
    const started = Date.now();
    try {
      const prompt = o.content
        .filter((b) => b.type === 'text')
        .map((b) => (b as { text: string }).text)
        .join('\n\n');
      const images = await this.images(o.content, o.store, o.userId);
      const r = await this.client.generate({ model: this.helperModels(o.feature), prompt, images, timeoutMs: o.timeoutMs ?? 45_000, json: o.json });
      const value = o.parse(r.text);
      o.log.info(`${o.what}.gemini`, { model: r.model, ok: value !== null, ms: Date.now() - started });
      if (value === null) o.log.warn(`${o.what}.gemini_unusable`, { model: r.model, text: r.text.slice(0, 200) });
      return value === null ? null : { model: GEMINI_MODEL_PREFIX + r.model, value };
    } catch (err) {
      o.log.warn(`${o.what}.gemini_failed`, { code: err instanceof AppError ? err.code : undefined, err: (err as Error).message, ms: Date.now() - started });
      return null;
    }
  }

  private async images(content: ContentBlock[], store?: MediaStore, userId?: string): Promise<GeminiImage[]> {
    const blocks = content.filter((b): b is Extract<ContentBlock, { type: 'image' }> => b.type === 'image');
    if (!blocks.length) return [];
    if (!store) throw new Error('images need a media store');
    return Promise.all(blocks.map((b) => geminiImage(store, b.fileId, userId ?? '', Math.floor(GEMINI_INLINE_MAX / blocks.length))));
  }
}

/** Google takes ~20 MB per request in total; keep a margin for text and base64 growth (×4/3). */
export const GEMINI_INLINE_MAX = 13 * 1024 * 1024;
export const GEMINI_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif'];

/** A stored image as inline data, shrunk below `maxBytes` when it is larger. */
export async function geminiImage(store: MediaStore, fileId: string, userId: string, maxBytes: number): Promise<GeminiImage> {
  const file = await store.get(fileId, userId);
  let bytes = await store.read(file);
  if (bytes.length > maxBytes && SHRINKABLE_IMAGE_TYPES.includes(file.mimeType)) bytes = await shrinkImage(bytes, file.mimeType, maxBytes);
  return { mimeType: file.mimeType, data: bytes.toString('base64') };
}

export type HelperStep<T> = () => Promise<T | null>;

/**
 * Runs the helper steps in the order `mode` gives (`first`: Gemini, Qoder, Folax; `fallback`: Qoder, Gemini, Folax;
 * `off`: Qoder, Folax) and returns the first non-null result with the provider that produced it. A step that throws
 * stops the chain (callers keep their own rules, e.g. a Qoder usage limit surfacing as a 4xx).
 */
export async function runHelperChain<T>(
  mode: GeminiMode,
  steps: { qoder: HelperStep<T>; gemini: HelperStep<T>; folax: HelperStep<T> },
): Promise<{ provider: 'qoder' | 'gemini' | 'folax'; value: T } | null> {
  const order: ('qoder' | 'gemini' | 'folax')[] = mode === 'first' ? ['gemini', 'qoder', 'folax'] : mode === 'fallback' ? ['qoder', 'gemini', 'folax'] : ['qoder', 'folax'];
  for (const provider of order) {
    const value = await steps[provider]();
    if (value !== null) return { provider, value };
  }
  return null;
}
