import type { AuthenticatedUser, PastQuestionDoc, StudyMaterial } from './types';

/**
 * CONTENT VISIBILITY (single source of truth)
 *
 * A student only sees official academic content that belongs to their own
 * institution, department and level. Content from another university or
 * another department never mixes into a student's lists, search, practice
 * exams or direct links. Administrators are not restricted by this module;
 * they are governed by the upload and management permissions.
 *
 * Rules, applied to every student-facing item:
 *  - School: the item's school must equal the student's school. An item with
 *    no school is never shown to students.
 *  - Department: must match the student's department (case, spacing and
 *    "Department of" wording are ignored). An item that names no department
 *    is school-wide and is shown to every department of that school.
 *  - Level: must equal the student's level. A student whose level or
 *    department is not recorded is not restricted on that field.
 *
 * The platform has no course registration records yet, so registered courses
 * are not part of the rule; visibility is by school, department and level.
 */

export interface StudentContentScope {
  schoolId: string;
  department?: string;
  level?: string;
}

export function normalizeDepartment(value: unknown): string {
  return String(value ?? '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/\b(department|dept)\b\.?\s*(of|for)?\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

interface ScopedItem {
  schoolId?: string;
  department?: string;
  level?: string;
}

export function isVisibleToScope(item: ScopedItem, scope: StudentContentScope): boolean {
  if (!item.schoolId || item.schoolId !== scope.schoolId) return false;

  const studentDept = normalizeDepartment(scope.department);
  const itemDept = normalizeDepartment(item.department);
  if (studentDept && itemDept && studentDept !== itemDept) return false;

  const studentLevel = (scope.level ?? '').trim().toUpperCase();
  const itemLevel = (item.level ?? '').trim().toUpperCase();
  if (studentLevel && itemLevel && studentLevel !== itemLevel) return false;

  return true;
}

/**
 * The scope for a signed-in user, or null when no restriction applies
 * (administrators and signed-out screens). Only real student accounts are
 * scoped; a Super Admin previewing the student view is not.
 */
export function studentScopeFor(
  user: Pick<AuthenticatedUser, 'role' | 'assignedSchoolId' | 'department' | 'level'> | null | undefined,
  fallbackSchoolId?: string
): StudentContentScope | null {
  if (!user || user.role !== 'student') return null;
  const schoolId = user.assignedSchoolId || fallbackSchoolId;
  if (!schoolId) return null;
  return { schoolId, department: user.department, level: user.level };
}

export function filterVisibleDocuments(
  docs: readonly PastQuestionDoc[],
  scope: StudentContentScope | null
): PastQuestionDoc[] {
  return scope ? docs.filter((d) => isVisibleToScope(d, scope)) : [...docs];
}

export function filterVisibleMaterials(
  materials: readonly StudyMaterial[],
  scope: StudentContentScope | null
): StudyMaterial[] {
  return scope ? materials.filter((m) => isVisibleToScope(m, scope)) : [...materials];
}
