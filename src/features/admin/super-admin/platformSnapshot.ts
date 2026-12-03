import type { AppStoreState } from '../../../services/archiveRepository';
import { ensureMaterialKnowledge } from '../../../services/intelligence/materialKnowledge';
import { buildPlatformAnalysis, type PlatformAnalysis } from './platformAnalysis';

/**
 * Deterministic platform snapshot for the Super Admin AI.
 *
 * Every number here is computed in code from the platform store, never by the
 * model. The model may only restate and compare these figures.
 *
 * IMPORTANT LIMIT: the platform store lives in the browser's local storage, not
 * in a central database. The snapshot therefore describes the data held in the
 * Super Admin's own browser, and `dataScope` and `unavailable` say so explicitly.
 */

export const INSUFFICIENT_PAST_QUESTION_THRESHOLD = 3;
const RECENT_DAYS = 30;
const MAX_LIST = 15;

export interface PlatformSnapshot {
  generatedAt: string;
  dataScope: { source: string; limitation: string };
  definitions: Record<string, string>;
  totals: {
    schools: number;
    activeSchools: number;
    students: number;
    schoolAdministrators: number;
    studentsByStatus: Record<string, number>;
    studentsByLevel: Record<string, number>;
    newStudentsLast30Days: number;
    studentsActiveLast30Days: number;
    pastQuestionsPublished: number;
    pastQuestionsDraftOrReview: number;
    studyMaterialsPublished: number;
    scannedDocumentsTotal: number;
    totalVisits: number;
    uniqueVisitors: number;
  };
  perSchool: Array<{
    school: string;
    students: number;
    studentsActiveLast30Days: number;
    pastQuestions: number;
    studyMaterials: number;
    scannedDocuments: number;
  }>;
  courses: {
    totalDistinct: number;
    byPastQuestionCount: Array<{ course: string; school: string; pastQuestions: number; sessions: number }>;
    withInsufficientPastQuestions: Array<{ course: string; school: string; pastQuestions: number }>;
    withoutStudyMaterials: Array<{ course: string; school: string }>;
  };
  /** What the platform has read and understood from published study materials. */
  materialUnderstanding: {
    materialsAnalysed: number;
    materialsUnreadable: number;
    topicsIdentified: number;
    definitionsFound: number;
    formulasFound: number;
    unreadableMaterials: Array<{ title: string; course: string }>;
  };
  departmentsWithIncompleteResources: Array<{
    school: string;
    department: string;
    students: number;
    pastQuestions: number;
    studyMaterials: number;
  }>;
  recentUploads: Array<{
    kind: 'past_question' | 'study_material' | 'scanned_document';
    title: string;
    course: string;
    school: string;
    uploadedAt: string;
  }>;
  payments: {
    verifiedCount: number;
    verifiedTotalNaira: number;
    pendingCount: number;
    failedCount: number;
    verifiedLast30Days: number;
  };
  activityLast30Days: Record<string, number>;
  support: {
    byStatus: Record<string, number>;
    byKind: Record<string, number>;
  };
  moderation: { restricted: number; suspended: number; banned: number; revoked: number };
  adminActionsLast30Days: Record<string, number>;
  analysis: PlatformAnalysis;
  unavailable: string[];
}

function inc(map: Record<string, number>, key: string, by = 1) {
  map[key] = (map[key] ?? 0) + by;
}

function ts(value: string | undefined): number {
  if (!value) return NaN;
  return Date.parse(value);
}

function topN<T>(items: T[], cmp: (a: T, b: T) => number): T[] {
  return [...items].sort(cmp).slice(0, MAX_LIST);
}

export function buildPlatformSnapshot(
  store: AppStoreState,
  now: Date = new Date()
): PlatformSnapshot {
  const cutoff = now.getTime() - RECENT_DAYS * 24 * 60 * 60 * 1000;
  const recent = (value: string | undefined) => {
    const t = ts(value);
    return Number.isFinite(t) && t >= cutoff;
  };

  const schoolName = (id?: string, code?: string): string => {
    const s = store.schools.find((x) => (id && x.id === id) || (code && x.code === code));
    return s?.shortName || s?.name || code || id || 'Unassigned';
  };

  const students = store.accounts.filter((a) => a.role === 'student');
  const schoolAdmins = store.accounts.filter((a) => a.role === 'school_admin');
  const published = store.documents.filter((d) => d.status === 'published');
  const publishedMaterials = store.materials.filter((m) => (m.status ?? 'published') === 'published');

  const studentsByStatus: Record<string, number> = {};
  const studentsByLevel: Record<string, number> = {};
  for (const s of students) {
    inc(studentsByStatus, s.status);
    inc(studentsByLevel, s.level ?? 'unspecified');
  }

  const moderation = { restricted: 0, suspended: 0, banned: 0, revoked: 0 };
  for (const a of store.accounts) {
    if (a.status in moderation) moderation[a.status as keyof typeof moderation] += 1;
  }

  const perSchool = store.schools.map((school) => {
    const own = students.filter((s) => s.schoolId === school.id || s.schoolCode === school.code);
    return {
      school: school.shortName || school.name,
      students: own.length,
      studentsActiveLast30Days: own.filter((s) => recent(s.lastActiveAt)).length,
      pastQuestions: published.filter((d) => d.schoolId === school.id || d.schoolCode === school.code).length,
      studyMaterials: publishedMaterials.filter(
        (m) => m.schoolId === school.id || m.schoolCode === school.code
      ).length,
      scannedDocuments: store.academicDocuments.filter(
        (d) => d.schoolId === school.id || d.schoolCode === school.code
      ).length,
    };
  });

  // Courses, keyed by school + course code.
  type CourseAgg = { course: string; school: string; pastQuestions: number; sessions: Set<string>; materials: number };
  const courseMap = new Map<string, CourseAgg>();
  const courseKey = (school: string, code: string) => `${school}::${code.trim().toUpperCase()}`;
  const touch = (school: string, code: string, title: string): CourseAgg => {
    const key = courseKey(school, code);
    let agg = courseMap.get(key);
    if (!agg) {
      agg = {
        course: `${code.trim().toUpperCase()}${title ? ` ${title}` : ''}`.trim(),
        school,
        pastQuestions: 0,
        sessions: new Set(),
        materials: 0,
      };
      courseMap.set(key, agg);
    }
    return agg;
  };
  for (const d of published) {
    const agg = touch(schoolName(d.schoolId, d.schoolCode), d.courseCode, d.courseTitle);
    agg.pastQuestions += 1;
    if (d.session) agg.sessions.add(d.session);
  }
  for (const m of publishedMaterials) {
    touch(schoolName(m.schoolId, m.schoolCode), m.courseCode, m.courseTitle).materials += 1;
  }
  const courses = [...courseMap.values()];

  // Departments that have students but thin resources.
  const deptMap = new Map<
    string,
    { school: string; department: string; students: number; pastQuestions: number; studyMaterials: number }
  >();
  const deptKey = (school: string, dept: string) => `${school}::${dept.trim().toLowerCase()}`;
  const deptTouch = (school: string, dept: string) => {
    const key = deptKey(school, dept);
    let agg = deptMap.get(key);
    if (!agg) {
      agg = { school, department: dept.trim(), students: 0, pastQuestions: 0, studyMaterials: 0 };
      deptMap.set(key, agg);
    }
    return agg;
  };
  for (const s of students) {
    if (s.department) deptTouch(schoolName(s.schoolId, s.schoolCode), s.department).students += 1;
  }
  for (const d of published) {
    if (d.department) deptTouch(schoolName(d.schoolId, d.schoolCode), d.department).pastQuestions += 1;
  }
  for (const m of publishedMaterials) {
    if (m.department) deptTouch(schoolName(m.schoolId, m.schoolCode), m.department).studyMaterials += 1;
  }

  const recentUploads = [
    ...store.documents.map((d) => ({
      kind: 'past_question' as const,
      title: `${d.courseCode} ${d.session}`.trim(),
      course: d.courseCode,
      school: schoolName(d.schoolId, d.schoolCode),
      uploadedAt: d.uploadedAt,
    })),
    ...store.materials.map((m) => ({
      kind: 'study_material' as const,
      title: m.title,
      course: m.courseCode,
      school: schoolName(m.schoolId, m.schoolCode),
      uploadedAt: m.uploadedAt ?? '',
    })),
    ...store.academicDocuments.map((d) => ({
      kind: 'scanned_document' as const,
      title: d.title,
      course: d.courseCode,
      school: schoolName(d.schoolId, d.schoolCode),
      uploadedAt: d.submittedAt,
    })),
  ]
    .filter((u) => Number.isFinite(ts(u.uploadedAt)))
    .sort((a, b) => ts(b.uploadedAt) - ts(a.uploadedAt))
    .slice(0, MAX_LIST);

  const verified = store.payments.filter((p) => p.status === 'verified_auto');
  const activityLast30Days: Record<string, number> = {};
  for (const e of store.userActivities) {
    if (recent(e.timestamp)) inc(activityLast30Days, e.type);
  }
  const adminActionsLast30Days: Record<string, number> = {};
  for (const e of store.auditLogs) {
    if (recent(e.timestamp)) inc(adminActionsLast30Days, e.action);
  }
  const supportByStatus: Record<string, number> = {};
  const supportByKind: Record<string, number> = {};
  for (const t of store.supportTickets) {
    inc(supportByStatus, t.status);
    inc(supportByKind, t.kind);
  }

  return {
    generatedAt: now.toISOString(),
    dataScope: {
      source: 'Data held in the Super Admin browser platform store, computed by code.',
      limitation:
        'This is not a central database. It covers only records present in this browser and may not include every student or device.',
    },
    definitions: {
      activeStudent: `A student whose last-active time is within the last ${RECENT_DAYS} days.`,
      insufficientPastQuestions: `A course with fewer than ${INSUFFICIENT_PAST_QUESTION_THRESHOLD} published past-question documents.`,
      incompleteDepartment: 'A department with students but no published past questions or no study materials.',
    },
    totals: {
      schools: store.schools.length,
      activeSchools: store.schools.filter((s) => s.isActive).length,
      students: students.length,
      schoolAdministrators: schoolAdmins.length,
      studentsByStatus,
      studentsByLevel,
      newStudentsLast30Days: students.filter((s) => recent(s.createdAt)).length,
      studentsActiveLast30Days: students.filter((s) => recent(s.lastActiveAt)).length,
      pastQuestionsPublished: published.length,
      pastQuestionsDraftOrReview: store.documents.length - published.length,
      studyMaterialsPublished: publishedMaterials.length,
      scannedDocumentsTotal: store.academicDocuments.length,
      totalVisits: store.telemetry.totalVisits,
      uniqueVisitors: store.telemetry.uniqueVisitorIds.length,
    },
    perSchool: topN(perSchool, (a, b) => b.studentsActiveLast30Days - a.studentsActiveLast30Days || b.students - a.students),
    courses: {
      totalDistinct: courses.length,
      byPastQuestionCount: topN(courses, (a, b) => b.pastQuestions - a.pastQuestions).map((c) => ({
        course: c.course,
        school: c.school,
        pastQuestions: c.pastQuestions,
        sessions: c.sessions.size,
      })),
      withInsufficientPastQuestions: topN(
        courses.filter((c) => c.pastQuestions < INSUFFICIENT_PAST_QUESTION_THRESHOLD),
        (a, b) => a.pastQuestions - b.pastQuestions
      ).map((c) => ({ course: c.course, school: c.school, pastQuestions: c.pastQuestions })),
      withoutStudyMaterials: courses
        .filter((c) => c.materials === 0)
        .slice(0, MAX_LIST)
        .map((c) => ({ course: c.course, school: c.school })),
    },
    materialUnderstanding: (() => {
      const ks = publishedMaterials.map((m) => ({ m, k: m.knowledge ?? ensureMaterialKnowledge(m) }));
      const readable = ks.filter((x) => x.k.readable);
      return {
        materialsAnalysed: readable.length,
        materialsUnreadable: ks.length - readable.length,
        topicsIdentified: readable.reduce((n, x) => n + x.k.topics.length, 0),
        definitionsFound: readable.reduce((n, x) => n + x.k.definitions.length, 0),
        formulasFound: readable.reduce((n, x) => n + x.k.formulas.length, 0),
        unreadableMaterials: ks
          .filter((x) => !x.k.readable)
          .slice(0, MAX_LIST)
          .map((x) => ({ title: x.m.title, course: x.m.courseCode })),
      };
    })(),
    departmentsWithIncompleteResources: topN(
      [...deptMap.values()].filter((d) => d.students > 0 && (d.pastQuestions === 0 || d.studyMaterials === 0)),
      (a, b) => b.students - a.students
    ),
    recentUploads,
    payments: {
      verifiedCount: verified.length,
      verifiedTotalNaira: verified.reduce((sum, p) => sum + p.amountNaira, 0),
      pendingCount: store.payments.filter((p) => p.status === 'pending').length,
      failedCount: store.payments.filter((p) => p.status === 'failed').length,
      verifiedLast30Days: verified.filter((p) => recent(p.verifiedAt ?? p.createdAt)).length,
    },
    activityLast30Days,
    support: { byStatus: supportByStatus, byKind: supportByKind },
    moderation,
    adminActionsLast30Days,
    analysis: buildPlatformAnalysis(store, now),
    unavailable: [
      'Examination scores, average scores per examination and examination participation per course: exam results are saved only in each student\'s own browser, so they are not available here.',
      'Examinations generated per month: generated examinations are not recorded on the platform.',
      'Details of problems students experience: only support ticket counts by status and kind are included, not message text.',
      'Unusual-pattern detection on examination performance: needs examination results that are not available here.',
      'Data from other devices or browsers.',
    ],
  };
}
