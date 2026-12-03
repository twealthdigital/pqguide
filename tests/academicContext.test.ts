import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import {
  isValidSession,
  validateAcademicContext,
} from '../src/core/academicContext.ts';
import type {
  AuthenticatedUser,
  ManagedAccount,
  PastQuestionDoc,
  StudyMaterial,
} from '../src/core/types.ts';
import { archiveRepository } from '../src/services/archiveRepository.ts';
import { intakeCleanDocument } from '../src/services/intake/documentIntake.ts';

const schools = [{ id: 'sch-aaua', code: 'AAUA' }];
const full = {
  schoolId: 'sch-aaua', faculty: 'Science', department: 'Computer Science',
  level: '300L', courseCode: 'csc  301', session: '2023/2024', category: 'past_question',
};

describe('Step 13: academic context validation', () => {
  test('a complete context is accepted and normalized', () => {
    const r = validateAcademicContext(full, { schools, requireSession: true, requireCategory: true });
    assert.equal(r.ok, true);
    if (r.ok) {
      assert.equal(r.context.courseCode, 'CSC 301');
      assert.equal(r.context.schoolCode, 'AAUA');
      assert.equal(r.context.session, '2023/2024');
      assert.equal(r.context.category, 'past_question');
    }
  });

  test('each missing or invalid field is named', () => {
    const cases: Array<[Partial<typeof full>, string]> = [
      [{ schoolId: 'nope' }, 'university'],
      [{ faculty: '  ' }, 'faculty'],
      [{ department: '' }, 'department'],
      [{ level: '900L' }, 'level'],
      [{ courseCode: '' }, 'course code'],
      [{ courseCode: 'ABC' }, 'course code'],
      [{ session: '' }, 'session'],
      [{ session: '2023/2025' }, 'session'],
      [{ category: 'memes' }, 'category'],
    ];
    for (const [patch, word] of cases) {
      const r = validateAcademicContext({ ...full, ...patch }, { schools, requireSession: true, requireCategory: true });
      assert.equal(r.ok, false, word);
      if (!r.ok) assert.match(r.message, new RegExp(word), word);
    }
  });

  test('all problems are reported together', () => {
    const r = validateAcademicContext({}, { schools, requireSession: true });
    assert.equal(r.ok, false);
    if (!r.ok) assert.ok(r.problems.length >= 5);
  });

  test('session and category are only required when asked', () => {
    const r = validateAcademicContext({ ...full, session: '', category: undefined }, { schools });
    assert.equal(r.ok, true);
  });

  test('session must be consecutive years', () => {
    assert.equal(isValidSession('2023/2024'), true);
    assert.equal(isValidSession('2023/2023'), false);
    assert.equal(isValidSession('23/24'), false);
  });
});

const base = {
  isEmailVerified: true, email: 'x@pqguide.test', fullName: 'Test Admin',
  matricNumber: 'S-1', level: '500L', createdAt: '2026-01-10T10:00:00.000Z',
};
function admin(id: string, over: Partial<AuthenticatedUser> = {}): AuthenticatedUser {
  return {
    ...base, id, role: 'school_admin', status: 'active', department: 'Exams', faculty: 'Senate',
    assignedSchoolId: 'sch-aaua', assignedSchoolCode: 'AAUA', ...over,
  } as AuthenticatedUser;
}
function superAdmin(): AuthenticatedUser {
  return { ...base, id: 'usr-super-ctx', role: 'super_admin', status: 'active', department: 'Control', faculty: 'Central' } as AuthenticatedUser;
}
function register(a: AuthenticatedUser) {
  archiveRepository.syncManagedAccount({
    id: a.id, fullName: a.fullName, email: `${a.id}@pqguide.test`, role: a.role,
    schoolId: a.assignedSchoolId, schoolCode: 'AAUA', status: 'active', isEmailVerified: true,
  } as ManagedAccount);
}
function pq(id: string, over: Partial<PastQuestionDoc> = {}): PastQuestionDoc {
  return {
    id, schoolId: 'sch-aaua', schoolCode: 'AAUA', courseCode: 'CSC 301', courseTitle: 'Operating Systems',
    department: 'Computer Science', faculty: 'Science', level: '300L', session: '2023/2024', year: 2024,
    semester: 'First Semester', sourceType: 'typed_document', originalFileName: 'a.pdf',
    extractedText: 'Q1', questions: ['Q1'], uploadedBy: 'T', uploadedAt: new Date().toISOString(),
    viewsCount: 0, status: 'published', ...over,
  } as PastQuestionDoc;
}
function mat(id: string, over: Partial<StudyMaterial> = {}): StudyMaterial {
  return {
    id, schoolId: 'sch-aaua', faculty: 'Science', department: 'Computer Science', courseCode: 'CSC 301',
    courseTitle: 'Operating Systems', level: '300L', title: 'Scheduling', summary: 's', readMinutes: 3,
    sections: [], status: 'published', ...over,
  } as StudyMaterial;
}

describe('Step 13: uploads without academic context are rejected, never invented', () => {
  const a = admin('usr-sadmin-ctx');
  register(a);
  const docs = () => archiveRepository.getSnapshot().documents.length;
  const mats = () => archiveRepository.getSnapshot().materials.length;

  test('past question missing faculty / department / session / level / course', () => {
    const before = docs();
    for (const [i, patch] of ([
      { faculty: '' }, { department: '' }, { session: '' }, { level: 'x' as never }, { courseCode: '' },
    ] as Partial<PastQuestionDoc>[]).entries()) {
      assert.throws(() => archiveRepository.addDocument(a, pq(`pq-bad-${i}`, patch)), /academic information/);
    }
    assert.equal(docs(), before);
  });

  test('a stored past question keeps the real context and no placeholder text', () => {
    const created = archiveRepository.addDocument(a, pq('pq-ctx-ok'));
    assert.equal(created.faculty, 'Science');
    assert.equal(created.department, 'Computer Science');
    assert.equal(created.session, '2023/2024');
    const json = JSON.stringify(created);
    assert.doesNotMatch(json, /General Studies|Academic Affairs|CSC 101/);
  });

  test('study material missing faculty / department / unknown school is rejected', () => {
    const before = mats();
    const s = superAdmin();
    for (const [i, patch] of ([
      { faculty: '' }, { department: '' }, { schoolId: 'sch-missing' }, { courseCode: '' },
    ] as Partial<StudyMaterial>[]).entries()) {
      assert.throws(() => archiveRepository.addMaterial(s, mat(`mat-bad-${i}`, patch)), /academic information/);
    }
    assert.equal(mats(), before);
  });

  test('editing a study material cannot blank its faculty or department', () => {
    const s = superAdmin();
    const created = archiveRepository.addMaterial(s, mat('mat-edit-ctx'));
    const updated = archiveRepository.updateMaterial(s, created.id, { faculty: '', department: '  ' });
    assert.equal(updated.faculty, 'Science');
    assert.equal(updated.department, 'Computer Science');
  });

  async function payload(actor: AuthenticatedUser, over: Record<string, unknown> = {}, id = 'adoc-ctx') {
    const intake = await intakeCleanDocument({ name: 'n.txt', type: 'text/plain' }, new TextEncoder().encode(`notes ${id}`), id);
    assert.equal(intake.ok, true);
    if (!intake.ok) throw new Error('intake');
    const r = intake.result;
    return {
      id, title: 'Notes', courseCode: 'CSC 301', courseTitle: 'OS', level: '300L', schoolId: 'sch-aaua',
      session: '2023/2024', semester: 'First Semester', category: 'lecture_note',
      originalFileName: r.fileName, mimeType: r.mimeType, detectedFormat: r.detectedFormat,
      fileSizeBytes: r.fileSizeBytes, sha256: r.sha256, originalFileRef: r.originalStorageRef,
      pageCount: r.pageCount, extractedText: r.extractedText, summary: '', headings: [],
      decision: 'auto_approved', riskLevel: 'low', ...over,
    } as never;
  }

  test('academic document: school admin profile supplies faculty and department', async () => {
    const rec = archiveRepository.submitAcademicDocument(a, await payload(a, {}, 'adoc-ctx-1'));
    assert.equal(rec.department, 'Exams');
    assert.equal(rec.faculty, 'Senate');
    assert.equal(rec.schoolId, 'sch-aaua');
    assert.equal(rec.category, 'lecture_note');
  });

  test('academic document: explicit faculty and department win over the profile', async () => {
    const rec = archiveRepository.submitAcademicDocument(
      a, await payload(a, { faculty: 'Science', department: 'Physics' }, 'adoc-ctx-2')
    );
    assert.equal(rec.department, 'Physics');
    assert.equal(rec.faculty, 'Science');
  });

  test('academic document: no faculty or department anywhere is rejected', async () => {
    const bare = admin('usr-sadmin-bare', { department: '', faculty: '' });
    register(bare);
    const before = archiveRepository.getSnapshot().academicDocuments.length;
    assert.throws(
      () => archiveRepository.submitAcademicDocument(bare, awaitFree()),
      /faculty|department/
    );
    assert.equal(archiveRepository.getSnapshot().academicDocuments.length, before);
  });

  test('academic document: invalid session / category / course code are rejected', async () => {
    for (const [i, bad] of ([
      { session: '2023' }, { category: 'memes' }, { courseCode: '' },
    ] as Record<string, unknown>[]).entries()) {
      await assert.rejects(async () =>
        archiveRepository.submitAcademicDocument(a, await payload(a, bad, `adoc-ctx-bad-${i}`))
      , /academic information/);
    }
  });

  function awaitFree() {
    return {
      id: 'adoc-bare', title: 'N', courseCode: 'CSC 301', courseTitle: 'OS', level: '300L', schoolId: 'sch-aaua',
      session: '2023/2024', semester: 'First Semester', category: 'lecture_note', originalFileName: 'n.txt',
      mimeType: 'text/plain', detectedFormat: 'txt', fileSizeBytes: 5, sha256: 'a'.repeat(64), pageCount: 1,
      extractedText: 'x', summary: '', headings: [], decision: 'auto_approved', riskLevel: 'low',
    } as never;
  }
});
