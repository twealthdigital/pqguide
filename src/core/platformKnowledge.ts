import {
  ROLE_LABELS,
  ROLE_PERMISSIONS,
  type Permission,
} from './permissions.ts';
import type {
  AccountStatus,
  AppScreen,
  SchoolAdminSectionId,
  SuperAdminSectionId,
  UserRole,
} from './types.ts';

/**
 * Static knowledge about how Pqguide is built, given to the Super Admin AI.
 *
 * It describes STRUCTURE (roles, entities, relationships, features, workflows,
 * where data lives). It contains NO statistics. Current figures come only from
 * the platform snapshot.
 *
 * Every record below is typed against the real unions in `types.ts` and
 * `permissions.ts`, so adding a role, permission, status, screen or console
 * section without describing it here fails the TypeScript check.
 */

const PERMISSION_MEANING: Record<Permission, string> = {
  'pq:read': 'read published past questions',
  'pq:upload_school': 'upload past questions for the assigned school',
  'pq:manage_school': 'manage past questions of the assigned school',
  'pq:upload_any': 'upload past questions for any school',
  'pq:manage_all': 'manage past questions of every school',
  'materials:read': 'read study materials',
  'materials:manage': 'create and manage study materials',
  'docs:scan_submit': 'submit documents through the upload pipeline',
  'docs:read_library': 'browse the document library',
  'docs:review_all': 'review uploaded documents across schools',
  'schools:manage': 'create and manage universities',
  'admins:manage': 'create and manage administrators',
  'accounts:manage': 'moderate accounts',
  'broadcasts:manage': 'send announcements',
  'payments:read': 'view payment verifications',
  'audit:read': 'read the audit log',
  'ai:chat': 'use the conversational AI',
  'dev:reset': 'reset development data',
};

const ACCOUNT_STATUS_MEANING: Record<AccountStatus, string> = {
  active: 'full access for the role',
  restricted: 'read-only access (pq:read, materials:read, docs:read_library only)',
  suspended: 'blocked from using the account',
  banned: 'blocked from using the account',
  revoked: 'access withdrawn',
};

const ROLE_MEANING: Record<UserRole, string> = {
  student: 'uses the student website: reads past questions and materials, takes practice exams, sees own performance',
  school_admin: 'bound to one assigned school; manages that school\'s past questions and uploads; cannot open student or Super Admin screens',
  super_admin: 'full console; the only role allowed to use the conversational AI',
};

const STUDENT_SCREEN_MEANING: Record<AppScreen, string> = {
  home: 'student home',
  past_questions: 'browse and search past questions',
  reader: 'read one past question',
  notifications: 'notifications',
  materials: 'browse study materials',
  about: 'about page',
  services: 'services page',
  help: 'help page',
  support: 'customer support (creates support tickets)',
  material_reader: 'read one study material',
  mock_exam: 'practice exam builder and runner',
  performance: 'saved practice exam scores',
  school_admin: 'School Admin Desk (school admins and Super Admin view only)',
  super_admin: 'Super Admin console (Super Admin only)',
  subscription: 'subscription plans and payment',
};

const SUPER_ADMIN_SECTION_MEANING: Record<SuperAdminSectionId, string> = {
  overview: 'Overview: platform metrics and charts',
  students: 'Students: inspect student accounts and history',
  universities: 'Universities: add and edit schools, toggle active status',
  administrators: 'Administrators: manage school administrators',
  activities: 'Activities: visitors, sign-ins and audited logs',
  actions: 'Actions: warn, restrict, suspend, ban or restore accounts',
  announcements: 'Announcements: header marquee and notifications',
  support_inbox: 'Support Inbox: read and reply to support tickets',
  past_questions: 'Past Questions Manager: upload, edit, publish, unpublish, delete',
  study_materials: 'Study Materials Manager: upload and manage materials',
  document_scanner: 'Upload Documents: upload pipeline for past questions and notes',
  document_review: 'Document Review: verify uploads, duplicates, quality checks',
  document_library: 'Doc Library: browse published uploaded documents',
  payments: 'Payments: verified Paystack and Flutterwave receipts',
  platform_ai: 'Platform AI: this conversational assistant',
  settings: 'UI Edits: live page content settings',
};

const SCHOOL_ADMIN_SECTION_MEANING: Record<SchoolAdminSectionId, string> = {
  overview: 'Overview of the assigned school',
  students: 'Students of the assigned school',
  upload: 'Upload Documents for the assigned school',
  document_library: 'Doc Library',
  catalog: 'Past Questions catalog of the assigned school',
  notices: 'Student Notices',
};

function permissionsFor(role: UserRole): string {
  const list = [...ROLE_PERMISSIONS[role]].map((p) => `${p} (${PERMISSION_MEANING[p]})`);
  return list.join('; ');
}

export function buildPlatformKnowledge(): string {
  const roles = (Object.keys(ROLE_LABELS) as UserRole[])
    .map((r) => `- ${ROLE_LABELS[r]} (${r}): ${ROLE_MEANING[r]}. Permissions: ${permissionsFor(r)}.`)
    .join('\n');

  const statuses = (Object.keys(ACCOUNT_STATUS_MEANING) as AccountStatus[])
    .map((s) => `${s} = ${ACCOUNT_STATUS_MEANING[s]}`)
    .join('; ');

  const studentScreens = (Object.keys(STUDENT_SCREEN_MEANING) as AppScreen[])
    .map((s) => `${s}: ${STUDENT_SCREEN_MEANING[s]}`)
    .join('; ');

  const superSections = (Object.keys(SUPER_ADMIN_SECTION_MEANING) as SuperAdminSectionId[])
    .map((s) => `${s} = ${SUPER_ADMIN_SECTION_MEANING[s]}`)
    .join('\n  ');

  const schoolSections = (Object.keys(SCHOOL_ADMIN_SECTION_MEANING) as SchoolAdminSectionId[])
    .map((s) => `${s} = ${SCHOOL_ADMIN_SECTION_MEANING[s]}`)
    .join('; ');

  return [
    'PLATFORM KNOWLEDGE (how Pqguide is built; contains no statistics)',
    '',
    'Purpose: an academic examination preparation platform. Students read past questions and study materials and take practice exams. Administrators upload and manage academic content. The Super Administrator oversees everything.',
    '',
    'Roles and permissions:',
    roles,
    `Account statuses: ${statuses}.`,
    '',
    'Records and how they relate:',
    '- School: the top-level institution (id, code, name, active flag). Everything academic belongs to one school.',
    '- Account (student, school admin): linked to a School by schoolId or schoolCode; students also have level (100L to 500L), faculty, department and matric number; school admins have one assignedSchoolId.',
    '- Past question (PastQuestionDoc): belongs to a School, and has faculty, department, level, course code and title, academic session (for example 2023/2024), semester, extracted text, a list of questions, optional worked solutions, status (published, draft or review) and a view count.',
    '- Study material: belongs to a School (optionally department and level), has a course code and title, titled sections, and status (published or draft).',
    '- Uploaded document (AcademicDocumentRecord): created by the upload pipeline with school, department, level, course, session, semester, category (past_question, study_material, lecture_note, lab_diagram or reference), file hash for duplicate detection and quality checks. It is published to the student side as either a past question or a study material.',
    '- Payment: a Paystack or Flutterwave receipt linked to a user, for a billing period (monthly, semester or yearly).',
    '- Activity event: sign-up, login, logout, document or material opened, exam completed, payment verified, site visit.',
    '- Support ticket: a message from a student or admin (Question, Missing Paper or Report Issue) with status new, reviewed or resolved.',
    '- Audit log entry: who did what to which record and when, for administrative actions such as account moderation, school changes, past question and material publishing, document review decisions, broadcasts, payments and settings changes.',
    '',
    'Content flow: an administrator uploads a document. The pipeline checks it (duplicates, quality, risk) and either approves it automatically, flags it, or holds it for review. The Super Administrator can approve, reject, request resubmission, publish or delete. Published content appears in the matching student section. Students cannot upload official academic content.',
    '',
    'Student features: past question search and reading, study material reading, practice exams, performance tracking, support, notifications and subscription.',
    '- Practice exams have four modes: OBJ (paper), Theory (paper), True/False and CBT (one question at a time). They are built locally from stored past questions and study materials without any external AI call. Each result has a score out of 100 percent and is saved in the student\'s own browser.',
    '- Subscription tiers exist as free, standard and infinity. Payments are recorded for the standard tier.',
    `- Student-side screens: ${studentScreens}.`,
    '',
    'Super Admin console sections:',
    `  ${superSections}`,
    `School Admin Desk sections: ${schoolSections}.`,
    '',
    'Where data lives: platform records (accounts, schools, past questions, materials, uploads, payments, activity, support tickets, audit log) are kept in the browser local storage of the device that uses the platform. Student and school administrator accounts and sessions are also kept in browser local storage. The server stores only email verification codes and the Super Administrator\'s credentials and sessions. There is no central database of all students or examination results.',
    '',
    'Your abilities and limits:',
    '- You are read-only: you can never change platform data yourself. You may propose one small action at a time (suspend, restrict or restore an account, activate or deactivate a university). It only happens if the Super Administrator presses Confirm, and it is recorded in the audit log. For every other operation, name the console section where it is done.',
    '- You can only see current figures that appear in the PLATFORM SNAPSHOT. Anything not in the snapshot is unavailable to you; never guess it.',
    '- You can explain trends, comparisons and unusual weekly patterns, but only from the calculated analysis in the snapshot. Calculated figures and your own estimates must always be labelled differently, and a prediction is never a recorded result.',
    '- You are for the Super Administrator only. Students and school administrators have no access to you.',
    '- Never describe a feature, screen, rule or relationship that is not written above.',
  ].join('\n');
}

export const PLATFORM_KNOWLEDGE = buildPlatformKnowledge();
