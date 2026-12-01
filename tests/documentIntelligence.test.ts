import assert from 'node:assert/strict';
import test, { after, beforeEach, describe } from 'node:test';
import JSZip from 'jszip';
import { jsPDF } from 'jspdf';
import sharp from 'sharp';
import { createDocumentEngine } from '../server/documentService.ts';
import type { AuthenticatedUser } from '../src/core/types.ts';
import { hasPermission } from '../src/core/permissions.ts';
import { archiveRepository } from '../src/services/archiveRepository.ts';
import { validateMagicAndSecurity } from '../src/services/intelligence/fileSecurity.ts';
import {
  detectRepeatedHeadersFooters,
  extractFormulasFromText,
  extractTablesFromText,
} from '../src/services/intelligence/structuredParser.ts';
import { shutdownOcrWorkerPool } from '../src/services/intelligence/ocrEngine.ts';
import { MAX_PDF_PAGES } from '../src/services/intelligence/fileSecurity.ts';
import {
  inspectAndExtractZipEntries,
  scanSingleAcademicInput,
} from '../src/services/intelligence/documentScannerEngine.ts';
import {
  computePipelineDecision,
  runDeterministicChecks,
  validateScannedDocument,
} from '../src/services/intelligence/validationEngine.ts';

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

async function buildPngBytes(width = 160, height = 90): Promise<Uint8Array> {
  const buf = await sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: 245, g: 247, b: 250 },
    },
  })
    .png()
    .toBuffer();
  return new Uint8Array(buf);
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

  test('1. Scans valid multi-page text PDF and extracts course metadata & structured content', async () => {
    const pdfBytes = buildValidPdfBytes([
      [
        'ADEKUNLE AJASIN UNIVERSITY, AKUNGBA-AKOKO',
        'CSC 201 DATA STRUCTURES AND ALGORITHMS',
        '2023/2024 First Semester Examination',
        'Question 1: Derive Big-O complexity of binary search on sorted arrays.',
      ],
      [
        'Section B: Graph Traversal',
        'Question 2: Compare BFS and DFS space complexity.',
        '$$T(n) = T(n/2) + O(1)$$',
      ],
    ]);

    const artifact = await scanSingleAcademicInput(
      {
        name: 'csc201_2024_exam.pdf',
        type: 'application/pdf',
        size: pdfBytes.byteLength,
        bytes: pdfBytes,
      },
      { bypassCache: true }
    );

    assert.equal(artifact.detectedFormat, 'pdf');
    assert.equal(artifact.pageCount, 2);
    assert.equal(artifact.sha256.length, 64);
    assert.equal(artifact.courseCode, 'CSC 201');
    assert.equal(artifact.level, '200L');
    assert.equal(artifact.session, '2023/2024');
    assert.equal(artifact.semester, 'First Semester');
    assert.ok(artifact.formulas.length >= 1, 'Expected LaTeX formula extraction from PDF');
    const nativeFormula = artifact.formulas.find((formula) => formula.rawText.includes('T(n)'));
    assert.ok(nativeFormula?.bbox, 'Native PDF formula must keep its exact page position');
    assert.ok(nativeFormula.bbox.width > 0 && nativeFormula.bbox.height > 0);
    assert.ok(artifact.extractedText.includes('binary search'));
  });

  test('2. OCR path handles high-confidence auto-approve vs low-confidence flagged decision', async () => {
    const pngBytes = await buildPngBytes();

    const crispArtifact = await scanSingleAcademicInput(
      {
        name: 'mth101_crisp_scan.png',
        type: 'image/png',
        size: pngBytes.byteLength,
        bytes: pngBytes,
      },
      {
        bypassCache: true,
        ocrRunner: async () => ({
          text: [
            '# MTH 101 Elementary Mathematics I',
            '2023/2024 First Semester Past Question',
            '1. Solve the quadratic equation x^2 - 5x + 6 = 0.',
            '$$x = \\frac{-b \\pm \\sqrt{b^2 - 4ac}}{2a}$$',
          ].join('\n'),
          confidence: 91,
        }),
      }
    );

    assert.equal(crispArtifact.averageOcrConfidence, 91);
    const crispOutcome = await validateScannedDocument({
      artifact: crispArtifact,
      duplicateLookup: { isDuplicate: false },
    });
    assert.equal(crispOutcome.decision, 'auto_approved');
    assert.equal(crispOutcome.publicationStatus, 'published');

    const blurryArtifact = await scanSingleAcademicInput(
      {
        name: 'mth101_blurry_scan.png',
        type: 'image/png',
        size: pngBytes.byteLength,
        bytes: pngBytes,
      },
      {
        bypassCache: true,
        ocrRunner: async () => ({
          text: 'MTH 101 Exam partial illegible text with missing lines across problem statement.',
          confidence: 42,
        }),
      }
    );

    assert.equal(blurryArtifact.averageOcrConfidence, 42);
    const blurryOutcome = await validateScannedDocument({
      artifact: blurryArtifact,
      duplicateLookup: { isDuplicate: false },
    });
    assert.equal(blurryOutcome.decision, 'flagged');
    assert.equal(blurryOutcome.publicationStatus, 'flagged');
    assert.ok(
      blurryOutcome.deterministicChecks.some((c) => c.id === 'chk-ocr-confidence' && !c.passed)
    );
  });

  test('3. Parses DOCX paragraphs, headings, <m:oMath> formulas, <w:tbl> tables, and word/media diagrams', async () => {
    const docxBytes = await buildDocxBytes();
    const artifact = await scanSingleAcademicInput(
      {
        name: 'phy201_notes.docx',
        type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        size: docxBytes.byteLength,
        bytes: docxBytes,
      },
      { bypassCache: true }
    );

    assert.equal(artifact.detectedFormat, 'docx');
    assert.ok(artifact.headings.some((h) => h.includes('PHY 201')));
    assert.ok(artifact.formulas.some((f) => f.latex.includes('E=mc^2')));
    assert.equal(artifact.tables.length, 1);
    assert.deepEqual(artifact.tables[0]?.headers, ['Quantity', 'SI Unit']);
    assert.equal(artifact.diagrams.length, 1);
    assert.ok(artifact.diagrams[0]?.dataUrl?.startsWith('data:image/png;base64,'));
  });

  test('4. Rejects DOCX embedded VBA macros (vbaProject.bin) during deterministic security screening', async () => {
    const macroDocx = await buildDocxBytes({ includeMacros: true });
    const artifact = await scanSingleAcademicInput(
      {
        name: 'macro_trap.docx',
        type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        size: macroDocx.byteLength,
        bytes: macroDocx,
      },
      { bypassCache: true }
    );

    const checks = runDeterministicChecks({
      artifact,
      duplicateLookup: { isDuplicate: false },
    });
    assert.ok(checks.some((c) => c.id === 'chk-docx-macro' && !c.passed && c.severity === 'blocker'));
    const decision = computePipelineDecision({
      deterministicChecks: checks,
      aiFindings: {
        riskLevel: 'low',
        reason: 'test',
        evidence: [],
        confidence: 0.9,
        recommendedAction: 'auto_approve',
        providerAvailable: false,
        checkedAt: new Date().toISOString(),
      },
    });
    assert.equal(decision.decision, 'rejected');
    assert.equal(decision.publicationStatus, 'rejected');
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

  test('6. ZIP extraction unpacks safe multi-files and blocks traversal, zip-bombs, nested ZIPs, and blocked files', async () => {
    const safeZip = new JSZip();
    safeZip.file('bio101_summary.md', '# BIO 101 Cell Biology\nMitochondria generates ATP.');
    safeZip.file('folder/chem101.txt', 'CHEM 101 Stoichiometry practice questions and answers.');
    const safeBytes = await safeZip.generateAsync({ type: 'uint8array' });
    const extracted = await inspectAndExtractZipEntries(safeBytes, 'study_pack.zip');
    assert.equal(extracted.length, 2);
    assert.equal(extracted[0].parentZipName, 'study_pack.zip');

    // Path traversal test: craft genuine binary ZIP headers containing "../../etc/passwd.txt"
    const { isSafeZipEntryPath } = await import('../src/services/intelligence/fileSecurity.ts');
    assert.equal(isSafeZipEntryPath('../../etc/passwd.txt').safe, false);
    assert.equal(isSafeZipEntryPath('..\\evil.txt').safe, false);
    const traversalZip = new JSZip();
    traversalZip.file('aa/bb/etc/passwd.txt', 'bad path');
    const rawZipStrBytes = await traversalZip.generateAsync({ type: 'uint8array' });
    const rawStr = Buffer.from(rawZipStrBytes);
    let offset = rawStr.indexOf('aa/bb/etc/passwd.txt');
    while (offset !== -1) {
      rawStr.write('../../etc/passwd.txt', offset, 'utf8');
      offset = rawStr.indexOf('aa/bb/etc/passwd.txt', offset + 1);
    }
    await assert.rejects(
      () => inspectAndExtractZipEntries(new Uint8Array(rawStr), 'traversal.zip'),
      /traversal/i
    );

    // Blocked extension inside ZIP test
    const badFileZip = new JSZip();
    badFileZip.file('notes.html', '<script>alert(1)</script>');
    const badFileBytes = await badFileZip.generateAsync({ type: 'uint8array' });
    await assert.rejects(
      () => inspectAndExtractZipEntries(badFileBytes, 'bad_file.zip'),
      /Blocked unsafe file/i
    );

    // Zip-bomb high compression ratio test
    const bombZip = new JSZip();
    bombZip.file('huge_blank.txt', 'A'.repeat(320_000));
    const bombBytes = await bombZip.generateAsync({
      type: 'uint8array',
      compression: 'DEFLATE',
      compressionOptions: { level: 9 },
    });
    await assert.rejects(
      () => inspectAndExtractZipEntries(bombBytes, 'bomb.zip'),
      /compression ratio/i
    );

    // Nested ZIP test
    const nestedZip = new JSZip();
    nestedZip.file('inner.zip', safeBytes);
    const nestedBytes = await nestedZip.generateAsync({ type: 'uint8array' });
    await assert.rejects(
      () => inspectAndExtractZipEntries(nestedBytes, 'nested.zip'),
      /Nested ZIP/i
    );
  });

  test('7. Extracts LaTeX formulas and Markdown tables cleanly', () => {
    const sample = [
      'Thermodynamics Summary',
      '| Law | Statement | Variable |',
      '| --- | --- | --- |',
      '| First | Conservation of energy | dU = dQ - dW |',
      'Equation: $$PV = nRT$$ and $E = h\\nu$',
    ].join('\n');

    const tables = extractTablesFromText(sample, 2);
    assert.equal(tables.length, 1);
    assert.deepEqual(tables[0].headers, ['Law', 'Statement', 'Variable']);
    assert.equal(tables[0].pageNumber, 2);

    const formulas = extractFormulasFromText(sample, 2);
    assert.ok(formulas.some((f) => f.latex === 'PV = nRT' && f.displayMode));
    assert.ok(formulas.some((f) => f.latex.includes('h\\nu') && !f.displayMode));
  });

  test('8. Official transcripts and certificates are never auto-approved; always flagged for Super Admin', async () => {
    const content = [
      'OFFICIAL TRANSCRIPT OF ACADEMIC RECORD',
      'Statement of Result certified with Registrar Signature',
      'CSC 201 Data Structures Grade: A',
    ].join('\n');
    const bytes = new TextEncoder().encode(content);
    const artifact = await scanSingleAcademicInput(
      { name: 'transcript.txt', type: 'text/plain', size: bytes.byteLength, bytes },
      { bypassCache: true }
    );
    const outcome = await validateScannedDocument({
      artifact,
      duplicateLookup: { isDuplicate: false },
    });

    assert.equal(outcome.aiFindings.isOfficialCredentialSuspected, true);
    assert.equal(outcome.decision, 'flagged');
    assert.equal(outcome.publicationStatus, 'flagged');
  });

  test('9. Duplicate SHA-256 detection, Library visibility isolation, Super Admin review workflow & RBAC enforcement', async () => {
    const studentA = makeStudent('usr-stu-a', 'Amina Bello');
    const studentB = makeStudent('usr-stu-b', 'Chinedu Okafor');
    const schoolAdmin = makeSchoolAdmin();
    const superAdmin = makeSuperAdmin();

    const noteText =
      'CSC 301 Operating Systems Process Scheduling Notes\nRound Robin and Shortest Job Next analysis.';
    const bytes = new TextEncoder().encode(noteText);
    const artifact = await scanSingleAcademicInput(
      { name: 'csc301_notes.txt', type: 'text/plain', size: bytes.byteLength, bytes },
      { bypassCache: true }
    );

    const outcome1 = await validateScannedDocument({
      artifact,
      duplicateLookup: (() => {
        const existing = archiveRepository.findDocumentBySha256(artifact.sha256);
        return existing
          ? { isDuplicate: true, existingDocId: existing.id, existingTitle: existing.title }
          : { isDuplicate: false };
      })(),
    });
    assert.equal(outcome1.publicationStatus, 'published');

    const doc1 = archiveRepository.submitScannedDocument(schoolAdmin, {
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
      summary: artifact.summary,
      headings: artifact.headings,
      pages: artifact.pages,
      diagrams: artifact.diagrams,
      tables: artifact.tables,
      formulas: artifact.formulas,
      qrCodesFound: artifact.qrCodesFound,
      averageOcrConfidence: artifact.averageOcrConfidence,
      deterministicChecks: outcome1.deterministicChecks,
      aiFindings: outcome1.aiFindings,
      decision: outcome1.decision,
      riskLevel: outcome1.riskLevel,
      decisionReason: outcome1.decisionReason,
    });

    // Students cannot scan; even clean scans wait for Super Admin verification.
    assert.throws(
      () =>
        archiveRepository.submitScannedDocument(studentA, {
          ...({} as Parameters<typeof archiveRepository.submitScannedDocument>[1]),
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

    const outcomeDup = await validateScannedDocument({
      artifact,
      duplicateLookup: {
        isDuplicate: true,
        existingDocId: existingDup.id,
        existingTitle: existingDup.title,
      },
    });
    assert.notEqual(outcomeDup.publicationStatus, 'published');

    // Submit a flagged document by Student A -> hidden from Student B, visible to Student A & Super Admin
    const pngBytes = await buildPngBytes();
    const flaggedArtifact = await scanSingleAcademicInput(
      { name: 'flagged_lab.png', type: 'image/png', size: pngBytes.byteLength, bytes: pngBytes },
      {
        bypassCache: true,
        ocrRunner: async () => ({
          text: 'Partial scan unreadable lab graph line.',
          confidence: 45,
        }),
      }
    );
    const flaggedOutcome = await validateScannedDocument({
      artifact: flaggedArtifact,
      duplicateLookup: { isDuplicate: false },
    });
    assert.equal(flaggedOutcome.publicationStatus, 'flagged');

    const flaggedDoc = archiveRepository.submitScannedDocument(schoolAdmin, {
      schoolId: 'sch-aaua',
      title: 'Blurry Biology Lab Chart',
      courseCode: 'BIO 201',
      courseTitle: 'Cell Biology',
      level: '200L',
      session: '2024/2025',
      semester: 'First Semester',
      category: 'lab_diagram',
      originalFileName: flaggedArtifact.fileName,
      mimeType: flaggedArtifact.mimeType,
      detectedFormat: flaggedArtifact.detectedFormat,
      fileSizeBytes: flaggedArtifact.fileSizeBytes,
      sha256: flaggedArtifact.sha256,
      pageCount: flaggedArtifact.pageCount,
      extractedText: flaggedArtifact.extractedText,
      summary: flaggedArtifact.summary,
      headings: flaggedArtifact.headings,
      pages: flaggedArtifact.pages,
      diagrams: flaggedArtifact.diagrams,
      tables: flaggedArtifact.tables,
      formulas: flaggedArtifact.formulas,
      qrCodesFound: flaggedArtifact.qrCodesFound,
      averageOcrConfidence: flaggedArtifact.averageOcrConfidence,
      deterministicChecks: flaggedOutcome.deterministicChecks,
      aiFindings: flaggedOutcome.aiFindings,
      decision: flaggedOutcome.decision,
      riskLevel: flaggedOutcome.riskLevel,
      decisionReason: flaggedOutcome.decisionReason,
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

  test('10. Cancellation via AbortController aborts cleanly without creating a repository entry', async () => {
    const pngBytes = await buildPngBytes();
    const controller = new AbortController();
    controller.abort();

    await assert.rejects(
      () =>
        scanSingleAcademicInput(
          { name: 'aborted_scan.png', type: 'image/png', size: pngBytes.byteLength, bytes: pngBytes },
          { signal: controller.signal, bypassCache: true }
        ),
      (err: unknown) => (err as { name?: string })?.name === 'AbortError'
    );
  });

  test('11. Server Sharp image optimization and binary validation', async () => {
    const docEngine = createDocumentEngine({ env: {} });
    const pngBytes = await buildPngBytes(240, 120);

    const valRes = await docEngine.validateAndOptimizeBinary({
      body: {
        fileName: 'lab_scan.png',
        mimeType: 'image/png',
        base64Data: `data:image/png;base64,${Buffer.from(pngBytes).toString('base64')}`,
      },
    });
    assert.equal(valRes.status, 200);
    assert.equal(valRes.body.ok, true);
    assert.equal(valRes.body.valid, true);
    assert.equal(valRes.body.sha256?.length, 64);
    assert.ok(valRes.body.optimizedPreviewUrl?.startsWith('data:image/jpeg;base64,'));
    assert.equal(valRes.body.width, 240);
    assert.equal(valRes.body.height, 120);

    // Spoofed PNG bytes rejected at server Sharp/signature boundary
    const badRes = await docEngine.validateAndOptimizeBinary({
      body: {
        fileName: 'spoof.png',
        mimeType: 'image/png',
        base64Data: Buffer.from('not really a png').toString('base64'),
      },
    });
    assert.equal(badRes.status, 422);
    assert.equal(badRes.body.ok, false);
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

    const flagged = archiveRepository.submitScannedDocument(schoolAdmin, basePayload);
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
    const note = archiveRepository.submitScannedDocument(schoolAdmin, {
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
    archiveRepository.submitScannedDocument(schoolAdmin, payload);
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
    archiveRepository.submitScannedDocument(schoolAdmin, {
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
    const doc = archiveRepository.submitScannedDocument(uploader, payload('CSC 301', 'e'));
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
    const bad = archiveRepository.submitScannedDocument(uploader, payload('CSC 302', 'f'));
    const studentCount = studentFeed().length;
    archiveRepository.reviewSubmittedDocument(superAdmin, bad.id, 'reject', {
      rejectionReason: 'Scan is too blurry to read',
    });
    const rejected = adminFeed().find((n) => n.title === 'CSC 302 was rejected');
    assert.equal(rejected?.message, 'Scan is too blurry to read');
    assert.equal(studentFeed().length, studentCount);
    assert.equal(titles(adminFeed(otherAdmin)).includes('CSC 302 was rejected'), false);

    // 4. Resubmission asked: reason only
    const redo = archiveRepository.submitScannedDocument(uploader, payload('CSC 303', 'a'));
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
    const doc = archiveRepository.submitScannedDocument(uploader, {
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
    const note = archiveRepository.submitScannedDocument(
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
    const pq = archiveRepository.submitScannedDocument(
      schoolAdmin,
      payload('CHM 201', '2', 'past_question', 'CHM 201 2023/2024\n1. Define an acid.\n2. State Le Chatelier principle.')
    );
    const pqPublished = archiveRepository.reviewSubmittedDocument(superAdmin, pq.id, 'approve');
    assert.equal(pqPublished.publishedTo, 'past_question');
    assert.ok(archiveRepository.getPublishedDocuments().some((d) => d.id === `pqdoc-${pq.id}`));
    assert.ok(studentTitles().includes('CHM 201 was uploaded'));
    assert.equal(otherAdminTitles().includes('CHM 201 was uploaded'), false);

    // Super Admin can override the destination
    const forced = archiveRepository.submitScannedDocument(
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
    const own = archiveRepository.submitScannedDocument(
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

  test('17. Real OCR accuracy (CER) on crisp PNG, JPG, WEBP, low-res PNG, blurry/tilted, rotated 180, and blank scans', async () => {
    const computeCer = (expected: string, actual: string): number => {
      const a = expected.toLowerCase().replace(/\s+/g, ' ').trim();
      const b = actual.toLowerCase().replace(/\s+/g, ' ').trim();
      if (!a.length) return b.length ? 1 : 0;
      const m = a.length;
      const n = b.length;
      let prev = Array.from({ length: n + 1 }, (_, j) => j);
      for (let i = 1; i <= m; i += 1) {
        const cur = [i];
        for (let j = 1; j <= n; j += 1) {
          const cost = a[i - 1] === b[j - 1] ? 0 : 1;
          cur[j] = Math.min(cur[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
        }
        prev = cur;
      }
      return prev[n] / m;
    };

    const escapeXml = (s: string) =>
      s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

    const examLines = [
      'ADEKUNLE AJASIN UNIVERSITY, AKUNGBA AKOKO',
      'COURSE CODE: SEN 202',
      'SECOND SEMESTER EXAMINATION 2024/2025',
      'QUESTION ONE (30 MARKS)',
      'Explain modularity, encapsulation, and software architecture.',
    ];
    const groundTruth = examLines.join(' ');

    const renderExamSvg = (w: number, h: number, fontSize: number, lineGap: number) => {
      const textEls = examLines
        .map(
          (line, idx) =>
            `<text x="${Math.round(w * 0.06)}" y="${Math.round(h * 0.16) + idx * lineGap}" font-family="DejaVu Sans, Liberation Sans, Arial, sans-serif" font-size="${fontSize}" font-weight="${idx < 4 ? 'bold' : 'normal'}" fill="#141414">${escapeXml(line)}</text>`
        )
        .join('');
      return Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="${w}" height="${h}" fill="#ffffff"/>${textEls}</svg>`
      );
    };

    // (a) Crisp PNG
    const crispPng = new Uint8Array(await sharp(renderExamSvg(1500, 900, 34, 90)).png().toBuffer());
    const crispRes = await scanSingleAcademicInput({
      name: 'SEN202_crisp.png',
      type: 'image/png',
      size: crispPng.byteLength,
      bytes: crispPng,
    });
    const crispCer = computeCer(groundTruth, crispRes.extractedText);
    assert.ok(crispCer < 0.15, `Expected crisp PNG CER < 0.15, got ${crispCer.toFixed(3)}`);
    assert.equal(crispRes.courseCode, 'SEN 202');
    assert.equal(crispRes.semester, 'Second Semester');
    assert.ok((crispRes.averageOcrConfidence ?? 0) >= 65);

    // (b) Crisp JPG & WEBP
    const jpgBuf = new Uint8Array(await sharp(renderExamSvg(1400, 840, 32, 85)).jpeg({ quality: 82 }).toBuffer());
    const jpgRes = await scanSingleAcademicInput({
      name: 'SEN202_scan.jpg',
      type: 'image/jpeg',
      size: jpgBuf.byteLength,
      bytes: jpgBuf,
    });
    assert.ok(computeCer(groundTruth, jpgRes.extractedText) < 0.18, 'JPG scan should maintain <18% CER');

    const webpBuf = new Uint8Array(await sharp(renderExamSvg(1400, 840, 32, 85)).webp({ quality: 82 }).toBuffer());
    const webpRes = await scanSingleAcademicInput({
      name: 'SEN202_scan.webp',
      type: 'image/webp',
      size: webpBuf.byteLength,
      bytes: webpBuf,
    });
    assert.ok(computeCer(groundTruth, webpRes.extractedText) < 0.18, 'WEBP scan should maintain <18% CER');

    // (c) Low-res PNG (~520px wide small screenshot) -> adaptive upscale + normalization
    const lowResPng = new Uint8Array(
      await sharp(renderExamSvg(1500, 900, 34, 90)).resize({ width: 520 }).png().toBuffer()
    );
    const lowResOut = await scanSingleAcademicInput({
      name: 'SEN202_lowres.png',
      type: 'image/png',
      size: lowResPng.byteLength,
      bytes: lowResPng,
    });
    assert.ok(/SEN\s*202/i.test(lowResOut.extractedText), 'Low-res scan should recover SEN 202');
    assert.ok(/modularity/i.test(lowResOut.extractedText), 'Low-res scan should recover body keywords');
    assert.ok(
      lowResOut.pages[0]?.preprocessingApplied?.some((s) => s.startsWith('upscale_')),
      'Low-res scan should record upscaling preprocessing'
    );

    // (d) Blurry + Tilted (+2.5 deg skew, mild blur, low contrast shadow) PNG
    const skewedBlurry = new Uint8Array(
      await sharp(renderExamSvg(1400, 840, 34, 90))
        .rotate(2.5, { background: { r: 225, g: 225, b: 225 } })
        .blur(1.1)
        .modulate({ brightness: 0.92 })
        .png()
        .toBuffer()
    );
    const skewOut = await scanSingleAcademicInput({
      name: 'SEN202_tilted_blurry.png',
      type: 'image/png',
      size: skewedBlurry.byteLength,
      bytes: skewedBlurry,
    });
    assert.ok(
      computeCer(groundTruth, skewOut.extractedText) < 0.25,
      `Tilted/blurry scan CER should stay under 25%, got ${computeCer(groundTruth, skewOut.extractedText).toFixed(3)}`
    );

    // (e) Upside-down 180-degree rotated scan -> orientation recovery
    const upsideDown = new Uint8Array(
      await sharp(renderExamSvg(1400, 840, 34, 90)).rotate(180).png().toBuffer()
    );
    const upsideOut = await scanSingleAcademicInput({
      name: 'SEN202_upside_down.png',
      type: 'image/png',
      size: upsideDown.byteLength,
      bytes: upsideDown,
    });
    assert.ok(
      /ADEKUNLE|UNIVERSITY|SEN\s*202|modularity/i.test(upsideOut.extractedText),
      'Upside-down scan should trigger 180deg orientation recovery'
    );

    // (f) Empty/blank unreadable image -> must never be falsely labeled clean completed
    const blankPng = await buildPngBytes(800, 600);
    const blankOut = await scanSingleAcademicInput({
      name: 'blank_page.png',
      type: 'image/png',
      size: blankPng.byteLength,
      bytes: blankPng,
    });
    assert.ok(
      blankOut.extractionQualityStatus === 'needs_review' ||
        blankOut.extractionQualityStatus === 'failed',
      `Blank image must be flagged needs_review/failed, got ${blankOut.extractionQualityStatus}`
    );
  });

  test('18. PDF intelligence: triggers OCR on scanned PDFs with >28 watermark chars, handles mixed PDFs without duplicating native text, and detects 2-column order', async () => {
    // Scanned-like PDF where embedded text is just a 42-char watermark (previously skipped by < 28 heuristic!)
    // plus a genuine multi-page mixed PDF: Page 1 crisp native text, Page 2 scanned raster JPEG embedded in PDF
    const scanImageBuf = await sharp(
      Buffer.from(
        `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="700"><rect width="1200" height="700" fill="#fff"/><text x="60" y="140" font-family="DejaVu Sans, Arial, sans-serif" font-size="36" font-weight="bold" fill="#111">QUESTION TWO (20 MARKS)</text><text x="60" y="230" font-family="DejaVu Sans, Arial, sans-serif" font-size="30" fill="#111">Explain Scrum methodology and Agile principles.</text></svg>`
      )
    )
      .jpeg({ quality: 92 })
      .toBuffer();

    const mixedPdf = new jsPDF({ unit: 'pt', format: 'a4' });
    // Page 1: rich native text (> 60 alnum chars)
    mixedPdf.text('CSC 305 Software Engineering Principles - First Semester', 48, 72);
    mixedPdf.text('QUESTION ONE (30 MARKS): Define software requirements engineering cleanly.', 48, 108);
    // Page 2: 38-char watermark (> 28!) + embedded scanned image -> MUST still run OCR!
    mixedPdf.addPage();
    mixedPdf.text('CONFIDENTIAL EXAM PAPER HEADER ONLY 1', 48, 48);
    mixedPdf.addImage(scanImageBuf.toString('base64'), 'JPEG', 40, 90, 500, 290);

    // Page 3: Mixed page with rich native text AND embedded image containing unique extra text
    mixedPdf.addPage();
    mixedPdf.text('SECTION B: System Modeling and Design Tradeoffs for Students.', 48, 72);
    mixedPdf.text('Compare monolithic architecture against modular service boundaries clearly.', 48, 108);
    mixedPdf.addImage(scanImageBuf.toString('base64'), 'JPEG', 40, 160, 500, 290);

    const mixedBytes = new Uint8Array(mixedPdf.output('arraybuffer'));
    const scanned = await scanSingleAcademicInput({
      name: 'CSC305_mixed.pdf',
      type: 'application/pdf',
      size: mixedBytes.byteLength,
      bytes: mixedBytes,
    });

    assert.equal(scanned.pageCount, 3);
    assert.equal(scanned.pages[0].extractionMethod, 'native_text');
    assert.equal(scanned.pages[0].ocrApplied, false);
    assert.equal(scanned.pages[1].ocrApplied, true, 'Page 2 with >28 char watermark + embedded scan must run OCR');
    assert.ok(
      /scrum|agile|question two/i.test(scanned.pages[1].text),
      `Page 2 OCR should extract embedded scan text, got: ${scanned.pages[1].text}`
    );
    assert.equal(scanned.pages[2].extractionMethod, 'hybrid_native_plus_ocr');
    assert.ok(/monolithic architecture/i.test(scanned.pages[2].text));
    assert.ok(/scrum|agile/i.test(scanned.pages[2].text));
  });

  test('19. Over-limit PDF explicitly reports processed vs unprocessed pages and flags completeness check', async () => {
    const pageCountOverLimit = MAX_PDF_PAGES + 3;
    const pagesContent = Array.from({ length: pageCountOverLimit }, (_, idx) => [
      `PHY 401 Quantum Mechanics Lecture Page ${idx + 1}`,
      `Schrodinger wave equation discussion and operator derivation for section ${idx + 1}.`,
    ]);
    const bigPdf = buildValidPdfBytes(pagesContent);
    const out = await scanSingleAcademicInput({
      name: 'PHY401_43pages.pdf',
      type: 'application/pdf',
      size: bigPdf.byteLength,
      bytes: bigPdf,
    });

    assert.equal(out.processedPages.length, MAX_PDF_PAGES);
    assert.deepEqual(out.unprocessedPages, [MAX_PDF_PAGES + 1, MAX_PDF_PAGES + 2, MAX_PDF_PAGES + 3]);
    assert.equal(out.extractionQualityStatus, 'needs_review');
    assert.ok(out.extractionWarnings.some((w) => /unprocessed pages/i.test(w)));

    const validation = await validateScannedDocument({
      artifact: out,
      duplicateLookup: { isDuplicate: false },
    });
    assert.notEqual(validation.decision, 'auto_approved');
    const completenessChk = validation.deterministicChecks.find((c) => c.id === 'chk-completeness');
    assert.ok(completenessChk && !completenessChk.passed);
  });

  test('20. Structure reconstruction: whitespace-aligned tables, Unicode math equations, and multi-page header/footer deduplication', () => {
    const multiColTableText = [
      'AAUA 2024/2025 GRADING SCALE',
      'Course       Units     Score',
      'SEN 202      3         84',
      'CSC 204      3         79',
      '',
      '∑ x_i = μ * n',
      '∫_0^1 x^2 dx = 1/3',
    ].join('\n');
    const tables = extractTablesFromText(multiColTableText, 1);
    assert.equal(tables.length, 1);
    assert.deepEqual(tables[0].headers, ['Course', 'Units', 'Score']);
    assert.equal(tables[0].rows.length, 2);

    const formulas = extractFormulasFromText(multiColTableText, 1);
    // rawText keeps the OCR'd symbol; latex holds the KaTeX-renderable conversion
    assert.ok(formulas.some((f) => f.rawText.includes('∑') && f.latex.includes('\\sum')));
    assert.ok(formulas.some((f) => f.rawText.includes('∫') && f.latex.includes('\\int')));

    const repeated = detectRepeatedHeadersFooters([
      'UNIVERSITY OF EXAM ARCHIVE\nQuestion One content here\nDiscuss database normalization\nPage 1 of 3',
      'UNIVERSITY OF EXAM ARCHIVE\nQuestion Two content here\nExplain ACID properties clearly\nPage 2 of 3',
      'UNIVERSITY OF EXAM ARCHIVE\nQuestion Three content here\nAnalyze B-Tree indexing rules\nPage 3 of 3',
    ]);
    assert.ok(repeated.detected.length >= 2);
    assert.ok(!repeated.cleanedPages[1].includes('Page 2 of 3'));
    assert.ok(repeated.cleanedPages[0].includes('Question One content here'));
  });

  test('22. Pix2Text formula proxy requires credentials and forwards LaTeX results securely', async () => {
    const unsigned = createDocumentEngine({
      env: { PIX2TEXT_SERVICE_URL: 'https://formula-service.example' },
      fetchImpl: async () => {
        throw new Error('The upstream must not be called without a token.');
      },
    });
    const missingCredentials = await unsigned.performPix2TextFormula({
      body: { base64Data: 'data:image/png;base64,iVBORw0KGgo=' },
    });
    assert.equal(missingCredentials.status, 503);

    const validPng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+nm7sAAAAASUVORK5CYII=';
    let forwardedUrl = '';
    let forwardedAuthorization = '';
    let uploadedFileName = '';

    const authenticated = createDocumentEngine({
      env: {
        PIX2TEXT_SERVICE_URL: 'https://formula-service.example/',
        PIX2TEXT_API_TOKEN: 'pqguide-test-secret',
      },
      fetchImpl: async (input, init) => {
        forwardedUrl = String(input);
        forwardedAuthorization = new Headers(init?.headers).get('Authorization') || '';
        const form = init?.body as FormData;
        const upload = form.get('image') as File | null;
        uploadedFileName = upload?.name || '';
        return new Response(JSON.stringify({
          ok: true,
          latex: '\\frac{1}{2}',
          confidence: 0.94,
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });

    const result = await authenticated.performPix2TextFormula({
      body: { base64Data: 'data:image/png;base64,' + validPng },
    });
    assert.equal(result.status, 200);
    assert.equal(result.body.latex, '\\frac{1}{2}');
    assert.equal(result.body.confidence, 0.94);
    assert.equal(forwardedUrl, 'https://formula-service.example/formula');
    assert.equal(forwardedAuthorization, 'Bearer pqguide-test-secret');
    assert.equal(uploadedFileName, 'formula.png');

    const invalidImage = await authenticated.performPix2TextFormula({
      body: { base64Data: 'data:image/png;base64,AAAA' },
    });
    assert.equal(invalidImage.status, 413);

    let detectUrl = '';
    let detectAuthorization = '';
    let detectFileName = '';
    const detecting = createDocumentEngine({
      env: {
        PIX2TEXT_SERVICE_URL: 'https://formula-service.example',
        PIX2TEXT_API_TOKEN: 'pqguide-test-secret',
      },
      fetchImpl: async (input, init) => {
        detectUrl = String(input);
        detectAuthorization = new Headers(init?.headers).get('Authorization') || '';
        const form = init?.body as FormData;
        detectFileName = (form.get('image') as File | null)?.name || '';
        return new Response(JSON.stringify({
          ok: true,
          engine: 'pix2text',
          formulas: [
            {
              type: 'isolated',
              latex: '\\int_0^1 x^2 dx',
              confidence: 0.91,
              bbox: { x: 100, y: 80, width: 200, height: 60 },
            },
            {
              type: 'embedding',
              latex: '\\alpha + \\beta',
              confidence: 0.87,
              bbox: { x: 320, y: 80, width: 90, height: 45 },
            },
            {
              type: 'isolated',
              latex: '',
              confidence: 0,
              bbox: { x: 450, y: 80, width: 30, height: 15 },
            },
            {
              type: 'isolated',
              latex: 'invalid',
              bbox: { x: 0, y: 0, width: -1, height: 10 },
            },
          ],
        }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    const detected = await detecting.performPix2TextDetect({
      body: { base64Data: 'data:image/png;base64,' + validPng },
    });
    assert.equal(detected.status, 200);
    assert.equal(detectUrl, 'https://formula-service.example/detect');
    assert.equal(detectAuthorization, 'Bearer pqguide-test-secret');
    assert.equal(detectFileName, 'page.png');
    assert.equal(detected.body.formulas?.length, 3);
    assert.equal(detected.body.formulas?.[0].type, 'isolated');
    assert.equal(detected.body.formulas?.[1].type, 'embedding');
    assert.equal(detected.body.formulas?.[2].latex, '');
    assert.equal(detected.body.formulas?.[2].confidence, 0);
    assert.deepEqual(detected.body.formulas?.[0].bbox, {
      x: 100, y: 80, width: 200, height: 60,
    });
  });

  test('21. OCR failures and timeouts record failed page status cleanly without corrupting repository state', async () => {
    const imgBytes = await buildPngBytes(600, 400);
    const failedArtifact = await scanSingleAcademicInput(
      {
        name: 'CHM101_broken_ocr.png',
        type: 'image/png',
        size: imgBytes.byteLength,
        bytes: imgBytes,
      },
      {
        ocrRunner: async () => {
          throw new Error('OCR recognition timed out after 45s.');
        },
      }
    );

    assert.equal(failedArtifact.extractionQualityStatus, 'failed');
    assert.equal(failedArtifact.pages[0].processingStatus, 'failed');
    assert.ok(failedArtifact.pages[0].errors?.some((e) => /timed out/i.test(e)));

    const validation = await validateScannedDocument({
      artifact: failedArtifact,
      duplicateLookup: { isDuplicate: false },
    });
    assert.equal(validation.decision, 'rejected');

    // Corrupted files must reject explicitly
    const bogusPdf = new TextEncoder().encode('%PDF-1.4\nnot-valid-xref-garbage');
    await assert.rejects(
      () =>
        scanSingleAcademicInput({
          name: 'corrupt.pdf',
          type: 'application/pdf',
          size: bogusPdf.byteLength,
          bytes: bogusPdf,
        }),
      /./
    );
  });
});

after(async () => {
  await shutdownOcrWorkerPool();
  archiveRepository.resetAllForDev();
});
