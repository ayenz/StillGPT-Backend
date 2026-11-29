import { describe, expect, it } from 'vitest';
import { runHelperChain } from '../../src/core/gemini.js';
import { AppError } from '../../src/errors.js';
import { silentLogger } from '../../src/log.js';
import { GeminiClient, geminiError, replyText } from '../../src/providers/gemini.js';

/** A fetch that answers each call with the next scripted reply and records what was asked. */
function mockFetch(replies: ((url: string, init: RequestInit) => Response)[]) {
  const calls: { url: string; body: any; key: string | null }[] = [];
  const fn = (async (input: string | URL | Request, init: RequestInit = {}) => {
    const url = String(input);
    calls.push({ url, body: init.body ? JSON.parse(String(init.body)) : null, key: new Headers(init.headers).get('x-goog-api-key') });
    const next = replies.shift();
    if (!next) throw new Error(`unexpected call ${url}`);
    return next(url, init);
  }) as typeof fetch;
  return { fn, calls };
}
const json = (status: number, body: unknown) => () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const answer = (text: string, thought?: string) =>
  json(200, { candidates: [{ content: { role: 'model', parts: [...(thought ? [{ text: thought, thought: true }] : []), { text, thoughtSignature: 'x' }] }, finishReason: 'STOP' }] });
const client = (f: typeof fetch, key: string | null = 'AQ.test-key-123456') => new GeminiClient({ apiKey: key, baseUrl: 'https://g.test/v1beta', log: silentLogger, fetchImpl: f });

const rateLimited = (opts: { zero?: boolean; delay?: string } = {}) =>
  json(429, {
    error: {
      code: 429,
      status: 'RESOURCE_EXHAUSTED',
      message: `You exceeded your current quota.\n* Quota exceeded for metric: x, limit: ${opts.zero ? 0 : 15}, model: m\nPlease retry in 5h6m3.5s.`,
      details: [{ '@type': 'type.googleapis.com/google.rpc.QuotaFailure' }, ...(opts.delay ? [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: opts.delay }] : [])],
    },
  });
const overloaded = json(503, { error: { code: 503, status: 'UNAVAILABLE', message: 'This model is currently experiencing high demand.' } });
const badKey = json(400, { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'API key not valid. Please pass a valid API key.', details: [{ reason: 'API_KEY_INVALID' }] } });

describe('replyText / geminiError', () => {
  it('skips thought parts', () => {
    expect(replyText({ candidates: [{ content: { parts: [{ text: 'thinking…', thought: true }, { text: 'Hello' }, { text: ' there' }] } }] })).toBe('Hello there');
  });

  it('reads the retry delay from RetryInfo, else from the message, and notices a zero quota', () => {
    const a = geminiError(429, { error: { message: 'x, limit: 0, model: m', details: [{ retryDelay: '18021s' }] } }, 'm');
    expect(a).toMatchObject({ status: 429, code: 'gemini_rate_limited' });
    expect(a.details).toMatchObject({ retry_ms: 18_021_000, quota_zero: true });
    const b = geminiError(429, { error: { message: 'Quota exceeded, limit: 15. Please retry in 5h6m3.5s.' } });
    expect(b.details).toMatchObject({ retry_ms: (5 * 3600 + 6 * 60 + 3.5) * 1000, quota_zero: false });
    expect(geminiError(429, { error: { message: 'Please retry in 38.2s.' } }).details?.retry_ms).toBe(38_200);
  });

  it('maps a rejected key (400 API_KEY_INVALID, 401, 403) to gemini_auth_invalid', () => {
    expect(geminiError(400, { error: { message: 'API key not valid.', details: [{ reason: 'API_KEY_INVALID' }] } }).code).toBe('gemini_auth_invalid');
    expect(geminiError(401, { error: { message: 'API key not valid.', status: 'UNAUTHENTICATED' } }).code).toBe('gemini_auth_invalid');
    expect(geminiError(403, { error: { message: 'Permission denied' } }).code).toBe('gemini_auth_invalid');
    expect(geminiError(400, { error: { message: 'Invalid JSON payload' } }).code).toBe('gemini_bad_request');
    expect(geminiError(503, null).code).toBe('gemini_unavailable');
    expect(geminiError(404, { error: { message: 'no longer available to new users' } }).code).toBe('gemini_model_not_found');
  });
});

describe('GeminiClient.generate', () => {
  it('sends prompt, images, system and JSON mode; returns the text without thoughts', async () => {
    const f = mockFetch([answer('{"a":1}', 'let me think')]);
    const r = await client(f.fn).generate({ model: 'gemini-3.5-flash-lite', prompt: 'describe', images: [{ mimeType: 'image/jpeg', data: 'AAAA' }], system: 'be brief', json: true });
    expect(r).toMatchObject({ text: '{"a":1}', model: 'gemini-3.5-flash-lite' });
    expect(f.calls[0]!.url).toBe('https://g.test/v1beta/models/gemini-3.5-flash-lite:generateContent');
    expect(f.calls[0]!.key).toBe('AQ.test-key-123456');
    expect(f.calls[0]!.body).toEqual({
      contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'image/jpeg', data: 'AAAA' } }, { text: 'describe' }] }],
      systemInstruction: { parts: [{ text: 'be brief' }] },
      generationConfig: { responseMimeType: 'application/json' },
    });
  });

  it('on 429 marks the model down until the retry delay and answers with the next model', async () => {
    const f = mockFetch([rateLimited({ delay: '30s' }), answer('hi'), answer('again')]);
    const c = client(f.fn);
    const r = await c.generate({ model: ['a', 'b'], prompt: 'x' });
    expect(r.model).toBe('b');
    expect(c.isModelDown('a')).toBe(true);
    const until = Date.parse(c.status().down_models.find((d) => d.model === 'a')!.until);
    expect(until - Date.now()).toBeGreaterThan(25_000);
    expect(until - Date.now()).toBeLessThan(31_000);
    // the next call skips `a` without asking Google
    expect((await c.generate({ model: ['a', 'b'], prompt: 'x' })).model).toBe('b');
    expect(f.calls.map((x) => x.url.split('/').pop())).toEqual(['a:generateContent', 'b:generateContent', 'b:generateContent']);
    expect(c.status()).toMatchObject({ ok: true });
    expect(c.modelUsable('a')).toBe(false);
    expect(c.modelUsable('b')).toBe(true);
    expect(c.modelUsable('zzz')).toBeNull();
  });

  it('keeps a model with no free-tier quota ("limit: 0") down for a day', async () => {
    const f = mockFetch([rateLimited({ zero: true }), answer('hi')]);
    const c = client(f.fn);
    await c.generate({ model: ['pro', 'lite'], prompt: 'x' });
    const until = Date.parse(c.status().down_models.find((d) => d.model === 'pro')!.until);
    expect(until - Date.now()).toBeGreaterThan(23 * 3600_000);
  });

  it('on 503 tries the next model without marking the first one down', async () => {
    const f = mockFetch([overloaded, overloaded, answer('third')]);
    const c = client(f.fn);
    const r = await c.generate({ model: ['a', 'b', 'c'], prompt: 'x' });
    expect(r).toMatchObject({ model: 'c', text: 'third' });
    expect(c.status().down_models).toEqual([]);
  });

  it('throws the last error when every model failed', async () => {
    const f = mockFetch([overloaded, overloaded]);
    const c = client(f.fn);
    await expect(c.generate({ model: ['a', 'b'], prompt: 'x' })).rejects.toMatchObject({ code: 'gemini_unavailable' });
    expect(c.status()).toMatchObject({ ok: false, last_error: expect.stringContaining('gemini_unavailable') });
  });

  it('a rejected key marks the whole client down (no more calls) until a new key is set', async () => {
    const f = mockFetch([badKey]);
    const c = client(f.fn);
    await expect(c.generate({ model: ['a', 'b'], prompt: 'x' })).rejects.toMatchObject({ code: 'gemini_auth_invalid' });
    expect(f.calls).toHaveLength(1); // the second model is not tried with a bad key
    expect(c.knownDown()).toBe(true);
    await expect(c.generate({ model: 'a', prompt: 'x' })).rejects.toMatchObject({ code: 'gemini_auth_invalid' });
    expect(f.calls).toHaveLength(1);
    c.setApiKey('AQ.another-key-98765');
    expect(c.knownDown()).toBe(false);
    expect(c.status()).toMatchObject({ ok: null, last_error: null });
  });

  it('without a key nothing is called', async () => {
    const f = mockFetch([]);
    const c = client(f.fn, null);
    expect(c.knownDown()).toBe(true);
    await expect(c.generate({ model: 'a', prompt: 'x' })).rejects.toMatchObject({ code: 'gemini_not_configured' });
  });

  it('an empty answer is an error and the next model is asked', async () => {
    const f = mockFetch([json(200, { candidates: [{ content: { parts: [{ text: 'only thoughts', thought: true }] }, finishReason: 'STOP' }] }), answer('real')]);
    expect((await client(f.fn).generate({ model: ['a', 'b'], prompt: 'x' })).text).toBe('real');
  });

  it('a blocked prompt is not retried on other models', async () => {
    const f = mockFetch([json(200, { promptFeedback: { blockReason: 'SAFETY' } })]);
    await expect(client(f.fn).generate({ model: ['a', 'b'], prompt: 'x' })).rejects.toMatchObject({ code: 'gemini_blocked' });
    expect(f.calls).toHaveLength(1);
  });
});

describe('GeminiClient.chat (stream)', () => {
  const sse = (chunks: unknown[]) => () =>
    new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  const piece = (text: string, thought = false, finish?: string) => ({ candidates: [{ content: { parts: [{ text, ...(thought ? { thought: true } : {}) }] }, ...(finish ? { finishReason: finish } : {}) }] });

  it('yields the answer pieces, skipping thoughts, with history and system instruction', async () => {
    const f = mockFetch([sse([piece('hmm', true), piece('Hal'), piece('lo!', false, 'STOP')])]);
    const messages = [
      { role: 'user' as const, parts: [{ text: 'hi' }] },
      { role: 'model' as const, parts: [{ text: 'hey' }] },
      { role: 'user' as const, parts: [{ text: 'again' }] },
    ];
    const out: string[] = [];
    for await (const p of await client(f.fn).chat({ model: 'gemini-3.5-flash', messages, system: 'sys' })) out.push(p);
    expect(out).toEqual(['Hal', 'lo!']);
    expect(f.calls[0]!.url).toBe('https://g.test/v1beta/models/gemini-3.5-flash:streamGenerateContent?alt=sse');
    expect(f.calls[0]!.body).toEqual({ contents: messages, systemInstruction: { parts: [{ text: 'sys' }] } });
  });

  it('fails before any text on 429, with the retry delay', async () => {
    const f = mockFetch([rateLimited({ delay: '12s' })]);
    const err = await client(f.fn)
      .chat({ model: 'gemini-3.8-flash', prompt: 'x' })
      .catch((e: AppError) => e);
    expect(err).toBeInstanceOf(AppError);
    expect(err).toMatchObject({ status: 429, code: 'gemini_rate_limited' });
  });
});

describe('runHelperChain', () => {
  const steps = (results: Record<string, string | null>, seen: string[]) => ({
    qoder: async () => (seen.push('qoder'), results.qoder ?? null),
    gemini: async () => (seen.push('gemini'), results.gemini ?? null),
    folax: async () => (seen.push('folax'), results.folax ?? null),
  });

  it('first: Gemini, then Qoder, then Folax', async () => {
    const seen: string[] = [];
    expect(await runHelperChain('first', steps({ gemini: 'g', qoder: 'q' }, seen))).toEqual({ provider: 'gemini', value: 'g' });
    expect(seen).toEqual(['gemini']);
    seen.length = 0;
    expect(await runHelperChain('first', steps({ qoder: 'q' }, seen))).toEqual({ provider: 'qoder', value: 'q' });
    expect(seen).toEqual(['gemini', 'qoder']);
  });

  it('fallback: Qoder, then Gemini, then Folax', async () => {
    const seen: string[] = [];
    expect(await runHelperChain('fallback', steps({ gemini: 'g', qoder: 'q' }, seen))).toEqual({ provider: 'qoder', value: 'q' });
    seen.length = 0;
    expect(await runHelperChain('fallback', steps({ gemini: 'g', folax: 'f' }, seen))).toEqual({ provider: 'gemini', value: 'g' });
    expect(seen).toEqual(['qoder', 'gemini']);
    seen.length = 0;
    expect(await runHelperChain('fallback', steps({ folax: 'f' }, seen))).toEqual({ provider: 'folax', value: 'f' });
    expect(seen).toEqual(['qoder', 'gemini', 'folax']);
  });

  it('off: Gemini is never asked', async () => {
    const seen: string[] = [];
    expect(await runHelperChain('off', steps({ gemini: 'g' }, seen))).toBeNull();
    expect(seen).toEqual(['qoder', 'folax']);
  });
});
