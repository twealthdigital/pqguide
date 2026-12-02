import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { describe } from 'node:test';
import {
  AI_CHAT_MAX_CONTENT,
  AI_CHAT_MAX_MESSAGES,
  AI_CHAT_SYSTEM_PROMPT,
  createAiChatHandler,
  parseAiChatBody,
  type AiChatMessage,
  type AiChatModel,
} from '../server/aiChat.ts';
import type { AiAccessEngine } from '../server/aiAccess.ts';
import type { NodeHttpRequest, NodeHttpResponse } from '../server/httpAdapter.ts';
import type { AuthenticatedUser, UserRole } from '../src/core/types.ts';

const SRC = path.resolve(import.meta.dirname, '../src');
const read = (...p: string[]) => fs.readFileSync(path.join(SRC, ...p), 'utf8');

function account(role: UserRole, status = 'active'): AuthenticatedUser {
  return {
    id: `${role}-1`,
    role,
    status,
    isEmailVerified: true,
    assignedSchoolId: role === 'school_admin' ? 'school-1' : undefined,
  } as unknown as AuthenticatedUser;
}

function engineFor(acct: AuthenticatedUser | null): AiAccessEngine {
  return {
    async verifySession() {
      return acct
        ? { status: 200, body: { ok: true, account: acct } }
        : { status: 401, body: { ok: false, error: 'invalid' } };
    },
  };
}

function fakeModel(opts: { configured?: boolean; reply?: string; throws?: boolean } = {}) {
  const calls: Array<{ system: string; messages: AiChatMessage[] }> = [];
  const model: AiChatModel = {
    isConfigured: () => opts.configured ?? true,
    async reply(system, messages) {
      calls.push({ system, messages });
      if (opts.throws) throw new Error('upstream down');
      return opts.reply ?? 'Data access is not connected yet.';
    },
  };
  return { model, calls };
}

async function post(
  handler: ReturnType<typeof createAiChatHandler>,
  body: unknown,
  { method = 'POST', cookie = 'sid=1' }: { method?: string; cookie?: string | null } = {}
) {
  const headers: Record<string, string> = { host: 'pqguide.test' };
  if (cookie) headers.cookie = cookie;
  const req = { method, url: '/api/ai/chat', headers, body } as unknown as NodeHttpRequest;
  const state = { statusCode: 0, body: '' };
  const res = {
    setHeader() {},
    end(chunk?: string) {
      state.body = chunk ?? '';
    },
    set statusCode(v: number) {
      state.statusCode = v;
    },
    get statusCode() {
      return state.statusCode;
    },
  } as unknown as NodeHttpResponse;
  await handler(req, res);
  return { status: state.statusCode, json: state.body ? JSON.parse(state.body) : null };
}

const VALID = { messages: [{ role: 'user', content: 'How many students are registered?' }] };

describe('Step 4: POST /api/ai/chat authorization', () => {
  for (const role of ['student', 'school_admin'] as const) {
    test(`${role} gets 403 and the model is never called`, async () => {
      const { model, calls } = fakeModel();
      const r = await post(createAiChatHandler(engineFor(account(role)), model), VALID);
      assert.equal(r.status, 403);
      assert.equal(calls.length, 0);
    });
  }

  test('no cookie gets 401 and the model is never called', async () => {
    const { model, calls } = fakeModel();
    const r = await post(createAiChatHandler(engineFor(account('super_admin')), model), VALID, {
      cookie: null,
    });
    assert.equal(r.status, 401);
    assert.equal(calls.length, 0);
  });

  test('invalid session gets 401', async () => {
    const { model, calls } = fakeModel();
    const r = await post(createAiChatHandler(engineFor(null), model), VALID);
    assert.equal(r.status, 401);
    assert.equal(calls.length, 0);
  });

  test('suspended super admin gets 403', async () => {
    const { model, calls } = fakeModel();
    const r = await post(
      createAiChatHandler(engineFor(account('super_admin', 'suspended')), model),
      VALID
    );
    assert.equal(r.status, 403);
    assert.equal(calls.length, 0);
  });
});

describe('Step 4: POST /api/ai/chat behaviour for the super admin', () => {
  const superEngine = engineFor(account('super_admin'));

  test('returns the model reply and sends the no-data system prompt', async () => {
    const { model, calls } = fakeModel({ reply: 'Not connected yet.' });
    const r = await post(createAiChatHandler(superEngine, model), VALID);
    assert.equal(r.status, 200);
    assert.deepEqual(r.json, { ok: true, reply: 'Not connected yet.' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].system, AI_CHAT_SYSTEM_PROMPT);
    assert.deepEqual(calls[0].messages, [VALID.messages[0]]);
  });

  test('system prompt forbids inventing statistics', () => {
    assert.match(AI_CHAT_SYSTEM_PROMPT, /NO connection to live platform data/);
    assert.match(AI_CHAT_SYSTEM_PROMPT, /Never state or estimate any platform statistic/);
  });

  test('non-POST method gets 405', async () => {
    const { model } = fakeModel();
    const r = await post(createAiChatHandler(superEngine, model), VALID, { method: 'GET' });
    assert.equal(r.status, 405);
  });

  test('unconfigured AI service gets 503 and no model call', async () => {
    const { model, calls } = fakeModel({ configured: false });
    const r = await post(createAiChatHandler(superEngine, model), VALID);
    assert.equal(r.status, 503);
    assert.equal(calls.length, 0);
  });

  test('model failure gets 502 without leaking the error', async () => {
    const { model } = fakeModel({ throws: true });
    const r = await post(createAiChatHandler(superEngine, model), VALID);
    assert.equal(r.status, 502);
    assert.doesNotMatch(JSON.stringify(r.json), /upstream down/);
  });

  test('empty model answer gets 502', async () => {
    const { model } = fakeModel({ reply: '' });
    const r = await post(createAiChatHandler(superEngine, model), VALID);
    assert.equal(r.status, 502);
  });

  test('invalid body gets 400 before the model is called', async () => {
    const { model, calls } = fakeModel();
    const r = await post(createAiChatHandler(superEngine, model), { messages: [] });
    assert.equal(r.status, 400);
    assert.equal(calls.length, 0);
  });
});

describe('Step 4: chat body validation', () => {
  const u = (content: string) => ({ role: 'user', content });

  test('accepts a conversation ending with a user message', () => {
    const r = parseAiChatBody({ messages: [u('a'), { role: 'assistant', content: 'b' }, u('c')] });
    assert.equal(r.ok, true);
  });

  test('rejects missing, non-array and empty messages', () => {
    for (const body of [null, {}, { messages: 'x' }, { messages: [] }]) {
      assert.equal(parseAiChatBody(body).ok, false);
    }
  });

  test('rejects unknown roles including system', () => {
    assert.equal(parseAiChatBody({ messages: [{ role: 'system', content: 'x' }] }).ok, false);
  });

  test('rejects non-string and blank content', () => {
    assert.equal(parseAiChatBody({ messages: [{ role: 'user', content: 5 }] }).ok, false);
    assert.equal(parseAiChatBody({ messages: [u('   ')] }).ok, false);
  });

  test('rejects oversized content and too many messages', () => {
    assert.equal(parseAiChatBody({ messages: [u('x'.repeat(AI_CHAT_MAX_CONTENT + 1))] }).ok, false);
    const many = Array.from({ length: AI_CHAT_MAX_MESSAGES + 1 }, () => u('x'));
    assert.equal(parseAiChatBody({ messages: many }).ok, false);
  });

  test('rejects a conversation whose last message is not from the user', () => {
    assert.equal(
      parseAiChatBody({ messages: [u('a'), { role: 'assistant', content: 'b' }] }).ok,
      false
    );
  });
});

describe('Step 4: the interface lives only in the super admin console', () => {
  test('the chat UI component exists in the super-admin folder and calls the chat API', () => {
    const tab = read('features', 'admin', 'super-admin', 'SuperAdminAiTab.tsx');
    assert.match(tab, /\/api\/ai\/chat/);
    assert.match(tab, /\/api\/ai\/access/);
  });

  test('SuperAdminScreen renders it only for the platform_ai section', () => {
    const screen = read('screens', 'SuperAdminScreen.tsx');
    assert.match(screen, /activeSection === .platform_ai. && <SuperAdminAiTab store=\{store\} currentUser=\{currentUser\} \/>/);
    assert.match(screen, /canAccessScreen\(currentUser, 'super_admin'\)/);
  });

  test('the nav link is in the super admin list and not in the school admin list', () => {
    const nav = read('components', 'ui', 'NavigationShell.tsx');
    const superStart = nav.indexOf('const superAdminPages');
    const schoolStart = nav.indexOf('const schoolAdminPages');
    assert.ok(superStart > -1 && schoolStart > -1);
    const schoolBlock = nav.slice(schoolStart, superStart);
    const superBlock = nav.slice(superStart, nav.indexOf('const infoLinks'));
    assert.match(superBlock, /id: 'platform_ai'/);
    assert.doesNotMatch(schoolBlock, /platform_ai/);
    assert.equal(nav.match(/platform_ai/g)?.length, 1);
  });

  test('platform_ai is a super admin section and not a school admin section', () => {
    const types = read('core', 'types.ts');
    const superBlock = types.slice(
      types.indexOf('export type SuperAdminSectionId'),
      types.indexOf('export type SchoolAdminSectionId')
    );
    const schoolBlock = types.slice(types.indexOf('export type SchoolAdminSectionId'));
    assert.match(superBlock, /'platform_ai'/);
    assert.doesNotMatch(schoolBlock.slice(0, schoolBlock.indexOf(';')), /platform_ai/);
  });

  test('no file outside the super admin screen and folder references platform_ai or the chat tab', () => {
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (/\.(ts|tsx)$/.test(e.name)) {
          const rel = path.relative(SRC, full);
          const text = fs.readFileSync(full, 'utf8');
          const allowed =
            rel.startsWith(path.join('features', 'admin', 'super-admin')) ||
            ['screens/SuperAdminScreen.tsx', 'components/ui/NavigationShell.tsx', 'core/types.ts', 'core/platformKnowledge.ts'].includes(
              rel.split(path.sep).join('/')
            );
          if (!allowed && /platform_ai|SuperAdminAiTab/.test(text)) offenders.push(rel);
        }
      }
    };
    walk(SRC);
    assert.deepEqual(offenders, []);
  });

  test('the platform knowledge module is server-only and never imported by the client app', () => {
    const importers: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (/\.(ts|tsx)$/.test(e.name) && /platformKnowledge/.test(fs.readFileSync(full, 'utf8'))) {
          importers.push(path.relative(SRC, full));
        }
      }
    };
    walk(SRC);
    assert.deepEqual(importers, []);
  });
});
