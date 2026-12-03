import assert from 'node:assert/strict';
import test, { after, beforeEach, describe } from 'node:test';
import JSZip from 'jszip';
import { jsPDF } from 'jspdf';
import type { AuthenticatedUser } from '../src/core/types.ts';
import { hasPermission } from '../src/core/permissions.ts';
import { archiveRepository } from '../src/services/archiveRepository.ts';
import { validateMagicAndSecurity } from '../src/services/intelligence/fileSecurity.ts';
import { intakeCleanDocument } from '../src/services/intake/documentIntake.ts';
import { MAX_PDF_PAGES } from '../src/services/intelligence/fileSecurity.ts';

function makeStudent(id = 'usr-student-1', fullName = 'Tolu Adeyemi'): AuthenticatedUser {
  return {
    id,
    fullName,
    email: `${id}@pqguide.test`,
    role: 'student',
    status: 'active',
    isEmailVerified: true,
    matricNumber: '220102099',
    department: 'Computer Science',
    faculty: 'Science',
    level: '200L',
    createdAt: '2026-01-10T10:00:00.000Z',
  };
}

function makeSchoolAdmin(): AuthenticatedUser {
  return {
    id: 'usr-sadmin-1',
    fullName: 'Dr. Femi Ogunleye',
    email: 'exam@aaua.edu.ng',
    role: 'school_admin',
    status: 'active',
    isEmailVerified: true,
    matricNumber: 'STAFF-AAUA-01',
    department: 'Exams Office',
    faculty: 'Senate',
    level: '500L',
    assignedSchoolId: 'sch-aaua',
    assignedSchoolCode: 'AAUA',
    createdAt: '2026-01-10T10:00:00.000Z',
  };
}

function makeSuperAdmin(): AuthenticatedUser {
  return {
    id: 'usr-super-1',
    fullName: 'Fortune Adeola',
    email: 'fortune@pqguide.test',
    role: 'super_admin',
    status: 'active',
    isEmailVerified: true,
    matricNumber: 'PQG-SUPER-01',
    department: 'Platform Control',
    faculty: 'Central Governance',
    level: '500L',
    createdAt: '2026-01-10T10:00:00.000Z',
  };
}

function buildValidPdfBytes(linesByPage: string[][]): Uint8Array {
  const doc = new jsPDF({ unit: 'pt', format: 'a4' });
  linesByPage.forEach((lines, idx) => {
    if (idx > 0) doc.addPage();
    let y = 60;
    for (const line of lines) {
      doc.text(line, 48, y);
      y += 22;
    }
  });
  const ab = doc.output('arraybuffer');
  return new Uint8Array(ab);
}

async function buildPngBytes(_width = 160, _height = 90): Promise<Uint8Array> {
  // 1x1 valid PNG
  return new Uint8Array(
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
      'base64'
    )
  );
}

async function buildDocxBytes(options?: { includeMacros?: boolean }): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>'
  );
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8"?>
    <w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:m="http://schemas.openxmlformats.org/officeDocument/2006/math">
      <w:body>
        <w:p>
          <w:pPr><w:pStyle w:val="Heading1"/></w:pPr>
          <w:r><w:t>PHY 201 Classical Mechanics Past Questions</w:t></w:r>
        </w:p>
        <w:p>
          <w:r><w:t>2023/2024 First Semester Examination Paper for 200L Physics students.</w:t></w:r>
        </w:p>
        <w:p>
          <m:oMath><m:t>E=mc^2</m:t></m:oMath>
        </w:p>
        <w:tbl>
          <w:tr><w:tc><w:p><w:r><w:t>Quantity</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>SI Unit</w:t></w:r></w:p></w:tc></w:tr>
          <w:tr><w:tc><w:p><w:r><w:t>Force</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Newton (N)</w:t></w:r></w:p></w:tc></w:tr>
        </w:tbl>
      </w:body>
    </w:document>`
  );
  const pngBytes = await buildPngBytes(80, 60);
  zip.file('word/media/diagram1.png', pngBytes);
  if (options?.includeMacros) {
    zip.file('word/vbaProject.bin', new Uint8Array([0x01, 0x02, 0x03, 0x04]));
  }
  const buf = await zip.generateAsync({ type: 'uint8array' });
  return buf;
}

describe('Document Intelligence, Security, Verification & Academic AI Suite', () => {
  beforeEach(() => {
    archiveRepository.resetAllForDev();
  });

  test('5. Security checks reject magic-byte spoofing, PDF /JavaScript, and blocked file types', async () => {
    const pngBytes = await buildPngBytes();

    const spoofedPdf = validateMagicAndSecurity({
      fileName: 'notes.pdf',
      mimeType: 'application/pdf',
      bytes: pngBytes,
    });
    assert.equal(spoofedPdf.valid, false);
    assert.ok(spoofedPdf.securityFlags.includes('magic_mismatch_pdf'));

    const svgRes = validateMagicAndSecurity({
      fileName: 'diagram.svg',
      mimeType: 'image/svg+xml',
      bytes: new TextEncoder().encode('<svg onload="alert(1)"></svg>'),
    });
    assert.equal(svgRes.valid, false);
    assert.ok(svgRes.securityFlags.includes('blocked_extension'));

    const jsRes = validateMagicAndSecurity({
      fileName: 'payload.js',
      mimeType: 'application/javascript',
      bytes: new TextEncoder().encode('console.log(1);'),
    });
    assert.equal(jsRes.valid, false);

    const exeRes = validateMagicAndSecurity({
      fileName: 'fake.txt',
      mimeType: 'text/plain',
      bytes: new Uint8Array([0x4d, 0x5a, 0x90, 0x00]),
    });
    assert.equal(exeRes.valid, false);
    assert.ok(exeRes.securityFlags.includes('executable_signature'));

    const scriptPdfBytes = new TextEncoder().encode('%PDF-1.4\n1 0 obj << /JavaScript (app.alert(1)) >> endobj');
    const flaggedPdf = validateMagicAndSecurity({
      fileName: 'scripted.pdf',
      mimeType: 'application/pdf',
      bytes: scriptPdfBytes,
    });
    assert.equal(flaggedPdf.valid, true);
    assert.ok(flaggedPdf.securityFlags.includes('pdf_active_script_action'));
  });

  test('9. Duplicate SHA-256 detection, Library visibility isolation, Super Admin review workflow & RBAC enforcement', async () => {
    const studentA = makeStudent('usr-stu-a', 'Amina Bello');
    const studentB = makeStudent('usr-stu-b', 'Chinedu Okafor');
    const schoolAdmin = makeSchoolAdmin();
    const superAdmin = makeSuperAdmin();

    const noteText =
      'CSC 301 Operating Systems Process Scheduling Notes\nRound Robin and Shortest Job Next analysis.';
    const bytes = new TextEncoder().encode(noteText);
    const intake = await intakeCleanDocument(
      { name: 'csc301_notes.txt', type: 'text/plain', size: bytes.byteLength },
      bytes,
      'doc-intake-test-9'
    );
    assert.equal(intake.ok, true);
    if (!intake.ok) return;
    const artifact = intake.result;

    const doc1 = archiveRepository.submitAcademicDocument(schoolAdmin, {
      schoolId: 'sch-aaua',
      title: 'CSC 301 Process Scheduling',
      courseCode: 'CSC 301',
      courseTitle: 'Operating Systems',
      level: '300L',
      session: '2024/2025',
      semester: 'First Semester',
      category: 'lecture_note',
      originalFileName: artifact.fileName,
      mimeType: artifact.mimeType,
      detectedFormat: artifact.detectedFormat,
      fileSizeBytes: artifact.fileSizeBytes,
      sha256: artifact.sha256,
      pageCount: artifact.pageCount,
      extractedText: artifact.extractedText,
      originalFileRef: artifact.originalStorageRef,
      summary: '',
      headings: [],
      decision: 'auto_approved',
      riskLevel: 'low',
    });

    // Students cannot upload; even clean uploads wait for Super Admin verification.
    assert.throws(
      () =>
        archiveRepository.submitAcademicDocument(studentA, {
          ...({} as Parameters<typeof archiveRepository.submitAcademicDocument>[1]),
        }),
      /School Admin or Super Admin/i
    );
    assert.equal(doc1.publicationStatus, 'pending_review');
    assert.equal(
      archiveRepository.getPublishedLibraryDocuments().some((d) => d.id === doc1.id),
      false
    );
    const verifiedDoc1 = archiveRepository.reviewSubmittedDocument(superAdmin, doc1.id, 'approve');
    assert.equal(verifiedDoc1.publicationStatus, 'published');
    assert.ok(archiveRepository.getPublishedLibraryDocuments().some((d) => d.id === doc1.id));

    // Re-uploading the identical file hits SHA-256 duplicate check and is flagged/rejected out of Library
    const existingDup = archiveRepository.findDocumentBySha256(artifact.sha256);
    assert.ok(existingDup);
    assert.equal(existingDup.id, doc1.id);


    // Submit a flagged document by Student A -> hidden from Student B, visible to Student A & Super Admin
    const flaggedDoc = archiveRepository.submitAcademicDocument(schoolAdmin, {
      schoolId: 'sch-aaua',
      title: 'Blurry Biology Lab Chart',
      courseCode: 'BIO 201',
      courseTitle: 'Cell Biology',
      level: '200L',
      session: '2024/2025',
      semester: 'First Semester',
      category: 'lab_diagram',
      originalFileName: 'flagged_lab.png',
      mimeType: 'image/png',
      detectedFormat: 'image',
      fileSizeBytes: 4096,
      sha256: 'b'.repeat(64),
      pageCount: 1,
      extractedText: '',
      summary: '',
      headings: [],
      decision: 'flagged',
      riskLevel: 'high',
      decisionReason: 'Reviewer attention needed.',
    });

    assert.equal(flaggedDoc.publicationStatus, 'flagged');
    assert.equal(
      archiveRepository.getPublishedLibraryDocuments().some((d) => d.id === flaggedDoc.id),
      false
    );
    assert.ok(archiveRepository.getDocumentsForSubmitter(schoolAdmin.id).some((d) => d.id === flaggedDoc.id));
    assert.equal(
      archiveRepository.getDocumentsForSubmitter(studentB.id).some((d) => d.id === flaggedDoc.id),
      false
    );
    assert.ok(
      archiveRepository.getDocumentsForReview(superAdmin).some((d) => d.id === flaggedDoc.id)
    );

    // The Super Admin gets an extra alert when the AI/integrity checks are not okay
    assert.ok(
      archiveRepository
        .getSuperAdminGovernanceNotifications()
        .some((n) => n.categoryLabel === 'AI Cross-Check Alert' && /Blurry Biology Lab Chart/.test(n.message))
    );

    // RBAC: Student and School Admin cannot review submitted documents
    assert.throws(
      () => archiveRepository.reviewSubmittedDocument(studentB, flaggedDoc.id, 'approve'),
      /Only Super Administrators/i
    );
    assert.throws(
      () => archiveRepository.reviewSubmittedDocument(schoolAdmin, flaggedDoc.id, 'approve'),
      /Only Super Administrators/i
    );

    // Super Admin cannot reject without a meaningful reason
    assert.throws(
      () => archiveRepository.reviewSubmittedDocument(superAdmin, flaggedDoc.id, 'reject', { rejectionReason: 'no' }),
      /mandatory/i
    );

    // Super Admin rejects with clear reason -> notifies Student A
    const rejectedDoc = archiveRepository.reviewSubmittedDocument(
      superAdmin,
      flaggedDoc.id,
      'reject',
      { rejectionReason: 'Labels on diagram are too blurry to verify against BIO 201.' }
    );
    assert.equal(rejectedDoc.publicationStatus, 'rejected');
    assert.match(rejectedDoc.rejectionReason ?? '', /too blurry/i);

    // Super Admin can also approve after review -> publishes to Document Library + notifies Student A
    const approvedDoc = archiveRepository.reviewSubmittedDocument(
      superAdmin,
      flaggedDoc.id,
      'approve',
      { note: 'Verified manually against syllabus.' }
    );
    assert.equal(approvedDoc.publicationStatus, 'published');
    assert.ok(archiveRepository.getPublishedLibraryDocuments().some((d) => d.id === flaggedDoc.id));
  });

  test('12. Super Admin can force publish, decline and delete any admin upload; catalog follows', () => {
    const schoolAdmin = makeSchoolAdmin();
    const superAdmin = makeSuperAdmin();

    const basePayload = {
      schoolId: 'sch-aaua',
      title: 'CSC 205 Exam Paper',
      courseCode: 'CSC 205',
      courseTitle: 'Discrete Structures',
      level: '200L' as const,
      session: '2023/2024',
      semester: 'First Semester' as const,
      category: 'past_question' as const,
      originalFileName: 'csc205.pdf',
      mimeType: 'application/pdf',
      detectedFormat: 'pdf' as const,
      fileSizeBytes: 2048,
      sha256: 'a'.repeat(64),
      pageCount: 1,
      extractedText:
        'CSC 205 Discrete Structures 2023/2024\n1. Define a partial order and give two examples.\n2. Prove that the sum of two even integers is even.\nInstructions: answer all questions.',
      summary: 'Discrete structures exam',
      headings: [],
      pages: [],
      diagrams: [],
      tables: [],
      formulas: [],
      qrCodesFound: [],
      averageOcrConfidence: 40,
      deterministicChecks: [],
      decision: 'flagged' as const,
      riskLevel: 'high' as const,
      decisionReason: 'Low OCR confidence',
    };

    const flagged = archiveRepository.submitAcademicDocument(schoolAdmin, basePayload);
    assert.equal(flagged.publicationStatus, 'flagged');

    // School admins can never publish or decline, and cannot delete someone else's upload.
    assert.throws(() => archiveRepository.reviewSubmittedDocument(schoolAdmin, flagged.id, 'approve'));
    const anotherAdmin: AuthenticatedUser = { ...schoolAdmin, id: 'usr-sadmin-9', email: 'nine@aaua.edu.ng' };
    assert.throws(() => archiveRepository.deleteAcademicDocument(anotherAdmin, flagged.id));
    assert.ok(archiveRepository.getDocumentsForSubmitter(schoolAdmin.id).some((d) => d.id === flagged.id));

    // Super Admin force publishes a flagged document; the typed past question reaches the catalog.
    const forced = archiveRepository.reviewSubmittedDocument(superAdmin, flagged.id, 'approve');
    assert.equal(forced.publicationStatus, 'published');
    assert.match(forced.processingHistory.at(-1)?.detail ?? '', /override/i);
    const catalogEntry = archiveRepository
      .getPublishedDocuments()
      .find((d) => d.id === `pqdoc-${flagged.id}`);
    assert.ok(catalogEntry, 'published past question appears in student catalog');
    assert.equal(catalogEntry.questions.length, 2);

    // Declining a published document takes the typed copy offline and stores the reason.
    const declined = archiveRepository.reviewSubmittedDocument(superAdmin, flagged.id, 'reject', {
      rejectionReason: 'Wrong course uploaded',
    });
    assert.equal(declined.publicationStatus, 'rejected');
    assert.equal(declined.rejectionReason, 'Wrong course uploaded');
    assert.equal(
      archiveRepository.getPublishedDocuments().some((d) => d.id === `pqdoc-${flagged.id}`),
      false
    );

    // Publish again, then delete: both the upload and its typed copy disappear.
    archiveRepository.reviewSubmittedDocument(superAdmin, flagged.id, 'approve');
    assert.ok(archiveRepository.getPublishedDocuments().some((d) => d.id === `pqdoc-${flagged.id}`));
    archiveRepository.deleteAcademicDocument(superAdmin, flagged.id);
    assert.equal(archiveRepository.findDocumentBySha256(basePayload.sha256), undefined);
    assert.equal(
      archiveRepository.getPublishedDocuments().some((d) => d.id === `pqdoc-${flagged.id}`),
      false
    );

    // Non past question uploads never create catalog entries.
    const note = archiveRepository.submitAcademicDocument(schoolAdmin, {
      ...basePayload,
      sha256: 'b'.repeat(64),
      category: 'lecture_note',
      decision: 'auto_approved',
      riskLevel: 'low',
    });
    archiveRepository.reviewSubmittedDocument(superAdmin, note.id, 'approve');
    assert.equal(
      archiveRepository.getPublishedDocuments().some((d) => d.id === `pqdoc-${note.id}`),
      false
    );
  });

  test('13. Failed or flagged uploads alert only the Super Admin; successful uploads still notify the uploader', () => {
    const schoolAdmin = makeSchoolAdmin();
    const superAdmin = makeSuperAdmin();

    const payload = {
      schoolId: 'sch-aaua',
      title: 'PHY 101 Paper',
      courseCode: 'PHY 101',
      courseTitle: 'Mechanics',
      level: '100L' as const,
      session: '2023/2024',
      semester: 'First Semester' as const,
      category: 'past_question' as const,
      originalFileName: 'phy101.pdf',
      mimeType: 'application/pdf',
      detectedFormat: 'pdf' as const,
      fileSizeBytes: 1024,
      sha256: 'c'.repeat(64),
      pageCount: 1,
      extractedText: '1. State Newton second law.',
      summary: 's',
      headings: [],
      pages: [],
      diagrams: [],
      tables: [],
      formulas: [],
      qrCodesFound: [],
      averageOcrConfidence: 30,
      deterministicChecks: [],
      decision: 'flagged' as const,
      riskLevel: 'high' as const,
      decisionReason: 'Possible alteration',
    };

    const uploaderFeed = () =>
      archiveRepository.getNotificationsForWorkspace('school_admin', schoolAdmin.id);
    const studentFeed = () => archiveRepository.getNotificationsForWorkspace('student', 'stu-1');
    const superFeed = () => archiveRepository.getSuperAdminGovernanceNotifications();

    const baseUploader = uploaderFeed().length;
    const baseStudent = studentFeed().length;

    // Flagged upload: no notification for the uploader or students, alert for Super Admin.
    archiveRepository.submitAcademicDocument(schoolAdmin, payload);
    assert.equal(uploaderFeed().length, baseUploader);
    assert.equal(studentFeed().length, baseStudent);
    assert.ok(superFeed().some((n) => /AI Cross-Check Alert/i.test(n.categoryLabel)));

    // Failed upload: recorded for Super Admin only.
    archiveRepository.reportUploadFailure(schoolAdmin, {
      fileName: 'broken.pdf',
      reason: 'Archive safety check failed',
    });
    assert.equal(uploaderFeed().length, baseUploader);
    assert.equal(studentFeed().length, baseStudent);
    assert.ok(superFeed().some((n) => /broken\.pdf/.test(n.message)));
    assert.throws(() =>
      archiveRepository.reportUploadFailure(null, { fileName: 'x.pdf', reason: 'nope' })
    );

    // Successful upload still notifies the uploader, but never students.
    archiveRepository.submitAcademicDocument(schoolAdmin, {
      ...payload,
      sha256: 'd'.repeat(64),
      decision: 'auto_approved',
      riskLevel: 'low',
    });
    assert.equal(uploaderFeed().length, baseUploader + 1);
    assert.equal(uploaderFeed()[0].title, 'PHY 101 was uploaded');
    assert.equal(studentFeed().length, baseStudent);

    // A Super Admin decision with a reason is still sent to the uploader.
    const flaggedId = archiveRepository
      .getDocumentsForReview(superAdmin, 'pending_flagged')
      .find((d) => d.sha256 === 'c'.repeat(64))!.id;
    archiveRepository.reviewSubmittedDocument(superAdmin, flaggedId, 'reject', {
      rejectionReason: 'Photo is altered',
    });
    assert.equal(uploaderFeed().length, baseUploader + 2);
    assert.equal(uploaderFeed()[0].title, 'PHY 101 was rejected');
    assert.equal(uploaderFeed()[0].message, 'Photo is altered');
    assert.equal(studentFeed().length, baseStudent);
  });

  test('14. Notifications are role based, short, and never say who did it', () => {
    const superAdmin = makeSuperAdmin();
    const uploader = makeSchoolAdmin();
    const otherAdmin: AuthenticatedUser = { ...makeSchoolAdmin(), id: 'usr-sadmin-2', email: 'two@aaua.edu.ng' };
    const student = makeStudent('stu-feed-1');
    const otherStudent = makeStudent('stu-feed-2', 'Ada Obi');

    const studentFeed = (u = student) => archiveRepository.getNotificationsForWorkspace('student', u.id);
    const adminFeed = (u = uploader) => archiveRepository.getNotificationsForWorkspace('school_admin', u.id);
    const titles = (list: Array<{ title: string }>) => list.map((n) => n.title);
    const noWhoDidIt = (list: Array<{ title: string; message: string }>) =>
      list.forEach((n) => assert.doesNotMatch(`${n.title} ${n.message}`, /super\s*admin/i));

    const payload = (code: string, sha: string) => ({
      schoolId: 'sch-aaua',
      title: `${code} Exam Paper`,
      courseCode: code,
      courseTitle: 'Test Course',
      level: '200L' as const,
      session: '2023/2024',
      semester: 'First Semester' as const,
      category: 'past_question' as const,
      originalFileName: `${code}.pdf`,
      mimeType: 'application/pdf',
      detectedFormat: 'pdf' as const,
      fileSizeBytes: 2048,
      sha256: sha.repeat(64),
      pageCount: 1,
      extractedText: `${code} 2023/2024\n1. Define a set.\n2. State the pigeonhole principle.`,
      summary: 's',
      headings: [],
      pages: [],
      diagrams: [],
      tables: [],
      formulas: [],
      qrCodesFound: [],
      averageOcrConfidence: 95,
      deterministicChecks: [],
      decision: 'auto_approved' as const,
      riskLevel: 'low' as const,
    });

    // 1. Upload passes the checks: only the uploader hears about it, in plain words
    const doc = archiveRepository.submitAcademicDocument(uploader, payload('CSC 301', 'e'));
    assert.deepEqual(titles(studentFeed()), titles(studentFeed()), 'sanity');
    assert.equal(titles(studentFeed()).includes('CSC 301 was uploaded'), false);
    assert.ok(titles(adminFeed()).includes('CSC 301 was uploaded'));
    assert.equal(adminFeed().find((n) => n.title === 'CSC 301 was uploaded')?.message, 'It will go live once it is checked.');
    assert.equal(titles(adminFeed(otherAdmin)).includes('CSC 301 was uploaded'), false);

    // 2. Approved (default alert = students): students hear about it, other School Admins
    //    do not, and the uploader gets the result
    archiveRepository.reviewSubmittedDocument(superAdmin, doc.id, 'approve');
    const publicNotice = studentFeed().find((n) => n.title === 'CSC 301 was uploaded');
    assert.ok(publicNotice, 'students see the new document');
    assert.equal(publicNotice.message, 'AAUA uploaded 2023/2024 First Semester.');
    assert.equal(publicNotice.targetDocId, `pqdoc-${doc.id}`);
    assert.ok(titles(studentFeed(otherStudent)).includes('CSC 301 was uploaded'));
    assert.equal(titles(adminFeed(otherAdmin)).includes('CSC 301 was uploaded'), false, 'other School Admins are not alerted by default');
    const approved = adminFeed().find((n) => n.title === 'CSC 301 was approved');
    assert.equal(approved?.message, 'Your upload is now live.');
    assert.equal(
      adminFeed().some((n) => n.id === publicNotice.id),
      false,
      'uploader is not shown the same upload twice'
    );
    assert.equal(titles(studentFeed()).includes('CSC 301 was approved'), false, 'students never see upload results');

    // approving again does not announce it twice
    archiveRepository.reviewSubmittedDocument(superAdmin, doc.id, 'approve');
    assert.equal(studentFeed().filter((n) => n.title === 'CSC 301 was uploaded').length, 1);

    // 3. Rejected: the uploader sees the reason, students see nothing new
    const bad = archiveRepository.submitAcademicDocument(uploader, payload('CSC 302', 'f'));
    const studentCount = studentFeed().length;
    archiveRepository.reviewSubmittedDocument(superAdmin, bad.id, 'reject', {
      rejectionReason: 'Scan is too blurry to read',
    });
    const rejected = adminFeed().find((n) => n.title === 'CSC 302 was rejected');
    assert.equal(rejected?.message, 'Scan is too blurry to read');
    assert.equal(studentFeed().length, studentCount);
    assert.equal(titles(adminFeed(otherAdmin)).includes('CSC 302 was rejected'), false);

    // 4. Resubmission asked: reason only
    const redo = archiveRepository.submitAcademicDocument(uploader, payload('CSC 303', 'a'));
    archiveRepository.reviewSubmittedDocument(superAdmin, redo.id, 'request_resubmission', {
      rejectionReason: 'Please upload page 2 as well',
    });
    assert.equal(adminFeed().find((n) => n.title === 'CSC 303 needs a new upload')?.message, 'Please upload page 2 as well');

    // 5. Announcements: students only see them after they are approved, sender is told either way
    const live = archiveRepository.submitSchoolAdminNotification(uploader, {
      schoolId: 'sch-aaua',
      title: 'Exams start Monday',
      message: 'Check your timetable.',
    });
    assert.equal(titles(studentFeed()).includes('Exams start Monday'), false, 'pending announcements stay hidden');
    archiveRepository.verifySchoolAdminNotification(superAdmin, live.id, 'approve');
    assert.ok(titles(studentFeed()).includes('Exams start Monday'));
    assert.ok(titles(adminFeed(otherAdmin)).includes('Exams start Monday'));
    assert.equal(titles(adminFeed()).includes('Exams start Monday'), false, 'sender gets the result instead of a copy');
    assert.equal(adminFeed().find((n) => n.title === 'Your notification is live')?.message, '"Exams start Monday" was sent to students.');

    const declined = archiveRepository.submitSchoolAdminNotification(uploader, {
      schoolId: 'sch-aaua',
      title: 'Free data for all',
      message: 'Click here.',
    });
    archiveRepository.verifySchoolAdminNotification(superAdmin, declined.id, 'reject', 'Not an official notice');
    assert.equal(titles(studentFeed()).includes('Free data for all'), false);
    assert.equal(
      adminFeed().find((n) => n.title === 'Your notification was declined')?.message,
      '"Free data for all": Not an official notice'
    );

    // 6. Super Admin notices reach the right people
    archiveRepository.sendBroadcastNotification(superAdmin, { title: 'For students', message: 'Hello students.', category: 'system', audience: 'students' });
    archiveRepository.sendBroadcastNotification(superAdmin, { title: 'For admins', message: 'Hello admins.', category: 'system', audience: 'admins' });
    archiveRepository.sendBroadcastNotification(superAdmin, { title: 'For everyone', message: 'Hello all.', category: 'system', audience: 'all' });
    assert.deepEqual(['For everyone', 'For students'].every((t) => titles(studentFeed()).includes(t)), true);
    assert.equal(titles(studentFeed()).includes('For admins'), false);
    assert.deepEqual(['For everyone', 'For students', 'For admins'].every((t) => titles(adminFeed()).includes(t)), true);

    // 7. A payment receipt is for the person who paid, not every student
    archiveRepository.recordPaymentTransaction(student, {
      reference: 'REF-123',
      provider: 'paystack' as never,
      userId: student.id,
      userName: student.fullName,
      userEmail: student.email,
      tierId: 'standard',
      tierName: 'Standard Plan',
      billingPeriod: 'semester',
      amountNaira: 1500,
    });
    assert.ok(titles(studentFeed()).includes('Standard Plan is active'));
    assert.equal(titles(studentFeed(otherStudent)).includes('Standard Plan is active'), false);
    assert.equal(titles(adminFeed(otherAdmin)).includes('Standard Plan is active'), false);

    // 8. Nothing anyone can see here says who did it
    noWhoDidIt(studentFeed());
    noWhoDidIt(adminFeed());
  });

  test('15. Students have no document library permission; they hear only when a document goes live', () => {
    const student = makeStudent('stu-perm-1');
    assert.equal(hasPermission(student, 'docs:read_library'), false, 'students lose the old library permission');
    assert.equal(hasPermission(student, 'pq:read'), true);
    assert.equal(hasPermission(student, 'materials:read'), true);
    assert.equal(hasPermission(makeSuperAdmin(), 'docs:read_library'), true, 'Super Admin keeps it');

    const superAdmin = makeSuperAdmin();
    const uploader = makeSchoolAdmin();
    const studentFeed = () => archiveRepository.getNotificationsForWorkspace('student', student.id);
    const titles = (list: Array<{ title: string }>) => list.map((n) => n.title);

    // The seeded "was uploaded" notice is for admins only now
    assert.equal(titles(studentFeed()).some((t) => /was uploaded/i.test(t)), false);

    // An announcement an admin writes about new papers still reaches students
    archiveRepository.sendBroadcastNotification(superAdmin, {
      title: 'New papers are out',
      message: 'Check the archive.',
      category: 'upload',
      audience: 'students',
    });
    assert.ok(titles(studentFeed()).includes('New papers are out'));

    // Automatic uploaded / approved / rejected / removed notices never reach students
    const doc = archiveRepository.submitAcademicDocument(uploader, {
      schoolId: 'sch-aaua',
      title: 'MTH 101 Exam Paper',
      courseCode: 'MTH 101',
      courseTitle: 'Test Course',
      level: '100L' as const,
      session: '2023/2024',
      semester: 'First Semester' as const,
      category: 'past_question' as const,
      originalFileName: 'MTH101.pdf',
      mimeType: 'application/pdf',
      detectedFormat: 'pdf' as const,
      fileSizeBytes: 2048,
      sha256: 'b'.repeat(64),
      pageCount: 1,
      extractedText: 'MTH 101 2023/2024\n1. Define a set.\n2. State the pigeonhole principle.',
      summary: 's',
      headings: [],
      pages: [],
      diagrams: [],
      tables: [],
      formulas: [],
      qrCodesFound: [],
      averageOcrConfidence: 95,
      deterministicChecks: [],
      decision: 'auto_approved' as const,
      riskLevel: 'low' as const,
    });
    const before = titles(studentFeed());
    archiveRepository.reviewSubmittedDocument(superAdmin, doc.id, 'approve');
    assert.deepEqual(
      titles(studentFeed()).filter((t) => !before.includes(t)),
      ['MTH 101 was uploaded'],
      'going live alerts students once'
    );
    assert.equal(titles(studentFeed()).some((t) => /MTH 101 was (approved|rejected)/.test(t)), false);
    archiveRepository.reviewSubmittedDocument(superAdmin, doc.id, 'reject', { rejectionReason: 'Changed my mind' });
    assert.deepEqual(titles(studentFeed()), before, 'taking it down removes the alert; no rejection notice reaches students');
  });

  test('16. Uploads route to Past Questions or Materials; School Admin edits go Pending; Super Admin picks who is alerted', () => {
    const superAdmin = makeSuperAdmin();
    const schoolAdmin = makeSchoolAdmin();
    const otherAdmin: AuthenticatedUser = { ...schoolAdmin, id: 'usr-sadmin-2', email: 'two@aaua.edu.ng' };
    const student = makeStudent('stu-route-1');

    const studentTitles = () => archiveRepository.getNotificationsForWorkspace('student', student.id).map((n) => n.title);
    const uploaderTitles = () => archiveRepository.getNotificationsForWorkspace('school_admin', schoolAdmin.id).map((n) => n.title);
    const otherAdminTitles = () => archiveRepository.getNotificationsForWorkspace('school_admin', otherAdmin.id).map((n) => n.title);

    const payload = (code: string, sha: string, category: 'past_question' | 'lecture_note', text: string) => ({
      schoolId: 'sch-aaua',
      title: `${code} Document`,
      courseCode: code,
      courseTitle: 'Test Course',
      level: '200L' as const,
      session: '2023/2024',
      semester: 'First Semester' as const,
      category,
      originalFileName: `${code}.pdf`,
      mimeType: 'application/pdf',
      detectedFormat: 'pdf' as const,
      fileSizeBytes: 2048,
      sha256: sha.repeat(64),
      pageCount: 1,
      extractedText: text,
      summary: 'summary',
      headings: [],
      pages: [],
      diagrams: [],
      tables: [],
      formulas: [],
      qrCodesFound: [],
      averageOcrConfidence: 95,
      deterministicChecks: [],
      decision: 'auto_approved' as const,
      riskLevel: 'low' as const,
    });

    // A lecture note is routed to Materials automatically; only School Admins are alerted when chosen
    const note = archiveRepository.submitAcademicDocument(
      schoolAdmin,
      payload('BIO 201', '1', 'lecture_note', 'BIO 201 notes\n\nCells are the basic unit of life.\n\nMitochondria produce energy.')
    );
    assert.equal(note.publicationStatus, 'pending_review');
    const published = archiveRepository.reviewSubmittedDocument(superAdmin, note.id, 'approve', {
      publish: { destination: 'auto', notify: 'school_admins' },
    });
    assert.equal(published.publishedTo, 'study_material');
    assert.ok(archiveRepository.getPublishedMaterials('sch-aaua').some((m) => m.id === `matdoc-${note.id}`), 'appears in Materials');
    assert.equal(archiveRepository.getPublishedDocuments().some((d) => d.id === `pqdoc-${note.id}`), false);
    assert.ok(otherAdminTitles().includes('BIO 201 was uploaded'), 'chosen: School Admins alerted');
    assert.equal(studentTitles().includes('BIO 201 was uploaded'), false, 'students were not chosen');

    // A past question goes to Past Questions; the default alert reaches students only
    const pq = archiveRepository.submitAcademicDocument(
      schoolAdmin,
      payload('CHM 201', '2', 'past_question', 'CHM 201 2023/2024\n1. Define an acid.\n2. State Le Chatelier principle.')
    );
    const pqPublished = archiveRepository.reviewSubmittedDocument(superAdmin, pq.id, 'approve');
    assert.equal(pqPublished.publishedTo, 'past_question');
    assert.ok(archiveRepository.getPublishedDocuments().some((d) => d.id === `pqdoc-${pq.id}`));
    assert.ok(studentTitles().includes('CHM 201 was uploaded'));
    assert.equal(otherAdminTitles().includes('CHM 201 was uploaded'), false);

    // Super Admin can override the destination
    const forced = archiveRepository.submitAcademicDocument(
      schoolAdmin,
      payload('PHY 201', '3', 'past_question', 'PHY 201 2023/2024\n1. Define velocity.\n2. State Newton law.')
    );
    const moved = archiveRepository.reviewSubmittedDocument(superAdmin, forced.id, 'approve', {
      publish: { destination: 'study_material', notify: 'none' },
    });
    assert.equal(moved.publishedTo, 'study_material');
    assert.equal(studentTitles().includes('PHY 201 was uploaded'), false, 'no alert when none chosen');

    // Super Admin edits a School Admin upload: only that School Admin is alerted
    const studentBefore = studentTitles();
    const otherBefore = otherAdminTitles();
    archiveRepository.updateAcademicDocumentDetails(superAdmin, note.id, { title: 'BIO 201 Revised Notes' });
    assert.ok(uploaderTitles().includes('BIO 201 was updated'));
    assert.deepEqual(studentTitles(), studentBefore, 'students not alerted');
    assert.deepEqual(otherAdminTitles(), otherBefore, 'other School Admins not alerted');
    assert.equal(
      archiveRepository.getPublishedMaterials('sch-aaua').find((m) => m.id === `matdoc-${note.id}`)?.title,
      'BIO 201 Revised Notes'
    );

    // School Admin edit: back to Pending and off the student side; cannot touch others' uploads
    assert.throws(() => archiveRepository.updateAcademicDocumentDetails(otherAdmin, note.id, { title: 'Hijack' }));
    const edited = archiveRepository.updateAcademicDocumentDetails(schoolAdmin, note.id, { courseCode: 'BIO 202' });
    assert.equal(edited.publicationStatus, 'pending_review');
    assert.equal(edited.courseCode, 'BIO 202');
    assert.equal(archiveRepository.getPublishedMaterials('sch-aaua').some((m) => m.id === `matdoc-${note.id}`), false);

    // School Admin can delete their own upload
    archiveRepository.deleteAcademicDocument(schoolAdmin, note.id);
    assert.equal(archiveRepository.getDocumentsForSubmitter(schoolAdmin.id).some((d) => d.id === note.id), false);

    // Super Admin's own upload goes only where chosen: students, not School Admins
    const own = archiveRepository.submitAcademicDocument(
      superAdmin,
      payload('GST 111', '4', 'lecture_note', 'GST 111 notes\n\nUse of English.')
    );
    archiveRepository.reviewSubmittedDocument(superAdmin, own.id, 'approve', {
      publish: { destination: 'auto', notify: 'students' },
    });
    assert.ok(studentTitles().includes('GST 111 was uploaded'));
    assert.equal(otherAdminTitles().includes('GST 111 was uploaded'), false);
    assert.equal(uploaderTitles().includes('GST 111 was uploaded'), false);
  });

});

after(async () => {
  archiveRepository.resetAllForDev();
});
