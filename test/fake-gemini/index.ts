import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export const FAKE_GEMINI_KEY = 'AQ.fake-gemini-test-key-1234';

export interface FakeGeminiCall {
  model: string;
  method: string;
  key: string | undefined;
  body: any;
}

/** A reply for one generate call: text (with an optional thought part first) or an error. */
export type FakeGeminiReply = { text: string; thought?: string } | { status: number; error: Record<string, unknown> };

/**
 * Fake Gemini API (`/v1beta`): `models/{m}:generateContent`, `models/{m}:streamGenerateContent?alt=sse` and `GET /models`.
 * Only `FAKE_GEMINI_KEY` (or `state.validKeys`) is accepted. `state.reply(call)` decides each generate reply.
 */
export async function startFakeGemini() {
  const calls: FakeGeminiCall[] = [];
  const state = {
    validKeys: new Set([FAKE_GEMINI_KEY]),
    reply: ((_c: FakeGeminiCall) => ({ text: 'ok from gemini' })) as (c: FakeGeminiCall) => FakeGeminiReply,
    models: [
      { name: 'models/gemini-3.5-flash', displayName: 'Gemini 3.5 Flash', supportedGenerationMethods: ['generateContent', 'countTokens'] },
      { name: 'models/gemini-3.5-flash-lite', displayName: 'Gemini 3.5 Flash-Lite', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.1-flash-image', displayName: 'Nano Banana 2', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.8-flash-tts', displayName: 'TTS', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-embedding-2', displayName: 'Embedding', supportedGenerationMethods: ['embedContent'] },
      { name: 'models/gemini-3.8-live', displayName: 'Live', supportedGenerationMethods: ['bidiGenerateContent'] },
    ],
  };
  const keyError = { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID' }] };

  const send = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const key = req.headers['x-goog-api-key'] as string | undefined;
    const url = new URL(req.url ?? '/', 'http://x');
    if (!key || !state.validKeys.has(key)) return send(res, 400, { error: keyError });
    if (req.method === 'GET' && url.pathname === '/v1beta/models') return send(res, 200, { models: state.models });
    const m = url.pathname.match(/^\/v1beta\/models\/([^:]+):(generateContent|streamGenerateContent)$/);
    if (!m || req.method !== 'POST') return send(res, 404, { error: { code: 404, message: 'not found', status: 'NOT_FOUND' } });
    const call: FakeGeminiCall = { model: decodeURIComponent(m[1]!), method: m[2]!, key, body: raw ? JSON.parse(raw) : null };
    calls.push(call);
    const r = state.reply(call);
    if ('status' in r) return send(res, r.status, { error: r.error });
    const parts = [...(r.thought ? [{ text: r.thought, thought: true }] : []), { text: r.text, thoughtSignature: 'sig' }];
    if (call.method === 'generateContent') return send(res, 200, { candidates: [{ content: { role: 'model', parts }, finishReason: 'STOP' }], modelVersion: call.model });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    // the answer in 3 pieces, thought first
    const pieces = [r.text.slice(0, Math.ceil(r.text.length / 3)), r.text.slice(Math.ceil(r.text.length / 3), Math.ceil((2 * r.text.length) / 3)), r.text.slice(Math.ceil((2 * r.text.length) / 3))];
    if (r.thought) res.write(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: r.thought, thought: true }] } }] })}\n\n`);
    pieces.forEach((p, i) => res.write(`data: ${JSON.stringify({ candidates: [{ content: { role: 'model', parts: [{ text: p }] }, ...(i === 2 ? { finishReason: 'STOP' } : {}) }] })}\n\n`));
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1beta`;
  return {
    url,
    key: FAKE_GEMINI_KEY,
    calls,
    state,
    reset() {
      calls.length = 0;
      state.reply = () => ({ text: 'ok from gemini' });
    },
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

export type FakeGemini = Awaited<ReturnType<typeof startFakeGemini>>;

/** Google's 429 for a model the free tier has no quota for. */
export const quotaZero = (model: string): FakeGeminiReply => ({
  status: 429,
  error: {
    code: 429,
    message: `You exceeded your current quota.\n* Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 0, model: ${model}\nPlease retry in 5h21.5s.`,
    status: 'RESOURCE_EXHAUSTED',
    details: [{ '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '19281s' }],
  },
});

export const overloaded: FakeGeminiReply = { status: 503, error: { code: 503, message: 'This model is currently experiencing high demand.', status: 'UNAVAILABLE' } };
