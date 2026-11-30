import { eq } from 'drizzle-orm';
import { z } from 'zod';
import type { DB } from '../db/client.js';
import { kv } from '../db/schema.js';
import { AppError, badRequest } from '../errors.js';
import { newId } from '../ids.js';
import type { Logger } from '../log.js';
import {
  BYTEPLUS_REGIONS,
  BytePlusClient,
  type BytePlusResolution,
  detectSeedreamFamily,
  SEEDREAM_FAMILIES,
  SEEDREAM_SPECS,
  type SeedreamFamily,
  type SeedreamSpec,
} from '../providers/byteplus.js';
import { keyHint } from './gemini.js';

/**
 * BytePlus ModelArk (Seedream) settings: API key, region, the image models users may pick, and the last fetched catalog.
 *
 * Stored in `kv` (`byteplus.settings`), applied without a restart. The key comes from there, else BYTEPLUS_API_KEY.
 * A model is either an official model id from the account's catalog (`source: catalog`) or a custom inference endpoint
 * (`ep-…`, `source: custom`). Either way the admin assigns a Seedream family, which decides resolutions, pixel sizes
 * and the reference limit (an `ep-…` id, or a Seedream version newer than this code, says nothing about that).
 */

const KEY = 'byteplus.settings';

export interface BytePlusModel {
  /** Our id: the official model id for catalog models, `bpm_…` for custom ones (the `ep-…` id is never shown to users). */
  id: string;
  /** Sent to BytePlus as `model`. */
  model: string;
  label: string;
  family: SeedreamFamily;
  source: 'catalog' | 'custom';
  enabled: boolean;
}

interface CatalogModel {
  id: string;
  name: string;
  version: string;
  status: string;
  family: SeedreamFamily | null;
}

interface Stored {
  api_key?: string;
  base_url?: string;
  enabled?: boolean;
  models?: BytePlusModel[];
  default_model?: string | null;
  catalog?: { fetched_at: string; models: CatalogModel[] };
  updated_at?: string;
}

interface Status {
  ok: boolean | null;
  checked_at: string | null;
  error: { code: string; message: string } | null;
}

const MODEL_ID = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .regex(/^[a-z0-9][a-z0-9._-]*$/i, 'must be a model or endpoint id like ep-20260903153211-abcde');

export const byteplusSettingsPatch = z
  .object({
    api_key: z.string().trim().min(10, 'api_key looks too short').max(500).optional(),
    base_url: z.url({ protocol: /^https?$/ }).optional(),
    enabled: z.boolean().optional(),
    models: z
      .array(
        z
          .object({
            id: z.string().trim().min(1).max(120).optional(),
            model: MODEL_ID,
            label: z.string().trim().min(1).max(80),
            family: z.enum(SEEDREAM_FAMILIES),
            source: z.enum(['catalog', 'custom']).default('custom'),
            enabled: z.boolean().default(true),
          })
          .strict(),
      )
      .max(50)
      .optional(),
    default_model: z.string().min(1).nullable().optional(),
  })
  .strict();
export type BytePlusSettingsPatch = z.infer<typeof byteplusSettingsPatch>;

export const familyView = (id: SeedreamFamily) => {
  const s = SEEDREAM_SPECS[id];
  return { id, label: s.label, resolutions: s.resolutions, default_resolution: s.defaultResolution, max_refs: s.maxRefs, price_per_image_usd: s.pricePerImage };
};

/** A model ready to run: the admin's entry plus its family spec. */
export interface ResolvedBytePlusModel extends BytePlusModel {
  spec: SeedreamSpec;
}

export class BytePlusService {
  readonly client: BytePlusClient;
  private stored: Stored = {};
  private lastStatus: Status = { ok: null, checked_at: null, error: null };

  constructor(
    private readonly d: {
      db: DB;
      log: Logger;
      envKey?: string | null;
      envBaseUrl: string;
      /** BYTEPLUS_IMAGE_MODEL + FAMILY: the first model until an admin saves a list. */
      envModel?: { model: string; family: SeedreamFamily } | null;
      fetchImpl?: typeof fetch;
    },
  ) {
    this.client = new BytePlusClient({ apiKey: d.envKey ?? null, baseUrl: d.envBaseUrl, log: d.log, fetchImpl: d.fetchImpl });
  }

  async load(): Promise<void> {
    const [row] = await this.d.db.select().from(kv).where(eq(kv.key, KEY));
    this.stored = (row?.value as Stored | undefined) ?? {};
    this.applyClient();
  }

  private applyClient() {
    this.client.configure({ apiKey: this.apiKey(), baseUrl: this.baseUrl });
  }

  private apiKey(): string | null {
    return this.stored.api_key || this.d.envKey || null;
  }

  get baseUrl(): string {
    return this.stored.base_url || this.d.envBaseUrl;
  }

  get configured() {
    return !!this.apiKey();
  }

  get enabled() {
    return this.configured && this.stored.enabled !== false;
  }

  /** All configured models (admin list, else the env model). */
  models(): BytePlusModel[] {
    if (this.stored.models) return this.stored.models;
    const env = this.d.envModel;
    return env ? [{ id: 'env', model: env.model, label: SEEDREAM_SPECS[env.family].label, family: env.family, source: 'custom', enabled: true }] : [];
  }

  /** Enabled models users may pick (empty when BytePlus is off or has no key). */
  usableModels(): ResolvedBytePlusModel[] {
    if (!this.enabled) return [];
    return this.models()
      .filter((m) => m.enabled)
      .map((m) => ({ ...m, spec: SEEDREAM_SPECS[m.family] }));
  }

  get available() {
    return this.usableModels().length > 0;
  }

  defaultModel(): ResolvedBytePlusModel | null {
    const usable = this.usableModels();
    return usable.find((m) => m.id === this.stored.default_model) ?? usable[0] ?? null;
  }

  /** The model a request asked for (or the default); 400 when it is not usable. */
  resolve(id?: string): ResolvedBytePlusModel {
    if (!this.available) throw badRequest('The byteplus image provider is not configured', 'provider_unavailable', { param: 'provider' });
    if (!id) return this.defaultModel()!;
    const m = this.usableModels().find((x) => x.id === id);
    if (!m)
      throw badRequest(`Unknown BytePlus model '${id}'; use one of ${this.usableModels().map((x) => x.id).join(', ')}`, 'model_not_found', { param: 'byteplus_model' });
    return m;
  }

  /** A model by our id even if it was disabled since (a job created before keeps running). */
  find(id: string): BytePlusModel | null {
    return this.models().find((m) => m.id === id) ?? null;
  }

  view() {
    const key = this.apiKey();
    return {
      configured: !!key,
      source: this.stored.api_key ? 'db' : this.d.envKey ? 'env' : null,
      key_hint: key ? keyHint(key) : null,
      enabled: this.enabled,
      base_url: this.baseUrl,
      regions: BYTEPLUS_REGIONS,
      families: SEEDREAM_FAMILIES.map(familyView),
      models: this.models(),
      default_model: this.defaultModel()?.id ?? this.stored.default_model ?? null,
      catalog: this.stored.catalog ?? { fetched_at: null, models: [] },
      status: this.lastStatus,
    };
  }

  /** Saves a partial update; a new key is checked first with the (free) model list (400 `byteplus_key_invalid` when rejected). */
  async update(patch: BytePlusSettingsPatch) {
    if (patch.api_key) {
      try {
        await this.client.listImageModels(patch.api_key);
      } catch (err) {
        const e = err instanceof AppError ? err : new AppError(502, 'byteplus_failed', String(err));
        if (e.status === 503 && /unreachable/i.test(e.message)) throw e;
        throw badRequest(`BytePlus rejected the API key: ${e.message}`, 'byteplus_key_invalid', { param: 'api_key' });
      }
    }
    let models = this.stored.models;
    if (patch.models) {
      const seen = new Set<string>();
      models = patch.models.map((m) => {
        const id = m.id?.trim() || (m.source === 'catalog' ? m.model : newId('bpm'));
        if (seen.has(id)) throw badRequest(`Duplicate model id '${id}'`, 'validation_error', { param: 'models' });
        seen.add(id);
        return { id, model: m.model, label: m.label, family: m.family, source: m.source, enabled: m.enabled };
      });
    }
    const defaultModel = patch.default_model !== undefined ? patch.default_model : this.stored.default_model;
    if (defaultModel && !(models ?? this.models()).some((m) => m.id === defaultModel))
      throw badRequest(`default_model '${defaultModel}' is not in the model list`, 'validation_error', { param: 'default_model' });
    const next: Stored = {
      ...this.stored,
      ...(patch.api_key ? { api_key: patch.api_key } : {}),
      ...(patch.base_url ? { base_url: patch.base_url } : {}),
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(models ? { models } : {}),
      default_model: defaultModel ?? null,
      updated_at: new Date().toISOString(),
    };
    await this.save(next);
    if (patch.api_key) this.lastStatus = { ok: true, checked_at: new Date().toISOString(), error: null };
    const { api_key: _key, ...logged } = patch;
    this.d.log.info('byteplus.settings_updated', { ...logged, api_key_changed: !!patch.api_key });
    return this.view();
  }

  async deleteKey() {
    const { api_key: _gone, ...rest } = this.stored;
    await this.save({ ...rest, updated_at: new Date().toISOString() });
    this.lastStatus = { ok: null, checked_at: null, error: null };
    this.d.log.info('byteplus.key_removed', { env_fallback: !!this.d.envKey });
    return this.view();
  }

  /** Fetches the account's image generation models (newest first) and remembers them; sets `status`. */
  async refreshCatalog() {
    if (!this.configured) throw new AppError(400, 'byteplus_not_configured', 'BytePlus has no API key');
    const checked_at = new Date().toISOString();
    try {
      const list = await this.client.listImageModels();
      const models = list.map((m) => ({ id: m.id, name: m.name, version: m.version, status: m.status, family: detectSeedreamFamily(m.id) }));
      this.lastStatus = { ok: true, checked_at, error: null };
      await this.save({ ...this.stored, catalog: { fetched_at: checked_at, models } });
      this.d.log.info('byteplus.catalog_refreshed', { models: models.length });
    } catch (err) {
      const e = err instanceof AppError ? err : new AppError(502, 'byteplus_failed', String(err));
      this.lastStatus = { ok: false, checked_at, error: { code: e.code, message: e.message } };
      throw e;
    }
    return this.view();
  }

  private async save(next: Stored) {
    await this.d.db
      .insert(kv)
      .values({ key: KEY, value: next })
      .onConflictDoUpdate({ target: kv.key, set: { value: next, updatedAt: new Date() } });
    this.stored = next;
    this.applyClient();
  }
}

export type { BytePlusResolution };
