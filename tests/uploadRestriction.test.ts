import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { describe } from 'node:test';
import {
  STUDENT_UPLOAD_DENIED_MESSAGE,
  checkOfficialUploadAuthority,
} from '../src/core/uploadPolicy.ts';
import type {
  AuthenticatedUser,
  ManagedAccount,
  PastQuestionDoc,
  StudyMaterial,
} from '../src/core/types.ts';
import { archiveRepository } from '../src/services/archiveRepository.ts';

const base = {
  isEmailVerified: true,
  email: 'x@pqguide.test',
  fullName: 'Test User',
  matricNumber: 'M-1',
  department: 'Computer Science',
  faculty: 'Science',
  level: '300L',
  createdAt: '2026-01-10T10:00:00.000Z',
};

function student(over: Partial<AuthenticatedUser> = {}): AuthenticatedUser {
  return {
    ...base, id: 'usr-student-u', role: 'student', status: 'active',
    assignedSchoolId: 'sch-aaua', assignedSchoolCode: 'AAUA', ...over,
  } as AuthenticatedUser;
}
function schoolAdmin(over: Partial<AuthenticatedUser> = {}): AuthenticatedUser {
  return {
    ...base, id: 'usr-sadmin-u', role: 'school_admin', status: 'active',
    assignedSchoolId: 'sch-aaua', assignedSchoolCode: 'AAUA', ...over,
  } as AuthenticatedUser;
}
function superAdmin(over: Partial<AuthenticatedUser> = {}): AuthenticatedUser {
  return { ...base, id: 'usr-super-u', role: 'super_admin', status: 'active', ...over } as AuthenticatedUser;
}
function stored(a: AuthenticatedUser, over: Partial<ManagedAccount> = {}): ManagedAccount {
  return {
    id: a.id, fullName: a.fullName, email: `${a.id}@pqguide.test`, role: a.role,
    schoolId: a.assignedSchoolId, schoolCode: a.assignedSchoolCode ?? 'AAUA',
    status: a.status, isEmailVerified: true, ...over,
  } as ManagedAccount;
}

const KINDS = ['past_question', 'study_material', 'academic_document'] as const;

describe('Step 12: upload policy', () => {
  test('students are denied for every kind of official upload', () => {
    for (const kind of KINDS) {
      const v = checkOfficialUploadAuthority(student(), kind);
      assert.deepEqual(v, { ok: false, reason: STUDENT_UPLOAD_DENIED_MESSAGE });
    }
  });

  test('a student object claiming admin permissions is still a student', () => {
    const forged = { ...student(), permissions: ['pq:upload_any', 'docs:scan_submit'] } as AuthenticatedUser;
    assert.equal(checkOfficialUploadAuthority(forged, 'academic_document').ok, false);
  });

  test('a student account presenting a school_admin object is denied by the stored record', () => {
    const s = student();
    const forged = schoolAdmin({ id: s.id });
    const v = checkOfficialUploadAuthority(forged, 'academic_document', [stored(s)]);
    assert.deepEqual(v, { ok: false, reason: STUDENT_UPLOAD_DENIED_MESSAGE });
  });

  test('a school admin object whose stored role differs is denied', () => {
    const a = schoolAdmin();
    const v = checkOfficialUploadAuthority(a, 'academic_document', [stored(a, { role: 'super_admin' })]);
    assert.equal(v.ok, false);
  });

  test('stored suspended / restricted admin is denied', () => {
    const a = schoolAdmin();
    for (const status of ['suspended', 'restricted'] as const) {
      assert.equal(
        checkOfficialUploadAuthority(a, 'academic_document', [stored(a, { status })]).ok,
        false,
        status
      );
    }
  });

  test('school admin with a different stored school is denied', () => {
    const a = schoolAdmin();
    assert.equal(
      checkOfficialUploadAuthority(a, 'academic_document', [stored(a, { schoolId: 'sch-other' })]).ok,
      false
    );
  });

  test('school admin without an assigned school is denied', () => {
    assert.equal(
      checkOfficialUploadAuthority(schoolAdmin({ assignedSchoolId: undefined }), 'academic_document').ok,
      false
    );
  });

  test('inactive, restricted, unverified and missing actors are denied', () => {
    assert.equal(checkOfficialUploadAuthority(null, 'past_question').ok, false);
    assert.equal(checkOfficialUploadAuthority(undefined, 'past_question').ok, false);
    assert.equal(checkOfficialUploadAuthority(schoolAdmin({ status: 'suspended' }), 'past_question').ok, false);
    assert.equal(checkOfficialUploadAuthority(schoolAdmin({ status: 'restricted' }), 'past_question').ok, false);
    assert.equal(checkOfficialUploadAuthority(schoolAdmin({ isEmailVerified: false }), 'past_question').ok, false);
  });

  test('school admin: past questions and documents yes, study materials no (super admin only)', () => {
    const a = schoolAdmin();
    assert.equal(checkOfficialUploadAuthority(a, 'past_question').ok, true);
    assert.equal(checkOfficialUploadAuthority(a, 'academic_document').ok, true);
    assert.equal(checkOfficialUploadAuthority(a, 'study_material').ok, false);
  });

  test('super admin may upload every kind', () => {
    for (const kind of KINDS) {
      assert.equal(checkOfficialUploadAuthority(superAdmin(), kind).ok, true, kind);
    }
  });
});

function pastQuestion(id: string, schoolId = 'sch-aaua'): PastQuestionDoc {
  return {
    id, schoolId, schoolCode: 'AAUA', courseCode: 'CSC 301', courseTitle: 'Operating Systems',
    department: 'Computer Science', faculty: 'Science', level: '300L', session: '2024/2025', year: 2025,
    semester: 'First Semester', sourceType: 'typed_document', originalFileName: 'csc301.pdf',
    extractedText: 'Question one', questions: ['Question one'], uploadedBy: 'Test', uploadedAt: new Date().toISOString(),
    viewsCount: 0, status: 'published',
  } as PastQuestionDoc;
}
function material(id: string): StudyMaterial {
  return {
    id, schoolId: 'sch-aaua', faculty: 'Science', department: 'Computer Science', courseCode: 'CSC 301', courseTitle: 'Operating Systems', level: '300L',
    title: 'Scheduling notes', summary: 'Notes', readMinutes: 3, sections: [], status: 'published',
  } as StudyMaterial;
}

describe('Step 12: repository write paths refuse students', () => {
  const stu = student({ id: 'usr-student-repo' });
  archiveRepository.syncManagedAccount(stored(stu));

  test('addDocument', () => {
    const before = archiveRepository.getSnapshot().documents.length;
    assert.throws(() => archiveRepository.addDocument(stu, pastQuestion('pq-stu-1')), {
      message: STUDENT_UPLOAD_DENIED_MESSAGE,
    });
    assert.equal(archiveRepository.getSnapshot().documents.length, before);
  });

  test('addMaterial', () => {
    const before = archiveRepository.getSnapshot().materials.length;
    assert.throws(() => archiveRepository.addMaterial(stu, material('mat-stu-1')), {
      message: STUDENT_UPLOAD_DENIED_MESSAGE,
    });
    assert.equal(archiveRepository.getSnapshot().materials.length, before);
  });

  test('submitAcademicDocument and reportUploadFailure', () => {
    const before = archiveRepository.getSnapshot().academicDocuments.length;
    assert.throws(() => archiveRepository.submitAcademicDocument(stu, {} as never), {
      message: STUDENT_UPLOAD_DENIED_MESSAGE,
    });
    assert.throws(
      () => archiveRepository.reportUploadFailure(stu, { fileName: 'a.pdf', reason: 'x' }),
      { message: STUDENT_UPLOAD_DENIED_MESSAGE }
    );
    assert.equal(archiveRepository.getSnapshot().academicDocuments.length, before);
  });

  test('a forged school_admin object using the student account id is refused everywhere', () => {
    const forged = schoolAdmin({ id: stu.id });
    assert.throws(() => archiveRepository.addDocument(forged, pastQuestion('pq-forged')), {
      message: STUDENT_UPLOAD_DENIED_MESSAGE,
    });
    assert.throws(() => archiveRepository.submitAcademicDocument(forged, {} as never), {
      message: STUDENT_UPLOAD_DENIED_MESSAGE,
    });
  });

  test('not signed in is refused', () => {
    assert.throws(() => archiveRepository.addDocument(null, pastQuestion('pq-anon')));
    assert.throws(() => archiveRepository.addMaterial(undefined, material('mat-anon')));
  });
});

describe('Step 12: authorized administrators still upload', () => {
  test('school admin can add a past question for their own school', () => {
    const a = schoolAdmin({ id: 'usr-sadmin-repo' });
    archiveRepository.syncManagedAccount(stored(a));
    const created = archiveRepository.addDocument(a, pastQuestion('pq-sadmin-ok'));
    assert.equal(created.schoolId, 'sch-aaua');
  });

  test('school admin cannot upload for another school', () => {
    const a = schoolAdmin({ id: 'usr-sadmin-repo2' });
    archiveRepository.syncManagedAccount(stored(a));
    assert.throws(() => archiveRepository.addDocument(a, pastQuestion('pq-other', 'sch-other')));
  });

  test('super admin can add a study material', () => {
    const created = archiveRepository.addMaterial(superAdmin(), material('mat-super-ok'));
    assert.equal(created.id, 'mat-super-ok');
  });

  test('suspended school admin (by stored record) is refused', () => {
    const a = schoolAdmin({ id: 'usr-sadmin-suspended' });
    archiveRepository.syncManagedAccount(stored(a, { status: 'suspended' }));
    assert.throws(() => archiveRepository.addDocument(a, pastQuestion('pq-susp')));
  });
});

describe('Step 12: no student-facing upload control exists', () => {
  const SRC = path.resolve(import.meta.dirname, '../src');
  const ALLOWED = new Set([
    'screens/DocumentUploadScreen.tsx',
    'features/admin/super-admin/PastQuestionsManagerTab.tsx',
    'features/admin/super-admin/StudyMaterialsManagerTab.tsx',
  ]);
  function walk(dir: string, out: string[] = []): string[] {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, out);
      else if (e.name.endsWith('.tsx')) out.push(full);
    }
    return out;
  }
  test('file inputs exist only in administrator screens', () => {
    const offenders = walk(SRC)
      .filter((f) => /type=["']file["']|showOpenFilePicker/.test(fs.readFileSync(f, 'utf8')))
      .map((f) => path.relative(SRC, f).split(path.sep).join('/'))
      .filter((rel) => !ALLOWED.has(rel));
    assert.deepEqual(offenders, []);
  });
});
