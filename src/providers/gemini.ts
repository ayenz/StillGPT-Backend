import { AppError } from '../errors.js';
import type { Logger } from '../log.js';
import { parseSse } from '../qoder/sse.js';

/**
 * Google AI Studio (Gemini API, `generativelanguage.googleapis.com/v1beta`), text only: helper prompts (titles,
 * prompt enhancer, variations, image descriptions) and `gemini/<model>` chat models. Free tier on 2026-11-29:
 * flash / flash-lite models work, pro and image models answer 429 "limit: 0", 2.5 models 404 for new keys.
 */

export interface GeminiImage {
  mimeType: string;
  /** base64 */
  data: string;
}

export type GeminiPart = { text: string } | { inlineData: GeminiImage };
export interface GeminiContent {
  role: 'user' | 'model';
  parts: GeminiPart[];
}

export interface GeminiGenerate {
  /** One model, or several tried in order when one is rate limited, overloaded, unknown or too slow. */
  model: string | readonly string[];
  /** A single user turn (with `images`), or a whole conversation in `messages`. */
  prompt?: string;
  images?: GeminiImage[];
  messages?: GeminiContent[];
  system?: string;
  /** Total time for all attempts (default 60 s). */
  timeoutMs?: number;
  /** Ask for a JSON reply (`responseMimeType: application/json`). */
  json?: boolean;
  signal?: AbortSignal;
}

export interface GeminiReply {
  text: string;
  model: string;
  ms: number;
}

export interface GeminiModelInfo {
  id: string;
  label: string;
  methods: string[];
}

export interface GeminiStatus {
  /** null until the first call; false after a failed call or while the key is known bad. */
  ok: boolean | null;
  last_error: string | null;
  last_error_at: string | null;
  last_ok_at: string | null;
  down_models: { model: string; until: string }[];
}

export interface GeminiOptions {
  /** The key in use; null = not configured (every call fails with `gemini_not_configured`). */
  apiKey: string | null;
  baseUrl: string;
  log: Logger;
  fetchImpl?: typeof fetch;
  /** `generate` calls in flight at once (chat streams are not limited). Default 4. */
  concurrency?: number;
}

/** A model whose free-tier quota is 0 (or that Google no longer serves) stays skipped this long. */
const LONG_DOWN_MS = 24 * 3600_000;
/** A rejected key is not retried for this long (or until a new key is set). */
const AUTH_DOWN_MS = 10 * 60_000;
const DEFAULT_RETRY_MS = 60_000;

/** "18021s" / "1.5s" → ms. */
function parseDuration(s: unknown): number | null {
  if (typeof s !== 'string') return null;
  const m = s.match(/^(\d+(?:\.\d+)?)s$/);
  return m ? Math.ceil(Number(m[1]) * 1000) : null;
}

/** "Please retry in 5h21m3.5s" / "retry in 38.2s" → ms. */
function parseRetryText(msg: string): number | null {
  const m = msg.match(/retry in ((?:\d+h)?(?:\d+m(?!s))?(?:\d+(?:\.\d+)?s)?)/i);
  if (!m?.[1]) return null;
  const h = Number(m[1].match(/(\d+)h/)?.[1] ?? 0);
  const min = Number(m[1].match(/(\d+)m(?!s)/)?.[1] ?? 0);
  const sec = Number(m[1].match(/(\d+(?:\.\d+)?)s/)?.[1] ?? 0);
  const ms = Math.ceil(((h * 60 + min) * 60 + sec) * 1000);
  return ms > 0 ? ms : null;
}

interface GoogleError {
  error?: { code?: number; message?: string; status?: string; details?: { '@type'?: string; reason?: string; retryDelay?: string }[] };
}

/**
 * A Google error reply → AppError. `details.gemini_kind`: `auth` (key rejected), `rate_limit` (`retry_ms`,
 * `quota_zero` when the free tier has no quota at all), `unavailable` (overloaded / 5xx), `not_found`, `bad_request`.
 */
export function geminiError(status: number, body: unknown, model?: string): AppError {
  const e = (body as GoogleError | null)?.error;
  const message = (typeof e?.message === 'string' && e.message.trim()) || `HTTP ${status}`;
  const short = message.split('\n')[0]!.slice(0, 300);
  const details = e?.details ?? [];
  const base = { provider: 'gemini', ...(model ? { model } : {}), upstream_status: status };
  const keyRejected = details.some((d) => d.reason === 'API_KEY_INVALID' || d.reason === 'ACCESS_TOKEN_TYPE_UNSUPPORTED') || /api key/i.test(message);
  if (status === 401 || status === 403 || (status === 400 && keyRejected))
    return new AppError(503, 'gemini_auth_invalid', `Gemini rejected the API key: ${short}`, { ...base, gemini_kind: 'auth' });
  if (status === 429) {
    const retry = details.map((d) => parseDuration(d.retryDelay)).find((v) => v !== null) ?? parseRetryText(message);
    const quotaZero = /limit:\s*0\b/.test(message);
    return new AppError(429, 'gemini_rate_limited', `Gemini quota exceeded${model ? ` for ${model}` : ''}: ${short}`, {
      ...base,
      gemini_kind: 'rate_limit',
      retry_ms: retry ?? DEFAULT_RETRY_MS,
      quota_zero: quotaZero,
    });
  }
  if (status === 404) return new AppError(400, 'gemini_model_not_found', `Gemini: ${short}`, { ...base, gemini_kind: 'not_found' });
  if (status >= 500) return new AppError(503, 'gemini_unavailable', `Gemini is unavailable right now: ${short}`, { ...base, gemini_kind: 'unavailable' });
  return new AppError(400, 'gemini_bad_request', `Gemini: ${short}`, { ...base, gemini_kind: 'bad_request' });
}

interface Candidate {
  content?: { parts?: { text?: unknown; thought?: unknown }[] };
  finishReason?: string;
}
interface GenerateBody {
  candidates?: Candidate[];
  promptFeedback?: { blockReason?: string };
}

/** The answer text of a reply: text parts without the model's thoughts. */
export function replyText(body: GenerateBody): string {
  const parts = body.candidates?.[0]?.content?.parts ?? [];
  return parts
    .filter((p) => p.thought !== true && typeof p.text === 'string')
    .map((p) => p.text as string)
    .join('');
}

const blocked = (reason: string) => new AppError(422, 'gemini_blocked', `Gemini refused the request (${reason})`, { provider: 'gemini', gemini_kind: 'blocked' });

export class GeminiClient {
  private readonly fetch: typeof fetch;
  private apiKey: string | null;
  private readonly limit: number;
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  /** Skipped models: id → until (ms). */
  private readonly down = new Map<string, number>();
  private authDownUntil = 0;
  private lastOk: number | null = null;
  private lastError: { at: number; message: string } | null = null;
  /** Models that answered at least once with this key. */
  private readonly worked = new Set<string>();

  constructor(private readonly o: GeminiOptions) {
    this.fetch = o.fetchImpl ?? fetch;
    this.apiKey = o.apiKey;
    this.limit = Math.max(1, o.concurrency ?? 4);
  }

  get configured() {
    return !!this.apiKey;
  }

  /** A new key (or none): forgets what was learned with the old one. */
  setApiKey(key: string | null) {
    if (key === this.apiKey) return;
    this.apiKey = key;
    this.down.clear();
    this.worked.clear();
    this.authDownUntil = 0;
    this.lastOk = null;
    this.lastError = null;
  }

  /** True when no key is set or the key was just rejected (no call is made). */
  knownDown(): boolean {
    return !this.apiKey || Date.now() < this.authDownUntil;
  }

  /** True while `model` is skipped (rate limited, quota 0, not served). */
  isModelDown(model: string): boolean {
    const until = this.down.get(model);
    if (until === undefined) return false;
    if (Date.now() < until) return true;
    this.down.delete(model);
    return false;
  }

  /** true = answered before, false = skipped now, null = not tried with this key. */
  modelUsable(model: string): boolean | null {
    if (this.isModelDown(model)) return false;
    return this.worked.has(model) ? true : null;
  }

  status(): GeminiStatus {
    const now = Date.now();
    const down = [...this.down.entries()].filter(([, until]) => until > now).map(([model, until]) => ({ model, until: new Date(until).toISOString() }));
    const ok = now < this.authDownUntil ? false : this.lastOk === null && !this.lastError ? null : (this.lastOk ?? 0) >= (this.lastError?.at ?? 0);
    return {
      ok,
      last_error: this.lastError?.message ?? null,
      last_error_at: this.lastError ? new Date(this.lastError.at).toISOString() : null,
      last_ok_at: this.lastOk ? new Date(this.lastOk).toISOString() : null,
      down_models: down,
    };
  }

  /** One non-streaming answer; models are tried in order (skipping known-down ones) until one answers. */
  async generate(req: GeminiGenerate): Promise<GeminiReply> {
    if (this.active >= this.limit) await new Promise<void>((r) => this.waiting.push(r));
    else this.active++;
    try {
      return await this.generateNow(req);
    } finally {
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    }
  }

  private async generateNow(req: GeminiGenerate): Promise<GeminiReply> {
    this.assertUsable();
    const models = [...new Set(typeof req.model === 'string' ? [req.model] : req.model)];
    const deadline = Date.now() + (req.timeoutMs ?? 60_000);
    const body = this.requestBody(req);
    let lastErr: AppError | null = null;
    for (const model of models) {
      if (this.isModelDown(model) && models.length > 1) continue;
      const left = deadline - Date.now();
      if (left <= 0) break;
      const started = Date.now();
      try {
        const res = await this.post(model, 'generateContent', body, left, req.signal);
        const json = (await res.json()) as GenerateBody;
        const text = replyText(json);
        if (!text.trim()) {
          const reason = json.promptFeedback?.blockReason ?? json.candidates?.[0]?.finishReason;
          if (reason && reason !== 'STOP' && reason !== 'MAX_TOKENS') throw blocked(reason);
          throw new AppError(502, 'gemini_empty', 'Gemini returned an empty answer', { provider: 'gemini', model, gemini_kind: 'empty' });
        }
        this.noteOk(model);
        return { text, model, ms: Date.now() - started };
      } catch (err) {
        const e = this.noteError(err, model, req.signal);
        lastErr = e;
        const kind = e.details?.gemini_kind;
        // the request itself is the problem (bad key, refused content, our abort): another model will not help
        if (kind === 'auth' || kind === 'blocked' || kind === 'bad_request' || kind === 'aborted') throw e;
        this.o.log.warn('gemini.model_failed', { model, code: e.code, ms: Date.now() - started });
      }
    }
    throw lastErr ?? new AppError(503, 'gemini_unavailable', 'No Gemini model is available right now', { provider: 'gemini', gemini_kind: 'unavailable' });
  }

  /**
   * `streamGenerateContent` (SSE) on one model. Resolves once Google accepted the request (so 4xx/429/5xx throw before
   * any text), then yields text pieces (thoughts skipped). Aborting `signal` cancels the request.
   */
  async chat(req: Omit<GeminiGenerate, 'model'> & { model: string }): Promise<AsyncGenerator<string>> {
    this.assertUsable();
    const model = req.model;
    const timeoutMs = req.timeoutMs ?? 300_000;
    let res: Response;
    try {
      res = await this.post(model, 'streamGenerateContent', this.requestBody(req), timeoutMs, req.signal, true);
    } catch (err) {
      throw this.noteError(err, model, req.signal);
    }
    if (!res.body) throw this.noteError(new AppError(502, 'gemini_empty', 'Gemini returned an empty stream', { provider: 'gemini', gemini_kind: 'empty' }), model);
    const body = res.body;
    const self = this;
    return (async function* () {
      let any = false;
      let reason: string | undefined;
      try {
        for await (const msg of parseSse(body, req.signal)) {
          let chunk: GenerateBody & GoogleError;
          try {
            chunk = JSON.parse(msg.data);
          } catch {
            continue;
          }
          if (chunk.error) throw geminiError(chunk.error.code ?? 502, chunk, model);
          if (chunk.promptFeedback?.blockReason) throw blocked(chunk.promptFeedback.blockReason);
          reason = chunk.candidates?.[0]?.finishReason ?? reason;
          const text = replyText(chunk);
          if (text) {
            any = true;
            yield text;
          }
        }
      } catch (err) {
        if (req.signal?.aborted) throw err;
        throw self.noteError(err, model, req.signal);
      } finally {
        await body.cancel().catch(() => {});
      }
      if (!any && !req.signal?.aborted) {
        if (reason && reason !== 'STOP' && reason !== 'MAX_TOKENS') throw self.noteError(blocked(reason), model);
        throw self.noteError(new AppError(502, 'gemini_empty', 'Gemini returned an empty answer', { provider: 'gemini', gemini_kind: 'empty' }), model);
      }
      self.noteOk(model);
    })();
  }

  /** `GET /models` (every page) with the current key, or with `key` (checks a key before it is saved). */
  async listModels(key?: string): Promise<GeminiModelInfo[]> {
    const apiKey = key ?? this.apiKey;
    if (!apiKey) throw new AppError(400, 'gemini_not_configured', 'Gemini has no API key');
    const out: GeminiModelInfo[] = [];
    let token = '';
    for (let page = 0; page < 10; page++) {
      let res: Response;
      try {
        res = await this.fetch(`${this.base()}/models?pageSize=1000${token ? `&pageToken=${encodeURIComponent(token)}` : ''}`, {
          headers: { 'x-goog-api-key': apiKey },
          signal: AbortSignal.timeout(15_000),
        });
      } catch (err) {
        throw new AppError(503, 'gemini_unavailable', `Gemini unreachable: ${(err as Error).message}`, { provider: 'gemini', gemini_kind: 'unavailable' });
      }
      const body = (await res.json().catch(() => null)) as {
        models?: { name?: string; displayName?: string; supportedGenerationMethods?: string[] }[];
        nextPageToken?: string;
      } | null;
      if (!res.ok) {
        const err = geminiError(res.status, body);
        // only the key in use is marked bad; a candidate key just fails its check
        if (!key || key === this.apiKey) this.noteError(err);
        throw err;
      }
      for (const m of body?.models ?? []) {
        if (!m.name) continue;
        const id = m.name.replace(/^models\//, '');
        out.push({ id, label: m.displayName || id, methods: m.supportedGenerationMethods ?? [] });
      }
      token = body?.nextPageToken ?? '';
      if (!token) break;
    }
    return out;
  }

  private assertUsable() {
    if (!this.apiKey) throw new AppError(503, 'gemini_not_configured', 'Gemini is not configured', { provider: 'gemini', gemini_kind: 'auth' });
    if (Date.now() < this.authDownUntil)
      throw new AppError(503, 'gemini_auth_invalid', this.lastError?.message ?? 'Gemini rejected the API key', { provider: 'gemini', gemini_kind: 'auth' });
  }

  private requestBody(req: Omit<GeminiGenerate, 'model'>) {
    const contents: GeminiContent[] = req.messages?.length
      ? req.messages
      : [{ role: 'user', parts: [...(req.images ?? []).map((i) => ({ inlineData: { mimeType: i.mimeType, data: i.data } })), { text: req.prompt ?? '' }] }];
    return {
      contents,
      ...(req.system?.trim() ? { systemInstruction: { parts: [{ text: req.system }] } } : {}),
      ...(req.json ? { generationConfig: { responseMimeType: 'application/json' } } : {}),
    };
  }

  private async post(model: string, method: string, body: unknown, timeoutMs: number, signal?: AbortSignal, sse = false): Promise<Response> {
    const timeout = AbortSignal.timeout(timeoutMs);
    let res: Response;
    try {
      res = await this.fetch(`${this.base()}/models/${encodeURIComponent(model)}:${method}${sse ? '?alt=sse' : ''}`, {
        method: 'POST',
        headers: { 'x-goog-api-key': this.apiKey ?? '', 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      if (timeout.aborted) throw new AppError(504, 'gemini_timeout', `Gemini (${model}) did not answer within ${Math.round(timeoutMs / 1000)} s`, { provider: 'gemini', model, gemini_kind: 'timeout' });
      throw new AppError(503, 'gemini_unavailable', `Gemini unreachable: ${(err as Error).message}`, { provider: 'gemini', model, gemini_kind: 'unavailable' });
    }
    if (!res.ok) throw geminiError(res.status, await res.json().catch(() => null), model);
    return res;
  }

  private noteOk(model: string) {
    this.lastOk = Date.now();
    this.worked.add(model);
  }

  /** Records a failure (status, down models, bad key) and returns it as an AppError. */
  private noteError(err: unknown, model?: string, signal?: AbortSignal): AppError {
    if (signal?.aborted && !(err instanceof AppError)) return new AppError(499, 'aborted', 'Aborted', { provider: 'gemini', gemini_kind: 'aborted' });
    const e =
      err instanceof AppError
        ? err
        : err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError')
          ? new AppError(504, 'gemini_timeout', 'Gemini took too long to answer', { provider: 'gemini', model, gemini_kind: 'timeout' })
          : new AppError(502, 'gemini_failed', `Gemini stream broke: ${(err as Error)?.message ?? String(err)}`, { provider: 'gemini', model, gemini_kind: 'unavailable' });
    const kind = e.details?.gemini_kind;
    this.lastError = { at: Date.now(), message: `${e.code}: ${e.message}`.slice(0, 500) };
    if (kind === 'auth' && e.code === 'gemini_auth_invalid') {
      this.authDownUntil = Date.now() + AUTH_DOWN_MS;
      this.o.log.warn('gemini.auth_invalid', { message: e.message });
    } else if (model && kind === 'rate_limit') {
      const ms = e.details?.quota_zero ? Math.max(LONG_DOWN_MS, Number(e.details.retry_ms) || 0) : Math.max(5_000, Number(e.details?.retry_ms) || DEFAULT_RETRY_MS);
      this.down.set(model, Date.now() + ms);
      this.worked.delete(model);
      this.o.log.warn('gemini.rate_limited', { model, downForMs: ms, quotaZero: !!e.details?.quota_zero });
    } else if (model && kind === 'not_found') {
      this.down.set(model, Date.now() + LONG_DOWN_MS);
      this.worked.delete(model);
    }
    return e;
  }

  private base() {
    return this.o.baseUrl.replace(/\/$/, '');
  }
}
