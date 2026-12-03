import { sanitizeIdentifier, sanitizeSingleLine } from './security';
import type { AcademicDocCategory, School, StudentLevel } from './types';

/**
 * ACADEMIC CONTEXT (single source of truth)
 *
 * Every official upload must belong to a real academic context: institution,
 * faculty, department, level and course, plus the academic session for past
 * questions and documents. The platform never invents any of these; a missing
 * or invalid value rejects the upload with a message naming what to fix.
 */

export const ACADEMIC_LEVELS: readonly StudentLevel[] = ['100L', '200L', '300L', '400L', '500L'];

export const ACADEMIC_DOC_CATEGORIES: readonly AcademicDocCategory[] = [
  'past_question',
  'study_material',
  'lecture_note',
  'lab_diagram',
  'reference',
];

export interface AcademicContextInput {
  schoolId?: string | null;
  faculty?: string | null;
  department?: string | null;
  level?: string | null;
  courseCode?: string | null;
  session?: string | null;
  category?: string | null;
}

export interface AcademicContext {
  schoolId: string;
  schoolCode: string;
  faculty: string;
  department: string;
  level: StudentLevel;
  courseCode: string;
  session?: string;
  category?: AcademicDocCategory;
}

export interface AcademicContextOptions {
  schools: ReadonlyArray<Pick<School, 'id' | 'code'>>;
  requireSession?: boolean;
  requireCategory?: boolean;
}

export type AcademicContextResult =
  | { ok: true; context: AcademicContext }
  | { ok: false; problems: string[]; message: string };

export function isValidSession(value: string): boolean {
  const m = /^(\d{4})\/(\d{4})$/.exec(value);
  return Boolean(m && Number(m[2]) === Number(m[1]) + 1);
}

export function normalizeCourseCode(value: unknown): string {
  return sanitizeIdentifier(value, 24).toUpperCase().replace(/\s+/g, ' ').trim();
}

export function isValidCourseCode(code: string): boolean {
  return code.length >= 3 && /[A-Z]/.test(code) && /\d/.test(code);
}

export function validateAcademicContext(
  input: AcademicContextInput,
  options: AcademicContextOptions
): AcademicContextResult {
  const problems: string[] = [];

  const school = options.schools.find((s) => s.id === (input.schoolId ?? ''));
  if (!school) problems.push('a valid university');

  const faculty = sanitizeSingleLine(input.faculty, 120);
  if (!faculty) problems.push('the faculty');

  const department = sanitizeSingleLine(input.department, 120);
  if (!department) problems.push('the department');

  const level = sanitizeIdentifier(input.level, 16).toUpperCase() as StudentLevel;
  if (!ACADEMIC_LEVELS.includes(level)) problems.push('the level (100L to 500L)');

  const courseCode = normalizeCourseCode(input.courseCode);
  if (!isValidCourseCode(courseCode)) problems.push('the course code (for example CSC 301)');

  const session = sanitizeIdentifier(input.session, 20);
  if (options.requireSession && !isValidSession(session)) {
    problems.push('the academic session (for example 2023/2024)');
  }

  const category = input.category as AcademicDocCategory | undefined | null;
  if (options.requireCategory && !(category && ACADEMIC_DOC_CATEGORIES.includes(category))) {
    problems.push('the material category');
  }

  if (problems.length > 0 || !school) {
    return {
      ok: false,
      problems,
      message: `Missing or invalid academic information: ${problems.join(', ')}.`,
    };
  }

  return {
    ok: true,
    context: {
      schoolId: school.id,
      schoolCode: school.code,
      faculty,
      department,
      level,
      courseCode,
      ...(options.requireSession ? { session } : {}),
      ...(options.requireCategory && category ? { category } : {}),
    },
  };
}
