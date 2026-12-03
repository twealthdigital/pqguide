import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import type { AuthenticatedUser, ManagedAccount } from '../src/core/types.ts';
import { archiveRepository } from '../src/services/archiveRepository.ts';
import { intakeCleanDocument } from '../src/services/intake/documentIntake.ts';

const base = {
  isEmailVerified: true, email: 'x@pqguide.test', fullName: 'Test Admin',
  matricNumber: 'S-1', level: '500L', createdAt: '2026-01-10T10:00:00.000Z',
  department: 'Computer Science', faculty: 'Science',
};
const schoolAdmin = {
  ...base, id: 'usr-sadmin-assign', role: 'school_admin', status: 'active',
  assignedSchoolId: 'sch-aaua', assignedSchoolCode: 'AAUA',
} as AuthenticatedUser;
const superAdmin = { ...base, id: 'usr-super-assign', role: 'super_admin', status: 'active' } as AuthenticatedUser;
archiveRepository.syncManagedAccount({
  id: schoolAdmin.id, fullName: schoolAdmin.fullName, email: 'sadmin-assign@pqguide.test', role: 'school_admin',
  schoolId: 'sch-aaua', schoolCode: 'AAUA', status: 'active', isEmailVerified: true,
} as ManagedAccount);

const QUESTIONS = 'CSC 301 Examination\n\n1. Define a process and explain its states.\n\n2. Explain deadlock and its four conditions.\n\n3. Compare round robin and priority scheduling.';
const PROSE = 'This handout explains scheduling in detail with worked narrative and no numbered items at all.';

async function submit(
  actor: AuthenticatedUser,
  id: string,
  text: string,
  category: string,
  over: Record<string, unknown> = {}
) {
  const intake = await intakeCleanDocument({ name: `${id}.txt`, type: 'text/plain' }, new TextEncoder().encode(text), id);
  assert.equal(intake.ok, true);
  if (!intake.ok) throw new Error('intake');
  const r = intake.result;
  return archiveRepository.submitAcademicDocument(actor, {
    id, title: `Doc ${id}`, courseCode: 'CSC 301', courseTitle: 'Operating Systems', level: '300L',
    schoolId: 'sch-aaua', session: '2023/2024', semester: 'First Semester', category,
    originalFileName: r.fileName, mimeType: r.mimeType, detectedFormat: r.detectedFormat,
    fileSizeBytes: r.fileSizeBytes, sha256: r.sha256, originalFileRef: r.originalStorageRef,
    pageCount: r.pageCount, extractedText: r.extractedText, summary: '', headings: [],
    decision: 'auto_approved', riskLevel: 'low', ...over,
  } as never);
}

const pqIds = () => archiveRepository.getPublishedDocuments('sch-aaua').map((d) => d.id);
const matIds = () => archiveRepository.getPublishedMaterials('sch-aaua').map((m) => m.id);

describe('Step 14: published uploads reach the right student section', () => {
  test('a past question with numbered questions appears under Past Questions only', async () => {
    const rec = await submit(superAdmin, 'adoc-a1', QUESTIONS, 'past_question');
    assert.equal(rec.publicationStatus, 'published');
    assert.equal(rec.publishedTo, 'past_question');
    assert.ok(pqIds().includes('pqdoc-adoc-a1'));
    assert.ok(!matIds().includes('matdoc-adoc-a1'));
    const entry = archiveRepository.getPublishedDocuments('sch-aaua').find((d) => d.id === 'pqdoc-adoc-a1')!;
    assert.equal(entry.courseCode, 'CSC 301');
    assert.equal(entry.session, '2023/2024');
    assert.ok(entry.questions.length >= 3);
  });

  test('a past question whose questions cannot be read still appears under Past Questions', async () => {
    const rec = await submit(superAdmin, 'adoc-a2', PROSE, 'past_question');
    assert.equal(rec.publishedTo, 'past_question');
    assert.ok(pqIds().includes('pqdoc-adoc-a2'));
    assert.ok(!matIds().includes('matdoc-adoc-a2'));
    const entry = archiveRepository.getPublishedDocuments('sch-aaua').find((d) => d.id === 'pqdoc-adoc-a2')!;
    assert.match(entry.extractedText, /scheduling/);
  });

  test('lecture notes, study material and references appear under Materials only', async () => {
    for (const [i, category] of ['lecture_note', 'study_material', 'reference', 'lab_diagram'].entries()) {
      const id = `adoc-m${i}`;
      const rec = await submit(superAdmin, id, `${PROSE} variant ${i}`, category);
      assert.equal(rec.publishedTo, 'study_material', category);
      assert.ok(matIds().includes(`matdoc-${id}`), category);
      assert.ok(!pqIds().includes(`pqdoc-${id}`), category);
    }
  });

  test('an explicit publishing choice still overrides the category', async () => {
    const pending = await submit(schoolAdmin, 'adoc-o1', `${QUESTIONS} override`, 'past_question');
    assert.equal(pending.publicationStatus, 'pending_review');
    const rec = archiveRepository.reviewSubmittedDocument(superAdmin, pending.id, 'approve', {
      publish: { destination: 'study_material', notify: 'none' },
    } as never);
    assert.equal(rec.publishedTo, 'study_material');
    assert.ok(matIds().includes('matdoc-adoc-o1'));
    assert.ok(!pqIds().includes('pqdoc-adoc-o1'));
  });
});

describe('Step 14: who publishes, and when students see it', () => {
  test('a Super Admin upload that passes the checks is live immediately and announced to students', async () => {
    const rec = await submit(superAdmin, 'adoc-s1', `${QUESTIONS} super`, 'past_question');
    assert.equal(rec.publicationStatus, 'published');
    assert.equal(rec.reviewerId, superAdmin.id);
    assert.ok(
      archiveRepository.getSnapshot().notifications.some((n) => n.id === 'notif-new-pqdoc-adoc-s1')
    );
  });

  test('a School Admin upload is not visible to students until the Super Admin approves it', async () => {
    const rec = await submit(schoolAdmin, 'adoc-sa1', `${QUESTIONS} school`, 'past_question');
    assert.equal(rec.publicationStatus, 'pending_review');
    assert.ok(!pqIds().includes('pqdoc-adoc-sa1'));
    assert.ok(!matIds().includes('matdoc-adoc-sa1'));

    const live = archiveRepository.reviewSubmittedDocument(superAdmin, rec.id, 'approve');
    assert.equal(live.publicationStatus, 'published');
    assert.ok(pqIds().includes('pqdoc-adoc-sa1'));
  });

  test('a flagged duplicate from a Super Admin does not go live', async () => {
    await submit(superAdmin, 'adoc-d1', `${PROSE} duplicate source`, 'lecture_note');
    const dup = await submit(superAdmin, 'adoc-d2', `${PROSE} duplicate source`, 'lecture_note');
    assert.notEqual(dup.publicationStatus, 'published');
    assert.ok(!matIds().includes('matdoc-adoc-d2'));
  });

  test('rejecting a live document takes it off the student side', async () => {
    const rec = await submit(superAdmin, 'adoc-r1', `${PROSE} to be removed`, 'lecture_note');
    assert.ok(matIds().includes('matdoc-adoc-r1'));
    archiveRepository.reviewSubmittedDocument(superAdmin, rec.id, 'reject', { rejectionReason: 'Wrong course file.' });
    assert.ok(!matIds().includes('matdoc-adoc-r1'));
  });
});
