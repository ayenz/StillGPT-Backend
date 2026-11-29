import type { ContentBlock } from '../db/schema.js';
import { badRequest } from '../errors.js';
import type { GeminiContent, GeminiPart } from '../providers/gemini.js';
import { GEMINI_IMAGE_TYPES, GEMINI_INLINE_MAX, geminiImage } from './gemini.js';
import type { MediaStore } from './storage.js';

/**
 * Gemini chat models (`gemini/<model>`, Google AI Studio): text and images in, text out, no tools, no documents.
 * Stateless, so every turn sends the history from our DB (user/model roles) and the system prompt as
 * `systemInstruction`. User turns never fall back to another provider: errors surface as errors.
 */
export const GEMINI_LIMITS = {
  /** Earlier messages sent (Gemini takes ~1M tokens; this keeps requests reasonable). */
  maxMessages: 200,
  /** Total characters of system + history + current message. */
  maxChars: 400_000,
  maxMessageChars: 100_000,
  maxHistoryMessageChars: 40_000,
  maxSystemChars: 40_000,
  maxImages: 10,
} as const;

/** Rejects (400, before the message is stored) what a Gemini chat model cannot take. */
export function assertGeminiContent(content: ContentBlock[]) {
  if (content.some((b) => b.type === 'document'))
    throw badRequest('Gemini models cannot read files here; attach images only, or pick a Qoder model', 'unsupported_attachment');
  const images = content.filter((b) => b.type === 'image');
  if (images.some((b) => !GEMINI_IMAGE_TYPES.includes(b.mimeType)))
    throw badRequest('Gemini models take JPEG, PNG, WebP or HEIC images only', 'unsupported_attachment');
  if (images.length > GEMINI_LIMITS.maxImages) throw badRequest(`Gemini models take at most ${GEMINI_LIMITS.maxImages} images per message`, 'too_many_images');
  const chars = content.reduce((n, b) => n + (b.type === 'text' ? b.text.length : 0), 0);
  if (chars > GEMINI_LIMITS.maxMessageChars)
    throw badRequest(`Gemini models take at most ${GEMINI_LIMITS.maxMessageChars} characters per message`, 'message_too_long');
}

const dropHalfPair = (s: string) => s.replace(/[\uD800-\uDBFF]$/, '').replace(/^[\uDC00-\uDFFF]/, '');
const cut = (s: string, max: number) => (s.length <= max ? s : `${dropHalfPair(s.slice(0, max - 1))}…`);

export interface GeminiHistoryMessage {
  role: 'user' | 'assistant';
  content: ContentBlock[];
  artifacts?: { name: string }[];
}

/** Earlier messages as text: attachments become markers (only the current message's images are sent). */
function historyText(m: GeminiHistoryMessage): string {
  return [
    ...m.content.map((b) => (b.type === 'text' ? b.text : b.type === 'image' ? '[image]' : `[file: ${b.filename}]`)),
    ...(m.artifacts ?? []).map((a) => `[generated file: ${a.name}]`),
  ]
    .join('\n')
    .trim();
}

/**
 * Gemini `contents` + `systemInstruction` for one chat turn: as much recent history as fits (newest kept first), roles
 * alternating user/model (Google wants that: neighbours with the same role are merged), then the current message with
 * its images inline. `preamble` (a transcript from a stateless client) goes in front of the current text.
 */
export async function buildGeminiContents(o: {
  system: string;
  history: GeminiHistoryMessage[];
  current: ContentBlock[];
  preamble?: string;
  store: MediaStore;
  userId: string;
}): Promise<{ system: string; contents: GeminiContent[] }> {
  const system = cut(o.system.trim(), GEMINI_LIMITS.maxSystemChars);
  const currentText = [o.preamble?.trim(), ...o.current.filter((b) => b.type === 'text').map((b) => b.text)].filter(Boolean).join('\n\n');
  const room = GEMINI_LIMITS.maxChars - system.length;
  const text = currentText.length > room ? `…${dropHalfPair(currentText.slice(currentText.length - room + 1))}` : currentText;
  const images = o.current.filter((b): b is Extract<ContentBlock, { type: 'image' }> => b.type === 'image').slice(0, GEMINI_LIMITS.maxImages);
  const parts: GeminiPart[] = [];
  for (const img of images) parts.push({ inlineData: await geminiImage(o.store, img.fileId, o.userId, Math.floor(GEMINI_INLINE_MAX / images.length)) });
  parts.push({ text: text || '…' });

  let budget = room - text.length;
  const earlier: GeminiContent[] = [];
  for (let i = o.history.length - 1; i >= 0 && earlier.length < GEMINI_LIMITS.maxMessages; i--) {
    const m = o.history[i]!;
    const t = cut(historyText(m), GEMINI_LIMITS.maxHistoryMessageChars);
    if (!t) continue;
    if (t.length > budget) break;
    budget -= t.length;
    earlier.unshift({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: t }] });
  }
  // the conversation must start with a user turn
  while (earlier[0]?.role === 'model') earlier.shift();
  const contents: GeminiContent[] = [];
  for (const c of [...earlier, { role: 'user' as const, parts }]) {
    const prev = contents.at(-1);
    if (prev && prev.role === c.role) prev.parts = [...prev.parts, ...c.parts];
    else contents.push({ role: c.role, parts: [...c.parts] });
  }
  return { system, contents };
}
