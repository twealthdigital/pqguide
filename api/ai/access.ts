import {
  type NodeHttpRequest,
  type NodeHttpResponse,
} from '../../server/httpAdapter.ts';
import { defaultAiAccessHandlers } from '../../server/aiAccess.ts';

export default async function handler(req: NodeHttpRequest, res: NodeHttpResponse) {
  return defaultAiAccessHandlers.handleAccess(req, res);
}
