import React, { useEffect, useRef, useState } from 'react';
import { Loader2, SendHorizonal, ShieldAlert } from 'lucide-react';
import { SurfaceCard, TactileButton } from '../../../components/ui';
import { archiveRepository, type AppStoreState } from '../../../services/archiveRepository';
import { authService } from '../../../services/authService';
import type { AuthenticatedUser } from '../../../core/types';
import { buildPlatformSnapshot } from './platformSnapshot';
import {
  executeConfirmedAiAction,
  extractActionProposal,
  logAiActionEvent,
  resolveAiAction,
  type AiActionDeps,
  type AiActionProposal,
  type ResolvedAiAction,
} from './aiActions';

type ChatRole = 'user' | 'assistant';
type ActionStatus = 'pending' | 'working' | 'done' | 'cancelled' | 'failed';

interface PendingAction {
  proposal: AiActionProposal;
  resolved: ResolvedAiAction;
  status: ActionStatus;
  error?: string;
}

interface ChatMessage {
  id: number;
  role: ChatRole;
  content: string;
  failed?: boolean;
  action?: PendingAction;
}

const actionDeps: AiActionDeps = {
  moderateAccount: (actor, accountId, mode, reason) =>
    authService.moderateAccount(actor, accountId, mode, reason),
  toggleSchoolStatus: (actor, schoolId) => archiveRepository.toggleSchoolStatus(actor, schoolId),
  appendAuditEvent: (actor, action, targetType, targetId, summary, schoolId) =>
    archiveRepository.appendAuditEvent(actor, action, targetType, targetId, summary, schoolId),
};

type AccessState = 'checking' | 'granted' | 'denied' | 'unavailable';

const MAX_LENGTH = 4000;
const MAX_HISTORY = 20;

async function readJson(res: Response): Promise<{ ok?: boolean; error?: string; reply?: string }> {
  try {
    return (await res.json()) as { ok?: boolean; error?: string; reply?: string };
  } catch {
    return {};
  }
}

/**
 * Conversational AI. Rendered ONLY inside the Super Admin console. Access is
 * re-confirmed with the backend; the backend is the real enforcement point.
 */
interface SuperAdminAiTabProps {
  store: AppStoreState;
  currentUser: AuthenticatedUser;
}

export const SuperAdminAiTab: React.FC<SuperAdminAiTabProps> = ({ store, currentUser }) => {
  const [access, setAccess] = useState<AccessState>('checking');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const nextId = useRef(1);
  const endRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetch('/api/ai/access', { credentials: 'same-origin' })
      .then((res) => {
        if (cancelled) return;
        if (res.status === 200) setAccess('granted');
        else if (res.status === 401 || res.status === 403) setAccess('denied');
        else setAccess('unavailable');
      })
      .catch(() => {
        if (!cancelled) setAccess('unavailable');
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' });
  }, [messages, sending]);

  const send = async () => {
    const text = draft.trim();
    if (!text || sending) return;

    const userMessage: ChatMessage = { id: nextId.current++, role: 'user', content: text };
    const history = [...messages.filter((m) => !m.failed), userMessage].slice(-MAX_HISTORY);
    setMessages((prev) => [...prev, userMessage]);
    setDraft('');
    setSending(true);

    try {
      const res = await fetch('/api/ai/chat', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messages: history.map(({ role, content }) => ({ role, content })),
          context: { snapshot: buildPlatformSnapshot(store) },
        }),
      });
      const data = await readJson(res);
      if (res.ok && data.ok && data.reply) {
        const extracted = extractActionProposal(data.reply);
        let content = extracted.text;
        let action: PendingAction | undefined;
        if (extracted.proposal) {
          const resolved = resolveAiAction(
            currentUser,
            extracted.proposal,
            archiveRepository.getSnapshot()
          );
          if (resolved.ok) {
            action = { proposal: extracted.proposal, resolved: resolved.action, status: 'pending' };
            logAiActionEvent(actionDeps, currentUser, 'ai_action_proposed', resolved.action);
          } else {
            content = `${content}\n\nNo action was prepared. ${resolved.error}`.trim();
          }
        } else if (extracted.invalidProposal) {
          content = `${content}\n\nNo action was prepared. The proposal was not valid.`.trim();
        }
        setMessages((prev) => [
          ...prev,
          { id: nextId.current++, role: 'assistant', content, action },
        ]);
      } else {
        if (res.status === 401 || res.status === 403) setAccess('denied');
        setMessages((prev) => [
          ...prev,
          {
            id: nextId.current++,
            role: 'assistant',
            failed: true,
            content: data.error || 'The AI could not answer. Try again.',
          },
        ]);
      }
    } catch {
      setMessages((prev) => [
        ...prev,
        {
          id: nextId.current++,
          role: 'assistant',
          failed: true,
          content: 'Could not reach the server. Check your connection and try again.',
        },
      ]);
    } finally {
      setSending(false);
    }
  };

  const patchAction = (id: number, patch: Partial<PendingAction>) =>
    setMessages((prev) =>
      prev.map((m) => (m.id === id && m.action ? { ...m, action: { ...m.action, ...patch } } : m))
    );

  const cancelAction = (m: ChatMessage) => {
    if (!m.action || m.action.status !== 'pending') return;
    logAiActionEvent(actionDeps, currentUser, 'ai_action_cancelled', m.action.resolved);
    patchAction(m.id, { status: 'cancelled' });
  };

  const confirmAction = async (m: ChatMessage) => {
    if (!m.action || m.action.status !== 'pending') return;
    const { proposal, resolved } = m.action;
    // Single use: lock the card before anything async happens.
    patchAction(m.id, { status: 'working' });

    const fail = (error: string) => {
      logAiActionEvent(actionDeps, currentUser, 'ai_action_failed', resolved, error);
      patchAction(m.id, { status: 'failed', error });
    };

    // Backend re-authorization at the moment of execution.
    try {
      const res = await fetch('/api/ai/access', { credentials: 'same-origin' });
      if (res.status !== 200) {
        if (res.status === 401 || res.status === 403) setAccess('denied');
        fail('Super Admin access could not be confirmed. Nothing was changed.');
        return;
      }
    } catch {
      fail('Could not reach the server to confirm access. Nothing was changed.');
      return;
    }

    const result = executeConfirmedAiAction(
      currentUser,
      proposal,
      archiveRepository.getSnapshot(),
      actionDeps
    );
    if (result.ok) {
      patchAction(m.id, { status: 'done' });
    } else {
      fail(result.error);
    }
  };

  if (access === 'checking') {
    return (
      <SurfaceCard tone="white" className="p-6 flex items-center gap-3">
        <Loader2 className="w-5 h-5 animate-spin text-[#505460]" />
        <span className="text-sm font-medium text-[#1A1B20]">Checking access</span>
      </SurfaceCard>
    );
  }

  if (access === 'denied' || access === 'unavailable') {
    return (
      <SurfaceCard tone="white" className="p-6 text-center space-y-2">
        <ShieldAlert className="w-6 h-6 text-[#B91C1C] mx-auto" />
        <h2 className="font-display text-lg font-bold text-[#1A1B20]">
          {access === 'denied' ? 'Super Admin access required' : 'AI is unavailable'}
        </h2>
        {access === 'unavailable' && (
          <p className="text-sm text-[#1A1B20]">Try again shortly.</p>
        )}
      </SurfaceCard>
    );
  }

  return (
    <SurfaceCard tone="white" className="p-0 overflow-hidden">
      <div
        className="h-[60vh] min-h-[320px] overflow-y-auto p-4 sm:p-6 space-y-4"
        role="log"
        aria-live="polite"
        aria-label="Conversation"
      >
        {messages.length === 0 && (
          <div className="space-y-1">
            <p className="text-sm font-semibold text-[#1A1B20]">Ask a question about the platform.</p>
            <p className="text-sm text-[#1A1B20]">
              Answers use the records stored in this browser. Examination scores are not included.
            </p>
          </div>
        )}
        {messages.map((m) => (
          <div key={m.id} className={m.role === 'user' ? 'flex justify-end' : 'flex justify-start'}>
            <div
              className={
                m.role === 'user'
                  ? 'max-w-[85%] rounded-2xl bg-[#1A1B20] text-white px-4 py-3 text-sm whitespace-pre-wrap break-words'
                  : m.failed
                    ? 'max-w-[85%] rounded-2xl bg-[#FEF2F2] border border-[#FECACA] text-[#B91C1C] px-4 py-3 text-sm font-medium whitespace-pre-wrap break-words'
                    : 'max-w-[85%] rounded-2xl bg-[#F1F2F5] text-[#1A1B20] px-4 py-3 text-sm whitespace-pre-wrap break-words'
              }
            >
              {m.content}
              {m.action && (
                <div className="mt-3 rounded-xl border border-[#D5D8E0] bg-white p-4 space-y-3">
                  <p className="text-sm font-bold text-[#1A1B20]">{m.action.resolved.label}</p>
                  <div className="space-y-1 text-sm text-[#1A1B20]">
                    <p>{m.action.resolved.targetName}</p>
                    {m.action.resolved.reason && <p>Reason: {m.action.resolved.reason}</p>}
                    <p>{m.action.resolved.effect}</p>
                  </div>
                  {m.action.status === 'pending' && (
                    <div className="flex gap-2">
                      <TactileButton variant="dark" size="md" onClick={() => void confirmAction(m)}>
                        Confirm
                      </TactileButton>
                      <TactileButton size="md" onClick={() => cancelAction(m)}>
                        Cancel
                      </TactileButton>
                    </div>
                  )}
                  {m.action.status === 'working' && (
                    <p className="text-sm font-semibold text-[#1A1B20]">Working</p>
                  )}
                  {m.action.status === 'done' && (
                    <p className="text-sm font-semibold text-[#166534]">Done. Recorded in the audit log.</p>
                  )}
                  {m.action.status === 'cancelled' && (
                    <p className="text-sm font-semibold text-[#1A1B20]">Cancelled. Nothing was changed.</p>
                  )}
                  {m.action.status === 'failed' && (
                    <p className="text-sm font-semibold text-[#B91C1C]">{m.action.error}</p>
                  )}
                </div>
              )}
            </div>
          </div>
        ))}
        {sending && (
          <div className="flex justify-start">
            <div className="rounded-2xl bg-[#F1F2F5] px-4 py-3">
              <Loader2 className="w-4 h-4 animate-spin text-[#505460]" aria-label="Waiting for answer" />
            </div>
          </div>
        )}
        <div ref={endRef} />
      </div>

      <div className="border-t border-[#E3E5EB] p-3 sm:p-4 flex items-end gap-3">
        <textarea
          value={draft}
          onChange={(e) => setDraft(e.target.value.slice(0, MAX_LENGTH))}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void send();
            }
          }}
          rows={2}
          placeholder="Type your question"
          aria-label="Question"
          className="flex-1 resize-none rounded-xl border border-[#D5D8E0] bg-white px-4 py-3 text-sm text-[#1A1B20] focus:outline-none focus:ring-2 focus:ring-[#1A1B20]"
        />
        <TactileButton
          onClick={() => void send()}
          disabled={sending || !draft.trim()}
          icon={<SendHorizonal className="w-4 h-4" />}
        >
          Send
        </TactileButton>
      </div>
    </SurfaceCard>
  );
};
