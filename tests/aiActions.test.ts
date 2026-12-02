import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  AI_ACTION_KINDS,
  PROPOSED_ACTION_END,
  PROPOSED_ACTION_START,
  executeConfirmedAiAction,
  extractActionProposal,
  logAiActionEvent,
  resolveAiAction,
  type AiActionDeps,
  type AiActionStore,
} from '../src/features/admin/super-admin/aiActions.ts';
import { AUDIT_ACTION_META } from '../src/core/auditMeta.ts';
import { buildAiChatSystemPrompt } from '../server/aiChat.ts';
import type { AuthenticatedUser, ManagedAccount, School } from '../src/core/types.ts';

const superAdmin = {
  id: 'sa-1',
  fullName: 'Root Admin',
  email: 'root@pqguide.test',
  role: 'super_admin',
  status: 'active',
  isEmailVerified: true,
} as unknown as AuthenticatedUser;

const schoolAdmin = { ...superAdmin, id: 'adm-1', role: 'school_admin' } as unknown as AuthenticatedUser;
const student = { ...superAdmin, id: 'stu-x', role: 'student' } as unknown as AuthenticatedUser;

function account(over: Partial<ManagedAccount>): ManagedAccount {
  return {
    id: 'a1',
    fullName: 'Ada Student',
    email: 'ada@school.test',
    role: 'student',
    schoolCode: 'AAUA',
    status: 'active',
    lastActiveAt: new Date().toISOString(),
    ...over,
  } as ManagedAccount;
}

const store: AiActionStore = {
  accounts: [
    account({}),
    account({ id: 'a2', email: 'sus@school.test', fullName: 'Sus', status: 'suspended' }),
    account({ id: 'a3', email: 'ban@school.test', fullName: 'Ban', status: 'banned' }),
    account({ id: 'a4', email: 'boss@pqguide.test', fullName: 'Boss', role: 'super_admin' }),
    account({ id: 'sa-1', email: 'root@pqguide.test', fullName: 'Root Admin', role: 'super_admin' }),
  ],
  schools: [
    { id: 's1', code: 'AAUA', name: 'Adekunle Ajasin', shortName: 'AAUA', location: 'Akungba', isActive: true, isPrimaryLaunch: true },
    { id: 's2', code: 'OFF', name: 'Offline Uni', shortName: 'OFF', location: 'X', isActive: false, isPrimaryLaunch: false },
  ] as School[],
};

function block(json: unknown): string {
  return `${PROPOSED_ACTION_START}${typeof json === 'string' ? json : JSON.stringify(json)}${PROPOSED_ACTION_END}`;
}

function makeDeps() {
  const calls: string[] = [];
  const audits: Array<{ action: string; summary: string }> = [];
  const deps: AiActionDeps = {
    moderateAccount: (_a, id, mode, reason) => {
      calls.push(`moderate:${id}:${mode}:${reason}`);
      return { ok: true };
    },
    toggleSchoolStatus: (_a, id) => {
      calls.push(`toggle:${id}`);
    },
    appendAuditEvent: (_a, action, _t, _id, summary) => {
      audits.push({ action, summary });
    },
  };
  return { deps, calls, audits };
}

describe('extractActionProposal', () => {
  test('strips the block from visible text and returns the proposal', () => {
    const r = extractActionProposal(
      `I can suspend that account. It needs confirmation.\n${block({ kind: 'suspend_account', target: 'ada@school.test', reason: 'Cheating' })}`
    );
    assert.equal(r.text, 'I can suspend that account. It needs confirmation.');
    assert.deepEqual(r.proposal, { kind: 'suspend_account', target: 'ada@school.test', reason: 'Cheating' });
    assert.equal(r.invalidProposal, false);
  });

  test('plain replies have no proposal', () => {
    const r = extractActionProposal('There are 12 students.');
    assert.equal(r.proposal, null);
    assert.equal(r.invalidProposal, false);
  });

  test('rejects unknown kinds such as ban or delete', () => {
    for (const kind of ['ban_account', 'delete_account', 'change_role', 'publish_document']) {
      const r = extractActionProposal(block({ kind, target: 'ada@school.test' }));
      assert.equal(r.proposal, null, kind);
      assert.equal(r.invalidProposal, true, kind);
    }
  });

  test('rejects malformed JSON, missing end marker and non-object bodies', () => {
    assert.equal(extractActionProposal(block('{nope')).proposal, null);
    assert.equal(extractActionProposal(`${PROPOSED_ACTION_START}{"kind":"suspend_account","target":"a@b.c"}`).proposal, null);
    assert.equal(extractActionProposal(block('[1,2]')).proposal, null);
    assert.equal(extractActionProposal(block({ kind: 'suspend_account', target: 5 })).proposal, null);
  });

  test('only one action per reply; a second block voids nothing extra but is flagged', () => {
    const r = extractActionProposal(
      `${block({ kind: 'reactivate_account', target: 'sus@school.test' })} ${block({ kind: 'suspend_account', target: 'ada@school.test', reason: 'x' })}`
    );
    assert.equal(r.proposal?.target, 'sus@school.test');
    assert.equal(r.invalidProposal, true);
    assert.ok(!r.text.includes(PROPOSED_ACTION_START));
  });

  test('registry exposes no ban, role, delete or publish kinds', () => {
    for (const k of AI_ACTION_KINDS) assert.doesNotMatch(k, /ban|role|delete|publish|payment|broadcast/);
  });
});

describe('resolveAiAction', () => {
  test('resolves from the store, not from model text', () => {
    const r = resolveAiAction(superAdmin, { kind: 'suspend_account', target: 'ADA@school.test', reason: 'Cheating' }, store);
    assert.equal(r.ok, true);
    if (r.ok) {
      assert.equal(r.action.targetId, 'a1');
      assert.match(r.action.targetName, /Ada Student/);
    }
  });

  test('students and school admins never get an action', () => {
    for (const actor of [student, schoolAdmin, null, undefined]) {
      const r = resolveAiAction(actor, { kind: 'reactivate_account', target: 'sus@school.test' }, store);
      assert.equal(r.ok, false);
    }
  });

  test('suspend and restrict need a reason', () => {
    assert.equal(resolveAiAction(superAdmin, { kind: 'suspend_account', target: 'ada@school.test' }, store).ok, false);
    assert.equal(resolveAiAction(superAdmin, { kind: 'restrict_account', target: 'ada@school.test', reason: '  ' }, store).ok, false);
  });

  test('protects super admins and self', () => {
    assert.equal(resolveAiAction(superAdmin, { kind: 'suspend_account', target: 'boss@pqguide.test', reason: 'x' }, store).ok, false);
    assert.equal(resolveAiAction(superAdmin, { kind: 'suspend_account', target: 'root@pqguide.test', reason: 'x' }, store).ok, false);
  });

  test('rejects no-op and console-only states', () => {
    assert.equal(resolveAiAction(superAdmin, { kind: 'suspend_account', target: 'sus@school.test', reason: 'x' }, store).ok, false);
    assert.equal(resolveAiAction(superAdmin, { kind: 'reactivate_account', target: 'ada@school.test' }, store).ok, false);
    assert.equal(resolveAiAction(superAdmin, { kind: 'reactivate_account', target: 'ban@school.test' }, store).ok, false);
    assert.equal(resolveAiAction(superAdmin, { kind: 'suspend_account', target: 'ban@school.test', reason: 'x' }, store).ok, false);
  });

  test('unknown target fails, never guesses', () => {
    assert.equal(resolveAiAction(superAdmin, { kind: 'suspend_account', target: 'nobody@x.test', reason: 'x' }, store).ok, false);
    assert.equal(resolveAiAction(superAdmin, { kind: 'deactivate_university', target: 'NOPE' }, store).ok, false);
  });

  test('university activation only when it changes state', () => {
    assert.equal(resolveAiAction(superAdmin, { kind: 'deactivate_university', target: 'aaua' }, store).ok, true);
    assert.equal(resolveAiAction(superAdmin, { kind: 'activate_university', target: 'AAUA' }, store).ok, false);
    assert.equal(resolveAiAction(superAdmin, { kind: 'activate_university', target: 'OFF' }, store).ok, true);
  });
});

describe('executeConfirmedAiAction', () => {
  test('executes via existing services and writes the AI audit entry', () => {
    const { deps, calls, audits } = makeDeps();
    const r = executeConfirmedAiAction(superAdmin, { kind: 'suspend_account', target: 'ada@school.test', reason: 'Cheating' }, store, deps);
    assert.deepEqual(r, { ok: true });
    assert.deepEqual(calls, ['moderate:a1:suspend:Cheating']);
    assert.equal(audits.length, 1);
    assert.equal(audits[0].action, 'ai_action_confirmed');
    assert.match(audits[0].summary, /Ada Student/);
    assert.match(audits[0].summary, /Cheating/);
  });

  test('university toggle goes through the repository method', () => {
    const { deps, calls } = makeDeps();
    assert.equal(executeConfirmedAiAction(superAdmin, { kind: 'activate_university', target: 'OFF' }, store, deps).ok, true);
    assert.deepEqual(calls, ['toggle:s2']);
  });

  test('re-validates at confirmation time and does nothing when state changed', () => {
    const { deps, calls, audits } = makeDeps();
    const changed: AiActionStore = { ...store, accounts: store.accounts.map((a) => (a.id === 'a1' ? { ...a, status: 'suspended' } : a)) };
    const r = executeConfirmedAiAction(superAdmin, { kind: 'suspend_account', target: 'ada@school.test', reason: 'x' }, changed, deps);
    assert.equal(r.ok, false);
    assert.equal(calls.length, 0);
    assert.equal(audits.length, 0);
  });

  test('non-super-admin cannot execute even with a valid proposal', () => {
    const { deps, calls } = makeDeps();
    assert.equal(executeConfirmedAiAction(schoolAdmin, { kind: 'reactivate_account', target: 'sus@school.test' }, store, deps).ok, false);
    assert.equal(calls.length, 0);
  });

  test('service errors and throws are returned, not logged as confirmed', () => {
    const { deps, audits } = makeDeps();
    deps.moderateAccount = () => ({ ok: false, error: 'Denied.' });
    assert.deepEqual(
      executeConfirmedAiAction(superAdmin, { kind: 'suspend_account', target: 'ada@school.test', reason: 'x' }, store, deps),
      { ok: false, error: 'Denied.' }
    );
    deps.toggleSchoolStatus = () => {
      throw new Error('Boom');
    };
    assert.deepEqual(
      executeConfirmedAiAction(superAdmin, { kind: 'activate_university', target: 'OFF' }, store, deps),
      { ok: false, error: 'Boom' }
    );
    assert.equal(audits.length, 0);
  });
});

describe('audit logging and wiring', () => {
  test('logAiActionEvent covers proposed, cancelled and failed', () => {
    const { deps, audits } = makeDeps();
    const r = resolveAiAction(superAdmin, { kind: 'suspend_account', target: 'ada@school.test', reason: 'Cheating' }, store);
    assert.ok(r.ok);
    if (!r.ok) return;
    logAiActionEvent(deps, superAdmin, 'ai_action_proposed', r.action);
    logAiActionEvent(deps, superAdmin, 'ai_action_cancelled', r.action);
    logAiActionEvent(deps, superAdmin, 'ai_action_failed', r.action, 'No access.');
    assert.deepEqual(audits.map((a) => a.action), ['ai_action_proposed', 'ai_action_cancelled', 'ai_action_failed']);
    assert.match(audits[2].summary, /No access\./);
  });

  test('every AI audit action has display metadata', () => {
    for (const k of ['ai_action_proposed', 'ai_action_confirmed', 'ai_action_cancelled', 'ai_action_failed'] as const) {
      assert.ok(AUDIT_ACTION_META[k].label);
    }
  });

  test('system prompt allows proposals only, with confirmation, and no ban kinds', () => {
    const prompt = buildAiChatSystemPrompt('{}');
    assert.match(prompt, /never change platform data yourself/);
    assert.match(prompt, /nothing happens until the Super Administrator presses Confirm/);
    assert.match(prompt, /suspend_account/);
    assert.match(prompt, /never propose bans/);
  });

  test('the tab confirms before executing and re-checks backend access', () => {
    const tab = readFileSync(new URL('../src/features/admin/super-admin/SuperAdminAiTab.tsx', import.meta.url), 'utf8');
    assert.match(tab, /confirmAction/);
    assert.match(tab, /\/api\/ai\/access/);
    // executeConfirmedAiAction is only reachable from confirmAction, never from the reply handler.
    const first = tab.indexOf('executeConfirmedAiAction(');
    const second = tab.indexOf('executeConfirmedAiAction(', first + 1);
    assert.equal(second, -1);
    assert.ok(first > tab.indexOf('const confirmAction'));
  });
});
