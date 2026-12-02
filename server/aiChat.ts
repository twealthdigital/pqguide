import { GoogleGenAI } from '@google/genai';
import { requireSuperAdminForAi, type AiAccessEngine } from './aiAccess.ts';
import { defaultSuperAdminEngine } from './superAdminService.ts';
import { readJsonBody, sendJson } from './httpAdapter.ts';

/**
 * Super-admin conversational AI endpoint (POST /api/ai/chat).
 *
 * Step 4 delivers the interface and the guarded transport only. Platform data
 * tools (students, schools, exams, ...) arrive in Step 5, so for now the model
 * is told it has NO data access and must never state platform statistics.
 */

export const AI_CHAT_MAX_MESSAGES = 20;
export const AI_CHAT_MAX_CONTENT = 4000;
const MAX_BODY_BYTES = 96 * 1024;

export type AiChatRole = 'user' | 'assistant';
export interface AiChatMessage {
  role: AiChatRole;
  content: string;
}

export interface AiChatModel {
  isConfigured(): boolean;
  reply(system: string, messages: AiChatMessage[]): Promise<string>;
}

export const AI_CHAT_SYSTEM_PROMPT = [
  'You are the internal Pqguide platform assistant. You are speaking with the Super Administrator only.',
  'You currently have NO connection to live platform data (students, schools, courses, examinations, uploads, payments or logs).',
  'Never state or estimate any platform statistic, count, name or trend. If asked for platform information, say plainly that data access is not connected yet.',
  'You may explain what Pqguide is meant to do and help the Super Administrator think through questions to ask once data access is available.',
  'Do not claim to have performed any action on the platform. You cannot change platform data.',
  'Keep answers short, direct and in plain text.',
].join('\n');

export function parseAiChatBody(
  body: unknown
): { ok: true; messages: AiChatMessage[] } | { ok: false; error: string } {
  const raw = (body as { messages?: unknown } | null)?.messages;
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, error: 'A messages array is required.' };
  }
  if (raw.length > AI_CHAT_MAX_MESSAGES) {
    return { ok: false, error: `At most ${AI_CHAT_MAX_MESSAGES} messages are allowed.` };
  }
  const messages: AiChatMessage[] = [];
  for (const item of raw) {
    const role = (item as { role?: unknown })?.role;
    const content = (item as { content?: unknown })?.content;
    if ((role !== 'user' && role !== 'assistant') || typeof content !== 'string') {
      return { ok: false, error: 'Each message needs a valid role and text content.' };
    }
    const text = content.trim();
    if (!text) return { ok: false, error: 'Messages cannot be empty.' };
    if (text.length > AI_CHAT_MAX_CONTENT) {
      return { ok: false, error: `Messages are limited to ${AI_CHAT_MAX_CONTENT} characters.` };
    }
    messages.push({ role, content: text });
  }
  if (messages[messages.length - 1].role !== 'user') {
    return { ok: false, error: 'The last message must be from the user.' };
  }
  return { ok: true, messages };
}

export function createGeminiChatModel(env: NodeJS.ProcessEnv = process.env): AiChatModel {
  const apiKey = () => env.GEMINI_API_KEY?.trim() ?? '';
  const model = () => env.AI_CHAT_MODEL?.trim() || 'gemini-3.5-flash';
  return {
    isConfigured: () => Boolean(apiKey()),
    async reply(system, messages) {
      const client = new GoogleGenAI({ apiKey: apiKey() });
      const response = await client.models.generateContent({
        model: model(),
        contents: messages.map((m) => ({
          role: m.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: m.content }],
        })),
        config: { systemInstruction: system, temperature: 0.2, maxOutputTokens: 1024 },
      });
      return (response.text ?? '').trim();
    },
  };
}

export function createAiChatHandler(
  engine: AiAccessEngine = defaultSuperAdminEngine,
  chatModel: AiChatModel = createGeminiChatModel()
) {
  return requireSuperAdminForAi(async (req, res) => {
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'POST');
      sendJson(res, 405, { ok: false, error: 'Method not allowed.' });
      return;
    }

    let body: unknown;
    try {
      body = await readJsonBody(req, MAX_BODY_BYTES);
    } catch (e) {
      const tooLarge = e instanceof Error && e.message === 'BODY_TOO_LARGE';
      sendJson(res, tooLarge ? 413 : 400, {
        ok: false,
        error: tooLarge ? 'Request is too large.' : 'Invalid request.',
      });
      return;
    }

    const parsed = parseAiChatBody(body);
    if (!parsed.ok) {
      sendJson(res, 400, { ok: false, error: parsed.error });
      return;
    }

    if (!chatModel.isConfigured()) {
      sendJson(res, 503, { ok: false, error: 'The AI service is not configured.' });
      return;
    }

    try {
      const reply = await chatModel.reply(AI_CHAT_SYSTEM_PROMPT, parsed.messages);
      if (!reply) {
        sendJson(res, 502, { ok: false, error: 'The AI service returned no answer.' });
        return;
      }
      sendJson(res, 200, { ok: true, reply });
    } catch {
      sendJson(res, 502, { ok: false, error: 'The AI service is unavailable. Try again shortly.' });
    }
  }, engine);
}

export const defaultAiChatHandler = createAiChatHandler();
