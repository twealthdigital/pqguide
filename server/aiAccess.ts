import { defaultSuperAdminEngine } from './superAdminService.ts';
import {
  checkSameOriginRequest,
  getHeaderSingle,
  isRequestHttps,
  sendJson,
  type NodeHttpRequest,
  type NodeHttpResponse,
} from './httpAdapter.ts';
import type { AuthenticatedUser } from '../src/core/types.ts';

/**
 * AI ACCESS CONTROL (backend source of truth)
 *
 * The conversational AI is an internal intelligence system. ONLY a SUPER ADMIN
 * with a valid server-side session may reach any conversational AI endpoint.
 * Students and ordinary school administrators are always denied, regardless of
 * what the frontend shows.
 *
 * Every conversational AI route MUST be wrapped with `requireSuperAdminForAi`.
 * Academic AI functions (question generation, search, material analysis) are
 * internal services and are NOT chat endpoints, so they do not use this guard.
 */

export interface AiAccessEngine {
  verifySession(params: { cookieHeader?: string; isHttps?: boolean }): Promise<{
    status: number;
    setCookie?: string;
    body: { ok: boolean; error?: string; account?: AuthenticatedUser };
  }>;
}

export type AiAccessResult =
  | { ok: true; account: AuthenticatedUser }
  | { ok: false; status: number; error: string; setCookie?: string };

export async function authorizeAiChatRequest(
  req: NodeHttpRequest,
  engine: AiAccessEngine = defaultSuperAdminEngine
): Promise<AiAccessResult> {
  const sameOrigin = checkSameOriginRequest(req);
  if (!sameOrigin.ok) {
    return { ok: false, status: 403, error: sameOrigin.error };
  }

  const cookieHeader = getHeaderSingle(req, 'cookie');
  if (!cookieHeader) {
    return { ok: false, status: 401, error: 'Authentication required.' };
  }

  let session: Awaited<ReturnType<AiAccessEngine['verifySession']>>;
  try {
    session = await engine.verifySession({
      cookieHeader,
      isHttps: isRequestHttps(req),
    });
  } catch {
    return { ok: false, status: 503, error: 'Authorization is temporarily unavailable.' };
  }

  if (session.status === 503) {
    return { ok: false, status: 503, error: 'Authorization is temporarily unavailable.' };
  }

  const account = session.body.account;
  if (!session.body.ok || session.status !== 200 || !account) {
    return {
      ok: false,
      status: 401,
      error: 'Authentication required.',
      setCookie: session.setCookie,
    };
  }

  // Defense in depth: even with a valid session record, the role and status
  // must still be an active super admin.
  if (account.role !== 'super_admin' || account.status !== 'active') {
    return { ok: false, status: 403, error: 'Access denied.' };
  }

  return { ok: true, account };
}

export function requireSuperAdminForAi(
  handler: (
    req: NodeHttpRequest,
    res: NodeHttpResponse,
    account: AuthenticatedUser
  ) => void | Promise<void>,
  engine: AiAccessEngine = defaultSuperAdminEngine
) {
  return async (req: NodeHttpRequest, res: NodeHttpResponse): Promise<void> => {
    const result = await authorizeAiChatRequest(req, engine);
    if (!result.ok) {
      sendJson(res, result.status, { ok: false, error: result.error }, result.setCookie);
      return;
    }
    await handler(req, res, result.account);
  };
}

/** Super-admin-only probe so the frontend can confirm access without guessing. */
export function createAiAccessHandlers(engine: AiAccessEngine = defaultSuperAdminEngine) {
  const handleAccess = requireSuperAdminForAi((req, res, account) => {
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      sendJson(res, 405, { ok: false, error: 'Method not allowed.' });
      return;
    }
    sendJson(res, 200, { ok: true, role: account.role });
  }, engine);

  /** Default-deny for every other /api/ai/* path, so future AI routes cannot ship unguarded. */
  const handleDenyByDefault = requireSuperAdminForAi((_req, res) => {
    sendJson(res, 404, { ok: false, error: 'Not found.' });
  }, engine);

  return { handleAccess, handleDenyByDefault };
}

export const defaultAiAccessHandlers = createAiAccessHandlers();
