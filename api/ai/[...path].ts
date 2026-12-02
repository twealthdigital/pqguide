import {
  type NodeHttpRequest,
  type NodeHttpResponse,
} from '../../server/httpAdapter.ts';
import { defaultAiAccessHandlers } from '../../server/aiAccess.ts';

// Default-deny catch-all: any /api/ai/* route without its own guarded file
// still requires a Super Admin session.
export default async function handler(req: NodeHttpRequest, res: NodeHttpResponse) {
  return defaultAiAccessHandlers.handleDenyByDefault(req, res);
}
