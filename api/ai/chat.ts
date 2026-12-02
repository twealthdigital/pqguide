import {
  type NodeHttpRequest,
  type NodeHttpResponse,
} from '../../server/httpAdapter.ts';
import { defaultAiChatHandler } from '../../server/aiChat.ts';

// Super Admin ONLY (enforced by requireSuperAdminForAi inside the handler).
export default async function handler(req: NodeHttpRequest, res: NodeHttpResponse) {
  return defaultAiChatHandler(req, res);
}
