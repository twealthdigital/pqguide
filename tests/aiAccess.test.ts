import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { after, before, describe } from 'node:test';
import { createApiApp } from '../server.ts';
import {
  authorizeAiChatRequest,
  createAiAccessHandlers,
  type AiAccessEngine,
} from '../server/aiAccess.ts';
import type { NodeHttpRequest, NodeHttpResponse } from '../server/httpAdapter.ts';
import {
  ROLE_PERMISSIONS,
  hasPermission,
} from '../src/core/permissions.ts';
import type { AuthenticatedUser, UserRole } from '../src/core/types.ts';

function account(role: UserRole, status = 'active'): AuthenticatedUser {
  return {
    id: `${role}-1`,
    role,
    status,
    isEmailVerified: true,
    assignedSchoolId: role === 'school_admin' ? 'school-1' : undefined,
  } as unknown as AuthenticatedUser;
}

function engineFor(acct: AuthenticatedUser | null, status = 200): AiAccessEngine {
  return {
    async verifySession() {
      if (!acct) return { status: 401, body: { ok: false, error: 'invalid' } };
      return { status, body: { ok: status === 200, account: acct } };
    },
  };
}

function fakeReq(headers: Record<string, string> = {}, method = 'GET'): NodeHttpRequest {
  return { method, headers: { host: 'pqguide.test', ...headers } } as unknown as NodeHttpRequest;
}

describe('AI access: permission model (frontend defense in depth)', () => {
  test('only super_admin holds ai:chat', () => {
    assert.equal(ROLE_PERMISSIONS.super_admin.has('ai:chat'), true);
    assert.equal(ROLE_PERMISSIONS.school_admin.has('ai:chat'), false);
    assert.equal(ROLE_PERMISSIONS.student.has('ai:chat'), false);
  });

  test('hasPermission denies ai:chat to students and school admins', () => {
    assert.equal(hasPermission(account('student'), 'ai:chat'), false);
    assert.equal(hasPermission(account('school_admin'), 'ai:chat'), false);
    assert.equal(hasPermission(account('super_admin'), 'ai:chat'), true);
  });

  test('restricted super admin does not get ai:chat', () => {
    assert.equal(hasPermission(account('super_admin', 'restricted'), 'ai:chat'), false);
  });
});

describe('AI access: backend authorization', () => {
  test('missing cookie -> 401', async () => {
    const r = await authorizeAiChatRequest(fakeReq(), engineFor(account('super_admin')));
    assert.equal(r.ok, false);
    assert.equal(!r.ok && r.status, 401);
  });

  test('invalid session -> 401', async () => {
    const r = await authorizeAiChatRequest(fakeReq({ cookie: 'x=1' }), engineFor(null));
    assert.equal(!r.ok && r.status, 401);
  });

  test('valid session for student role -> 403', async () => {
    const r = await authorizeAiChatRequest(fakeReq({ cookie: 'x=1' }), engineFor(account('student')));
    assert.equal(!r.ok && r.status, 403);
  });

  test('valid session for school admin role -> 403', async () => {
    const r = await authorizeAiChatRequest(fakeReq({ cookie: 'x=1' }), engineFor(account('school_admin')));
    assert.equal(!r.ok && r.status, 403);
  });

  test('super admin that is not active -> 403', async () => {
    const r = await authorizeAiChatRequest(
      fakeReq({ cookie: 'x=1' }),
      engineFor(account('super_admin', 'suspended'))
    );
    assert.equal(!r.ok && r.status, 403);
  });

  test('cross-site request -> 403 even for super admin', async () => {
    const r = await authorizeAiChatRequest(
      fakeReq({ cookie: 'x=1', 'sec-fetch-site': 'cross-site' }),
      engineFor(account('super_admin'))
    );
    assert.equal(!r.ok && r.status, 403);
  });

  test('origin mismatch -> 403 even for super admin', async () => {
    const r = await authorizeAiChatRequest(
      fakeReq({ cookie: 'x=1', origin: 'https://evil.example' }),
      engineFor(account('super_admin'))
    );
    assert.equal(!r.ok && r.status, 403);
  });

  test('auth store outage -> 503, never access', async () => {
    const r = await authorizeAiChatRequest(
      fakeReq({ cookie: 'x=1' }),
      engineFor(account('super_admin'), 503)
    );
    assert.equal(!r.ok && r.status, 503);
  });

  test('engine throwing -> 503, never access', async () => {
    const boom: AiAccessEngine = {
      async verifySession() {
        throw new Error('down');
      },
    };
    const r = await authorizeAiChatRequest(fakeReq({ cookie: 'x=1' }), boom);
    assert.equal(!r.ok && r.status, 503);
  });

  test('active super admin session -> allowed', async () => {
    const r = await authorizeAiChatRequest(fakeReq({ cookie: 'x=1' }), engineFor(account('super_admin')));
    assert.equal(r.ok, true);
  });
});

describe('AI access: HTTP routes', () => {
  let server: http.Server;
  let base = '';

  before(async () => {
    const app = createApiApp();
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  after(() => {
    server.close();
  });

  const paths = [
    ['GET', '/api/ai/access'],
    ['GET', '/api/ai/chat'],
    ['POST', '/api/ai/chat'],
    ['POST', '/api/ai/chat/messages'],
    ['GET', '/api/ai/history'],
    ['POST', '/api/ai/anything/else'],
  ] as const;

  for (const [method, p] of paths) {
    test(`unauthenticated ${method} ${p} -> 401`, async () => {
      const res = await fetch(base + p, {
        method,
        headers: method === 'POST' ? { 'content-type': 'application/json' } : undefined,
        body: method === 'POST' ? '{}' : undefined,
      });
      assert.equal(res.status, 401);
      const body = (await res.json()) as { ok: boolean };
      assert.equal(body.ok, false);
    });

    test(`forged student-style credentials ${method} ${p} -> denied`, async () => {
      const res = await fetch(base + p, {
        method,
        headers: {
          cookie: 'pqguide_sa_sid=forged; role=super_admin',
          authorization: 'Bearer student-token',
          'x-role': 'super_admin',
        },
        body: method === 'POST' ? '{}' : undefined,
      });
      assert.ok([401, 403, 503].includes(res.status), `got ${res.status}`);
    });
  }

  test('guarded handlers accept an injected super admin engine', async () => {
    const handlers = createAiAccessHandlers(engineFor(account('super_admin')));
    let status = 0;
    let payload = '';
    const res = {
      setHeader() {},
      statusCode: 0,
      end(d: string) {
        status = (this as { statusCode: number }).statusCode;
        payload = d;
      },
    } as unknown as NodeHttpResponse;
    await handlers.handleAccess(fakeReq({ cookie: 'x=1' }), res);
    assert.equal(status, 200);
    assert.deepEqual(JSON.parse(payload), { ok: true, role: 'super_admin' });
  });
});
