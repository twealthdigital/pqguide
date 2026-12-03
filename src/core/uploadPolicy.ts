import { hasPermission, isActiveAccount, type Permission } from './permissions';
import type { AuthenticatedUser, ManagedAccount } from './types';

/**
 * OFFICIAL ACADEMIC UPLOAD POLICY (single source of truth)
 *
 * Only active School Administrators (for their assigned school) and Super
 * Administrators may add official past questions, study materials or academic
 * documents to the platform's academic content library. Students never can.
 *
 * Every write path that stores official academic content must call
 * `checkOfficialUploadAuthority` before storing or changing anything.
 */

export type OfficialUploadKind = 'past_question' | 'study_material' | 'academic_document';

export const STUDENT_UPLOAD_DENIED_MESSAGE =
  'Students cannot upload official past questions or academic materials. Only School Admin or Super Admin accounts can upload them.';

const ANY_OF: Readonly<Record<OfficialUploadKind, readonly Permission[]>> = {
  past_question: ['pq:manage_all', 'pq:upload_school'],
  study_material: ['materials:manage'],
  academic_document: ['docs:scan_submit'],
};

type StoredAccount = Pick<ManagedAccount, 'id' | 'role' | 'status' | 'schoolId'>;

export type UploadAuthority = { ok: true } | { ok: false; reason: string };

export function checkOfficialUploadAuthority(
  actor: AuthenticatedUser | null | undefined,
  kind: OfficialUploadKind,
  storedAccounts: ReadonlyArray<StoredAccount> = []
): UploadAuthority {
  if (!actor) return { ok: false, reason: 'Authentication required to upload academic content.' };

  // A student is denied outright, whatever permissions or status the object claims.
  if (actor.role === 'student') return { ok: false, reason: STUDENT_UPLOAD_DENIED_MESSAGE };

  if (actor.role !== 'school_admin' && actor.role !== 'super_admin') {
    return { ok: false, reason: 'Your account is not allowed to upload academic content.' };
  }

  if (!isActiveAccount(actor) || actor.status !== 'active') {
    return { ok: false, reason: 'Only active administrator accounts can upload academic content.' };
  }

  // The stored account record is authoritative. A caller cannot upgrade a
  // student account by presenting an object that claims an admin role.
  const stored = storedAccounts.find((a) => a.id === actor.id);
  if (stored) {
    if (stored.role === 'student') return { ok: false, reason: STUDENT_UPLOAD_DENIED_MESSAGE };
    if (stored.role !== actor.role) {
      return { ok: false, reason: 'Account role does not match the registered account.' };
    }
    if (stored.status !== 'active') {
      return { ok: false, reason: 'Only active administrator accounts can upload academic content.' };
    }
    if (
      actor.role === 'school_admin' &&
      stored.schoolId &&
      stored.schoolId !== actor.assignedSchoolId
    ) {
      return { ok: false, reason: 'Assigned university does not match the registered account.' };
    }
  }

  if (actor.role === 'school_admin' && !actor.assignedSchoolId) {
    return { ok: false, reason: 'No university assigned to this administrator account.' };
  }

  if (!ANY_OF[kind].some((p) => hasPermission(actor, p))) {
    return { ok: false, reason: 'Your account does not have permission to upload this content.' };
  }

  return { ok: true };
}
