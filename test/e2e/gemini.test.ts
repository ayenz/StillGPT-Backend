import OpenAI from 'openai';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { GeminiService } from '../../src/core/gemini.js';
import { silentLogger } from '../../src/log.js';
import { type FakeGemini, overloaded, quotaZero, startFakeGemini } from '../fake-gemini/index.js';
import { makePng } from '../mock-qoder/index.js';
import { type Harness, startHarness } from './harness.js';

/** Gemini (Google AI Studio): admin settings, helper provider order (titles, enhancer), `gemini/…` chat models. */

let gemini: FakeGemini;
let h: Harness;
let openai: OpenAI;
beforeAll(async () => {
  gemini = await startFakeGemini();
  h = await startHarness({ env: { GEMINI_BASE_URL: gemini.url } });
  openai = new OpenAI({ apiKey: h.apiKey, baseURL: `${h.url}/v1`, maxRetries: 0 });
});
afterEach(() => {
  gemini.reset();
  h.qoder.setReply(undefined);
});
afterAll(async () => {
  await h?.close();
  await gemini?.close();
});

const json = async (res: Response) => ({ status: res.status, body: (await res.json()) as any });
const admin = (path: string, init: { method?: string; json?: unknown } = {}) => h.api(`/api/v1/admin${path}`, { ...init, key: h.admin.apiKey });
const settings = async (patch: Record<string, unknown>) => {
  const r = await json(await admin('/gemini', { method: 'PUT', json: patch }));
  expect(r.status).toBe(200);
  return r.body;
};
const createConv = async (payload: Record<string, unknown>) => json(await h.api('/api/v1/conversations', { method: 'POST', json: payload }));
const send = async (convId: string, payload: Record<string, unknown>) => json(await h.api(`/api/v1/conversations/${convId}/messages`, { method: 'POST', json: payload }));
const isTitlePrompt = (t: string) => t.startsWith('Write a short title');
const textOf = (m: any) => m.content.filter((p: any) => p.type === 'text').map((p: any) => p.text).join('\n');
describe('admin API', () => {
  it('starts unconfigured; a key Google rejects is not saved; the key is never returned', async () => {
    const first = await json(await admin('/gemini'));
    expect(first.body).toMatchObject({ configured: false, source: null, key_hint: null, enabled: false, model: 'gemini-3.5-flash-lite', vision_model: 'gemini-3.5-flash-lite' });
    expect(first.body.features).toEqual({ titler: 'first', enhancer: 'first', variations: 'first', vision: 'first' });
    expect(first.body.status).toEqual({ ok: null, last_error: null, last_error_at: null, last_ok_at: null, down_models: [] });
    expect((await json(await h.api('/api/v1/gemini/status'))).body).toEqual({ configured: false, enabled: false, ok: false });

    const bad = await json(await admin('/gemini', { method: 'PUT', json: { api_key: 'AQ.wrong-key-000000' } }));
    expect(bad).toMatchObject({ status: 400, body: { error: { code: 'gemini_key_invalid' } } });
    expect((await json(await admin('/gemini'))).body.configured).toBe(false);

    const res = await admin('/gemini', { method: 'PUT', json: { api_key: gemini.key } });
    const raw = await res.text();
    expect(res.status).toBe(200);
    expect(raw).not.toContain(gemini.key);
    expect(JSON.parse(raw)).toMatchObject({ configured: true, source: 'db', key_hint: 'AQ.fak…1234', enabled: true });
    expect((await json(await h.api('/api/v1/gemini/status'))).body).toEqual({ configured: true, enabled: true, ok: null });
  });

  it('validates the settings and keeps unspecified fields', async () => {
    expect((await json(await admin('/gemini', { method: 'PUT', json: { features: { titler: 'sometimes' } } }))).status).toBe(400);
    expect((await json(await admin('/gemini', { method: 'PUT', json: { model: 'bad model!' } }))).status).toBe(400);
    expect((await json(await admin('/gemini', { method: 'PUT', json: { nope: 1 } }))).status).toBe(400);
    const v = await settings({ features: { vision: 'fallback' }, model: 'gemini-3.5-flash' });
    expect(v).toMatchObject({ model: 'gemini-3.5-flash', features: { titler: 'first', enhancer: 'first', variations: 'first', vision: 'fallback' } });
    const back = await settings({ model: 'gemini-3.5-flash-lite', features: { vision: 'first' } });
    expect(back.features.vision).toBe('first');
  });

  it('is admin only', async () => {
    expect((await h.api('/api/v1/admin/gemini')).status).toBe(403);
    expect((await h.api('/api/v1/admin/gemini', { method: 'PUT', json: { enabled: false } })).status).toBe(403);
    expect((await h.api('/api/v1/admin/gemini/key', { method: 'DELETE' })).status).toBe(403);
  });

  it('lists text models only, and runs a test call', async () => {
    const m = await json(await admin('/gemini/models'));
    expect(m.body.models.map((x: any) => x.id)).toEqual(['gemini-3.5-flash', 'gemini-3.5-flash-lite']);
    expect(m.body.models[0]).toEqual({ id: 'gemini-3.5-flash', label: 'Gemini 3.5 Flash', usable: null });

    gemini.state.reply = () => ({ text: 'I work!', thought: 'hmm' });
    const t = await json(await admin('/gemini/test', { method: 'POST', json: { model: 'gemini-3.5-flash', prompt: 'hi' } }));
    expect(t.body).toMatchObject({ ok: true, model: 'gemini-3.5-flash', reply: 'I work!' });
    expect(typeof t.body.ms).toBe('number');
    expect((await json(await admin('/gemini/models'))).body.models[0].usable).toBe(true);

    gemini.state.reply = (c) => quotaZero(c.model);
    const f = await json(await admin('/gemini/test', { method: 'POST', json: {} }));
    expect(f.body).toMatchObject({ ok: false, model: 'gemini-3.5-flash-lite', error: expect.stringContaining('gemini_rate_limited') });
    const v = (await json(await admin('/gemini'))).body;
    expect(v.status.ok).toBe(false);
    expect(v.status.down_models.map((d: any) => d.model)).toEqual(['gemini-3.5-flash-lite']);
    expect((await json(await admin('/gemini/models'))).body.models[1].usable).toBe(false);
    // a new key forgets what the old one learned
    gemini.state.validKeys.add('AQ.second-key-5678');
    expect((await settings({ api_key: 'AQ.second-key-5678' })).status.down_models).toEqual([]);
    expect((await settings({ api_key: gemini.key })).key_hint).toBe('AQ.fak…1234');
  });
});

describe('helper provider order', () => {
  it('titler: first → Gemini names the chat; fallback → Qoder does; off → Gemini is never asked', async () => {
    h.qoder.setReply((t) => (isTitlePrompt(t) ? 'Judul Dari Qoder' : undefined));
    gemini.state.reply = (c) => (JSON.stringify(c.body).includes('Write a short title') ? { text: '"Resep Nasi Goreng".', thought: 'think' } : { text: 'x' });

    const a = await createConv({ profile: 'chat' });
    const r = await send(a.body.id, { text: 'gimana cara bikin nasi goreng?' });
    expect(r.body.conversation.title).toBe('Resep Nasi Goreng'); // cleanTitle applied to Gemini's reply
    const titleCall = gemini.calls.find((c) => JSON.stringify(c.body).includes('Write a short title'))!;
    expect(titleCall.model).toBe('gemini-3.5-flash-lite');
    expect(JSON.stringify(titleCall.body)).toContain('gimana cara bikin nasi goreng?');

    await settings({ features: { titler: 'fallback' } });
    gemini.calls.length = 0;
    const b = await createConv({ profile: 'chat' });
    expect((await send(b.body.id, { text: 'resep rendang' })).body.conversation.title).toBe('Judul Dari Qoder');
    expect(gemini.calls).toHaveLength(0);

    // Qoder unusable → Gemini next
    h.qoder.setReply((t) => (isTitlePrompt(t) ? '   ' : undefined));
    const c = await createConv({ profile: 'chat' });
    expect((await send(c.body.id, { text: 'resep soto' })).body.conversation.title).toBe('Resep Nasi Goreng');

    await settings({ features: { titler: 'off' } });
    gemini.calls.length = 0;
    h.qoder.setReply((t) => (isTitlePrompt(t) ? 'Judul Qoder Lagi' : undefined));
    const d = await createConv({ profile: 'chat' });
    expect((await send(d.body.id, { text: 'resep gado-gado' })).body.conversation.title).toBe('Judul Qoder Lagi');
    expect(gemini.calls).toHaveLength(0);
    await settings({ features: { titler: 'first' } });
  });

  it('enhancer: Gemini writes it first (full prompt, JSON mode); an unusable reply falls back to Qoder; disabled = off', async () => {
    const GOOD = '{"prompt":"A ginger cat asleep on a silver laptop, soft window light","aspect_ratio":"9:16"}';
    gemini.state.reply = () => ({ text: GOOD });
    const r = await json(await h.api('/api/v1/prompts/enhance', { method: 'POST', json: { prompt: 'kucing oren tidur di laptop' } }));
    expect(r.body).toMatchObject({ enhanced: true, model: 'gemini/gemini-3.5-flash-lite', credits: 0, aspect_ratio: '9:16' });
    const call = gemini.calls.at(-1)!;
    expect(call.body.generationConfig).toEqual({ responseMimeType: 'application/json' });
    // not the Folax-safe prompt: our safety rules stay in
    expect(JSON.stringify(call.body)).toMatch(/minors/);

    // 503 on the first model → next helper model
    gemini.state.reply = (c) => (c.model === 'gemini-3.5-flash-lite' ? overloaded : { text: GOOD });
    const r2 = await json(await h.api('/api/v1/prompts/enhance', { method: 'POST', json: { prompt: 'kucing' } }));
    expect(r2.body.model).toBe('gemini/gemini-3.1-flash-lite');

    gemini.state.reply = () => ({ text: 'sorry, no JSON here' });
    const q = await json(await h.api('/api/v1/prompts/enhance', { method: 'POST', json: { prompt: 'kucing oren' } }));
    expect(q.body.model).not.toMatch(/^gemini\//);

    await settings({ enabled: false });
    gemini.calls.length = 0;
    await h.api('/api/v1/prompts/enhance', { method: 'POST', json: { prompt: 'kucing' } });
    expect(gemini.calls).toHaveLength(0);
    expect((await json(await h.api('/api/v1/gemini/status'))).body).toEqual({ configured: true, enabled: false, ok: false });
    await settings({ enabled: true });
  });
  it('vision: Gemini reads attached images (inline data) for the enhancer', async () => {
    const png = makePng();
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(png)], { type: 'image/png' }), 'ref.png');
    const img = (await (await h.api('/api/v1/files', { method: 'POST', body: form })).json()) as { id: string };
    gemini.state.reply = (c) =>
      JSON.stringify(c.body).includes('describe-reference')
        ? { text: '{"subject":"a red square","palette":"red"}' }
        : { text: '{"prompt":"The same red square, now on a beach","aspect_ratio":"1:1"}' };
    const r = await json(await h.api('/api/v1/prompts/enhance', { method: 'POST', json: { prompt: 'taruh di pantai', input_file_ids: [img.id] } }));
    expect(r.body).toMatchObject({ enhanced: true, model: 'gemini/gemini-3.5-flash-lite' });
    expect(r.body.references[0]).toMatchObject({ file_id: img.id, traits: { subject: 'a red square', palette: 'red' } });
    const describe = gemini.calls.find((c) => JSON.stringify(c.body).includes('describe-reference'))!;
    expect(describe.body.contents[0].parts[0]).toEqual({ inlineData: { mimeType: 'image/png', data: png.toString('base64') } });
  });
});

describe('gemini/… chat models', () => {
  it('are listed while chat_models is on', async () => {
    const ids = (await json(await h.api('/api/v1/models'))).body.data.map((m: any) => m.id);
    expect(ids).toEqual(expect.arrayContaining(['gemini/gemini-3.5-flash', 'gemini/gemini-3.5-flash-lite', 'gemini/gemini-3.1-flash-lite', 'gemini/gemini-3.8-flash']));
    const list = await openai.models.list();
    expect(list.data.find((m) => m.id === 'gemini/gemini-3.5-flash')).toMatchObject({ owned_by: 'gemini' });

    await settings({ chat_models: false });
    expect((await json(await h.api('/api/v1/models'))).body.data.some((m: any) => m.id.startsWith('gemini/'))).toBe(false);
    expect((await createConv({ model: 'gemini/gemini-3.5-flash' })).body.error.code).toBe('provider_unavailable');
    await settings({ chat_models: true });
    expect((await createConv({ model: 'gemini/gemini-9-ultra' })).body.error.code).toBe('model_not_found');
  });

  it('stream the answer with history (user/model roles), system instruction and images', async () => {
    const conv = await createConv({ model: 'gemini/gemini-3.5-flash', system_prompt: 'Jawab singkat.' });
    expect(conv.status).toBe(201);
    gemini.state.reply = () => ({ text: 'Mercusuar adalah menara suar.', thought: 'let me think' });
    const first = await send(conv.body.id, { text: 'Apa itu mercusuar?' });
    expect(first.body.message).toMatchObject({ role: 'assistant', model: 'gemini/gemini-3.5-flash', stop_reason: 'end_turn' });
    expect(textOf(first.body.message)).toBe('Mercusuar adalah menara suar.');
    const c1 = gemini.calls.find((c) => c.method === 'streamGenerateContent')!;
    expect(c1.model).toBe('gemini-3.5-flash');
    expect(c1.body.systemInstruction.parts[0].text).toContain('Jawab singkat.');
    expect(c1.body.contents).toEqual([{ role: 'user', parts: [{ text: 'Apa itu mercusuar?' }] }]);

    const png = makePng();
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(png)], { type: 'image/png' }), 'foto.png');
    const img = (await (await h.api('/api/v1/files', { method: 'POST', body: form })).json()) as { id: string };
    gemini.state.reply = () => ({ text: 'Gambar kotak.' });
    await send(conv.body.id, { content: [{ type: 'text', text: 'Ini apa?' }, { type: 'image', file_id: img.id }] });
    const c2 = gemini.calls.filter((c) => c.method === 'streamGenerateContent').at(-1)!;
    expect(c2.body.contents).toEqual([
      { role: 'user', parts: [{ text: 'Apa itu mercusuar?' }] },
      { role: 'model', parts: [{ text: 'Mercusuar adalah menara suar.' }] },
      { role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: png.toString('base64') } }, { text: 'Ini apa?' }] },
    ]);
  });

  it('surface errors without falling back, and reject documents', async () => {
    const conv = await createConv({ model: 'gemini/gemini-3.8-flash' });
    gemini.state.reply = (c) => quotaZero(c.model);
    const r = await send(conv.body.id, { text: 'halo' });
    expect(r.body.message).toMatchObject({ stop_reason: 'error', error: { code: 'gemini_rate_limited' } });
    expect(gemini.calls.filter((c) => c.method === 'streamGenerateContent').map((c) => c.model)).toEqual(['gemini-3.8-flash']);

    const form = new FormData();
    form.append('file', new Blob([Buffer.from('halo')], { type: 'text/plain' }), 'catatan.txt');
    const doc = (await (await h.api('/api/v1/files', { method: 'POST', body: form })).json()) as { id: string };
    expect((await send(conv.body.id, { text: 'baca', attachments: [doc.id] })).body.error.code).toBe('unsupported_attachment');
  });

  it('work through the OpenAI-compatible API; errors keep their HTTP status', async () => {
    gemini.state.reply = () => ({ text: 'Halo dari Gemini' });
    const r = await openai.chat.completions.create({ model: 'gemini/gemini-3.5-flash-lite', messages: [{ role: 'user', content: 'halo' }] });
    expect(r.model).toBe('gemini/gemini-3.5-flash-lite');
    expect(r.choices[0]!.message.content).toBe('Halo dari Gemini');

    const stream = await openai.chat.completions.create({ model: 'gemini/gemini-3.5-flash-lite', messages: [{ role: 'user', content: 'lagi' }], stream: true });
    let text = '';
    for await (const chunk of stream) text += chunk.choices[0]?.delta?.content ?? '';
    expect(text).toBe('Halo dari Gemini');

    gemini.state.reply = (c) => quotaZero(c.model);
    const err = await openai.chat.completions.create({ model: 'gemini/gemini-3.5-flash', messages: [{ role: 'user', content: 'x' }] }).catch((e) => e);
    expect(err.status).toBe(429);
  });
});

describe('removing the key', () => {
  it('DELETE /admin/gemini/key forgets the DB key', async () => {
    const r = await json(await admin('/gemini/key', { method: 'DELETE' }));
    expect(r.body).toMatchObject({ configured: false, source: null, key_hint: null, enabled: false });
    const ids = (await json(await h.api('/api/v1/models'))).body.data.map((m: any) => m.id);
    expect(ids.some((id: string) => id.startsWith('gemini/'))).toBe(false);
  });

  it('GEMINI_API_KEY applies when no key is saved', async () => {
    const g = new GeminiService({ db: h.ctx.database.db, log: silentLogger, envKey: gemini.key, baseUrl: gemini.url });
    await g.load();
    expect(g.view()).toMatchObject({ configured: true, source: 'env', key_hint: 'AQ.fak…1234', enabled: true });
    expect(g.modeFor('vision')).toBe('first');
  });
});
