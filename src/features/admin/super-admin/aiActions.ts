import { hasPermission, type Permission } from '../../../core/permissions';
import type {
  AuditActionType,
  AuditLogEntry,
  AuthenticatedUser,
  ManagedAccount,
  School,
} from '../../../core/types';

/**
 * AI-PROPOSED ACTIONS (Step 8)
 *
 * The AI can never change platform data itself. It may only PROPOSE one action
 * from the small registry below. The proposal is untrusted model output: it is
 * validated against the real store and the Super Admin's own permissions, shown
 * as a confirmation card built from platform records (not from model text), and
 * executed only after the Super Admin explicitly confirms. Execution goes
 * through the same permission-checked services the console buttons use, and
 * every proposal, confirmation, cancellation and failure is written to the
 * audit log.
 *
 * Deliberately NOT proposable: bans, role changes, deletions, publishing,
 * payments, broadcasts. Those stay in the console.
 */

export const PROPOSED_ACTION_START = '<<<PROPOSED_ACTION>>>';
export const PROPOSED_ACTION_END = '<<<END_PROPOSED_ACTION>>>';

export type AiActionKind =
  | 'suspend_account'
  | 'restrict_account'
  | 'reactivate_account'
  | 'activate_university'
  | 'deactivate_university';

interface ActionSpec {
  permission: Permission;
  targetType: 'account' | 'school';
  needsReason: boolean;
  label: string;
}

export const AI_ACTION_REGISTRY: Readonly<Record<AiActionKind, ActionSpec>> = {
  suspend_account: {
    permission: 'accounts:manage',
    targetType: 'account',
    needsReason: true,
    label: 'Suspend account',
  },
  restrict_account: {
    permission: 'accounts:manage',
    targetType: 'account',
    needsReason: true,
    label: 'Restrict account to read-only',
  },
  reactivate_account: {
    permission: 'accounts:manage',
    targetType: 'account',
    needsReason: false,
    label: 'Restore account',
  },
  activate_university: {
    permission: 'schools:manage',
    targetType: 'school',
    needsReason: false,
    label: 'Activate university',
  },
  deactivate_university: {
    permission: 'schools:manage',
    targetType: 'school',
    needsReason: false,
    label: 'Deactivate university',
  },
};

export const AI_ACTION_KINDS = Object.keys(AI_ACTION_REGISTRY) as AiActionKind[];

export interface AiActionProposal {
  kind: AiActionKind;
  /** Account email, or university short code. Resolved exactly against the store. */
  target: string;
  reason?: string;
}

export interface ResolvedAiAction {
  proposal: AiActionProposal;
  label: string;
  targetId: string;
  targetName: string;
  targetType: 'account' | 'school';
  reason: string;
  /** Plain-language effect shown on the confirmation card. */
  effect: string;
}

export interface ExtractedReply {
  text: string;
  proposal: AiActionProposal | null;
  /** True when the model emitted an action block that could not be used. */
  invalidProposal: boolean;
}

function cleanLine(value: string, max: number): string {
  return value.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * Pulls a proposal out of the model reply and removes every action block from
 * the text the Super Admin sees. Only the first well-formed block is honoured.
 */
export function extractActionProposal(reply: string): ExtractedReply {
  let proposal: AiActionProposal | null = null;
  let invalid = false;
  let text = reply;

  for (;;) {
    const start = text.indexOf(PROPOSED_ACTION_START);
    if (start === -1) break;
    const end = text.indexOf(PROPOSED_ACTION_END, start + PROPOSED_ACTION_START.length);
    const blockEnd = end === -1 ? text.length : end + PROPOSED_ACTION_END.length;
    const body =
      end === -1 ? '' : text.slice(start + PROPOSED_ACTION_START.length, end).trim();
    text = (text.slice(0, start) + text.slice(blockEnd)).trim();

    const parsed = end === -1 ? null : parseProposalJson(body);
    if (!parsed) {
      invalid = true;
    } else if (!proposal) {
      proposal = parsed;
    } else {
      // A second action in one reply is never executed.
      invalid = true;
    }
  }

  return { text: text.trim(), proposal, invalidProposal: invalid };
}

function parseProposalJson(body: string): AiActionProposal | null {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const { kind, target, reason } = raw as Record<string, unknown>;
  if (typeof kind !== 'string' || !AI_ACTION_KINDS.includes(kind as AiActionKind)) return null;
  if (typeof target !== 'string') return null;
  const cleanTarget = cleanLine(target, 160);
  if (!cleanTarget) return null;
  if (reason !== undefined && typeof reason !== 'string') return null;
  return {
    kind: kind as AiActionKind,
    target: cleanTarget,
    reason: typeof reason === 'string' ? cleanLine(reason, 260) : undefined,
  };
}

export interface AiActionStore {
  accounts: ManagedAccount[];
  schools: School[];
}

export type ResolveResult =
  | { ok: true; action: ResolvedAiAction }
  | { ok: false; error: string };

/**
 * Validates a proposal against the real store and the actor's own
 * permissions. Called when the card is shown AND again at confirmation time,
 * because the store may have changed in between.
 */
export function resolveAiAction(
  actor: AuthenticatedUser | null | undefined,
  proposal: AiActionProposal,
  store: AiActionStore
): ResolveResult {
  const spec = AI_ACTION_REGISTRY[proposal.kind];
  if (!spec) return { ok: false, error: 'That action is not supported.' };

  // The AI never has more authority than the Super Admin using it.
  if (!actor || actor.role !== 'super_admin' || !hasPermission(actor, spec.permission)) {
    return { ok: false, error: 'You do not have permission for this action.' };
  }

  const reason = cleanLine(proposal.reason ?? '', 260);
  if (spec.needsReason && !reason) {
    return { ok: false, error: 'This action needs a clear reason before it can be confirmed.' };
  }

  const needle = proposal.target.trim().toLowerCase();

  if (spec.targetType === 'school') {
    const matches = store.schools.filter((s) => s.code.trim().toLowerCase() === needle);
    if (matches.length === 0) return { ok: false, error: `No university has the code "${proposal.target}".` };
    if (matches.length > 1) return { ok: false, error: 'More than one university matches. Use the console.' };
    const school = matches[0];
    const wantActive = proposal.kind === 'activate_university';
    if (school.isActive === wantActive) {
      return {
        ok: false,
        error: `${school.code} is already ${wantActive ? 'active' : 'inactive'}. Nothing to change.`,
      };
    }
    return {
      ok: true,
      action: {
        proposal,
        label: spec.label,
        targetId: school.id,
        targetName: `${school.name} (${school.code})`,
        targetType: 'school',
        reason,
        effect: wantActive
          ? 'Students of this university will be able to use the platform again.'
          : 'Students of this university will lose access until it is activated again.',
      },
    };
  }

  const matches = store.accounts.filter((a) => a.email.trim().toLowerCase() === needle);
  if (matches.length === 0) return { ok: false, error: `No account has the email "${proposal.target}".` };
  if (matches.length > 1) return { ok: false, error: 'More than one account matches. Use the console.' };
  const account = matches[0];

  if (account.id === actor.id) return { ok: false, error: 'You cannot act on your own account.' };
  if (account.role === 'super_admin') {
    return { ok: false, error: 'Super Admin accounts are protected.' };
  }

  if (proposal.kind === 'suspend_account') {
    if (account.status === 'suspended') return { ok: false, error: 'This account is already suspended.' };
    if (account.status === 'banned' || account.status === 'revoked') {
      return { ok: false, error: `This account is ${account.status}. Use the console.` };
    }
  } else if (proposal.kind === 'restrict_account') {
    if (account.status === 'restricted') return { ok: false, error: 'This account is already restricted.' };
    if (account.status === 'banned' || account.status === 'revoked') {
      return { ok: false, error: `This account is ${account.status}. Use the console.` };
    }
  } else if (proposal.kind === 'reactivate_account') {
    if (account.status === 'active') return { ok: false, error: 'This account is already active.' };
    if (account.status !== 'suspended' && account.status !== 'restricted') {
      return { ok: false, error: `Accounts that are ${account.status} can only be restored in the console.` };
    }
  }

  const effects: Record<string, string> = {
    suspend_account: 'The user is signed out and cannot log in until restored.',
    restrict_account: 'The user can read but cannot upload or change anything.',
    reactivate_account: 'The user regains normal access.',
  };

  return {
    ok: true,
    action: {
      proposal,
      label: spec.label,
      targetId: account.id,
      targetName: `${account.fullName} (${account.email})`,
      targetType: 'account',
      reason,
      effect: effects[proposal.kind],
    },
  };
}

export type AiAuditEvent = 'ai_action_proposed' | 'ai_action_confirmed' | 'ai_action_cancelled' | 'ai_action_failed';

export interface AiActionDeps {
  moderateAccount(
    actor: AuthenticatedUser,
    accountId: string,
    mode: 'suspend' | 'restrict' | 'activate',
    reason: string
  ): { ok: boolean; error?: string };
  toggleSchoolStatus(actor: AuthenticatedUser, schoolId: string): void;
  appendAuditEvent(
    actor: Pick<AuthenticatedUser, 'id' | 'fullName' | 'email' | 'role'>,
    action: AuditActionType,
    targetType: AuditLogEntry['targetType'],
    targetId: string,
    summary: string,
    schoolId?: string
  ): void;
}

export function logAiActionEvent(
  deps: Pick<AiActionDeps, 'appendAuditEvent'>,
  actor: AuthenticatedUser,
  event: AiAuditEvent,
  action: ResolvedAiAction,
  detail?: string
): void {
  const verbs: Record<AiAuditEvent, string> = {
    ai_action_proposed: 'AI proposed',
    ai_action_confirmed: 'Confirmed and executed AI-proposed',
    ai_action_cancelled: 'Cancelled AI-proposed',
    ai_action_failed: 'AI-proposed action failed:',
  };
  const reason = action.reason ? ` Reason: ${action.reason}.` : '';
  const extra = detail ? ` ${detail}` : '';
  deps.appendAuditEvent(
    actor,
    event,
    action.targetType,
    action.targetId,
    `${verbs[event]} "${action.label}" for ${action.targetName}.${reason}${extra}`
  );
}

export type ExecuteResult = { ok: true } | { ok: false; error: string };

/**
 * Runs a CONFIRMED action. Re-validates against the current store first and
 * relies on the existing services for their own permission checks and their
 * normal audit entries. Never call this without an explicit user confirmation.
 */
export function executeConfirmedAiAction(
  actor: AuthenticatedUser,
  proposal: AiActionProposal,
  store: AiActionStore,
  deps: AiActionDeps
): ExecuteResult {
  const resolved = resolveAiAction(actor, proposal, store);
  if (!resolved.ok) return { ok: false, error: resolved.error };
  const action = resolved.action;

  try {
    if (action.targetType === 'school') {
      deps.toggleSchoolStatus(actor, action.targetId);
    } else {
      const mode =
        proposal.kind === 'suspend_account'
          ? 'suspend'
          : proposal.kind === 'restrict_account'
            ? 'restrict'
            : 'activate';
      const result = deps.moderateAccount(actor, action.targetId, mode, action.reason);
      if (!result.ok) return { ok: false, error: result.error || 'The action could not be completed.' };
    }
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : 'The action could not be completed.' };
  }

  logAiActionEvent(deps, actor, 'ai_action_confirmed', action);
  return { ok: true };
}
