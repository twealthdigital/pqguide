import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { describe } from 'node:test';
import { createAiAccessHandlers, type AiAccessEngine } from '../server/aiAccess.ts';
import type { NodeHttpRequest, NodeHttpResponse } from '../server/httpAdapter.ts';
import {
  ROLE_PERMISSIONS,
  canAccessScreen,
  hasPermission,
} from '../src/core/permissions.ts';
import type { AppScreen, AuthenticatedUser } from '../src/core/types.ts';

/**
 * Step 3: ordinary (school) administrators must have NO conversational AI,
 * in the UI, in the permission model, or on the backend.
 */

const ROOT = path.resolve(import.meta.dirname, '..');
const SRC = path.join(ROOT, 'src');
const SUPER_ADMIN_AI_DIR = path.join(SRC, 'features', 'admin', 'super-admin');

function schoolAdmin(status = 'active'): AuthenticatedUser {
  return {
    id: 'sa-1',
    role: 'school_admin',
    status,
    isEmailVerified: true,
    assignedSchoolId: 'school-1',
  } as unknown as AuthenticatedUser;
}

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

// Files a school administrator can actually reach (screens, shared admin
// panels, app shell and navigation) are scanned with a stricter pattern set
// than the student guard: any conversational-AI wording or API call.
const ADMIN_REACHABLE = [
  path.join(SRC, 'screens', 'SchoolAdminScreen.tsx'),
  path.join(SRC, 'screens', 'DocumentUploadScreen.tsx'),
  path.join(SRC, 'screens', 'DocumentLibraryScreen.tsx'),
  path.join(SRC, 'screens', 'NotificationsScreen.tsx'),
  path.join(SRC, 'screens', 'InfoScreen.tsx'),
  path.join(SRC, 'App.tsx'),
  ...walk(path.join(SRC, 'features', 'admin', 'shared')),
  ...walk(path.join(SRC, 'app')),
  ...walk(path.join(SRC, 'components')),
].filter((f) => fs.existsSync(f));

const ADMIN_CHAT_PATTERNS: Array<[string, RegExp]> = [
  ['AI chat identifier', /\bai[-_ ]?chat\b|\bAiChat\w*|\bchatbot\b|\bChatBot\w*/i],
  ['AI assistant wording', /\bai[-_ ]?(assistant|tutor|copilot|console|conversation)\b/i],
  ['/api/ai call', /\/api\/ai(\/|\b)/],
  ['ai:chat permission check', /['"`]ai:chat['"`]/],
  ['"Ask AI" affordance', /\bask\s+(the\s+)?(ai|claude|gemini)\b/i],
];

describe('Step 3: no AI chat for ordinary administrators (permissions)', () => {
  test('school_admin never holds ai:chat', () => {
    assert.equal(ROLE_PERMISSIONS.school_admin.has('ai:chat'), false);
  });

  for (const status of ['active', 'restricted', 'suspended', 'pending']) {
    test(`hasPermission denies ai:chat to a ${status} school admin`, () => {
      assert.equal(hasPermission(schoolAdmin(status), 'ai:chat'), false);
    });
  }

  test('school admin cannot open the super admin screen', () => {
    assert.equal(canAccessScreen(schoolAdmin(), 'super_admin' as AppScreen), false);
  });

  test('school admin cannot open any screen whose name suggests AI or chat', () => {
    for (const screen of ['ai', 'ai_chat', 'chat', 'assistant', 'ai_console']) {
      assert.equal(canAccessScreen(schoolAdmin(), screen as AppScreen), false, screen);
    }
  });

  test('school admin without an assigned school gets no screens at all', () => {
    const noSchool = { ...schoolAdmin(), assignedSchoolId: undefined } as AuthenticatedUser;
    assert.equal(canAccessScreen(noSchool, 'school_admin'), false);
  });
});

describe('Step 3: no AI chat in school-admin-reachable source', () => {
  test('scans the admin-reachable files', () => {
    assert.ok(ADMIN_REACHABLE.length >= 10, `only ${ADMIN_REACHABLE.length} files scanned`);
    assert.ok(ADMIN_REACHABLE.some((f) => f.endsWith('SchoolAdminScreen.tsx')));
  });

  for (const [label, pattern] of ADMIN_CHAT_PATTERNS) {
    test(`no ${label}`, () => {
      const hits = ADMIN_REACHABLE.filter(
        (f) => !f.startsWith(SUPER_ADMIN_AI_DIR + path.sep) && pattern.test(fs.readFileSync(f, 'utf8'))
      ).map((f) => path.relative(SRC, f));
      assert.deepEqual(hits, []);
    });
  }

  test('school admin screen does not import from the super-admin folder', () => {
    const text = fs.readFileSync(path.join(SRC, 'screens', 'SchoolAdminScreen.tsx'), 'utf8');
    assert.doesNotMatch(text, /features\/admin\/super-admin/);
  });

  test('shared admin components do not import from the super-admin folder', () => {
    for (const file of walk(path.join(SRC, 'features', 'admin', 'shared'))) {
      assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /super-admin/, path.basename(file));
    }
  });
});

describe('Step 3: backend rejects school admins on every AI route', () => {
  const engine: AiAccessEngine = {
    async verifySession() {
      return { status: 200, body: { ok: true, account: schoolAdmin() } };
    },
  };
  const { handleAccess, handleDenyByDefault } = createAiAccessHandlers(engine);

  async function call(handler: typeof handleAccess, method: string) {
    const req = {
      method,
      url: '/api/ai/anything',
      headers: { host: 'pqguide.test', cookie: 'sid=1' },
    } as unknown as NodeHttpRequest;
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
    return state;
  }

  for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
    test(`access probe denies school admin (${method}) with 403`, async () => {
      const r = await call(handleAccess, method);
      assert.equal(r.statusCode, 403);
      assert.equal(JSON.parse(r.body).ok, false);
    });

    test(`default-deny route denies school admin (${method}) with 403`, async () => {
      const r = await call(handleDenyByDefault, method);
      assert.equal(r.statusCode, 403);
    });
  }

  test('denial response leaks nothing about AI internals', async () => {
    const r = await call(handleDenyByDefault, 'POST');
    assert.deepEqual(JSON.parse(r.body), { ok: false, error: 'Access denied.' });
  });
});
