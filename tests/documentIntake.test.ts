import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, test } from 'node:test';
import JSZip from 'jszip';
import { jsPDF } from 'jspdf';
import { intakeCleanDocument } from '../src/services/intake/documentIntake.ts';
import { extractQuestionsFromText } from '../src/services/intake/questionText.ts';
import {
  processUploadedDocument,
  processUploadedStudyMaterial,
} from '../src/services/documentProcessor.ts';
import { documentStorageAdapter } from '../src/services/intelligence/storageAdapter.ts';

const ROOT = new URL('..', import.meta.url).pathname;

function pdfBytes(pages: string[][]): Uint8Array {
  const doc = new jsPDF({ unit: 'pt', format: 'a4' });
  pages.forEach((lines, i) => {
    if (i > 0) doc.addPage();
    lines.forEach((line, n) => doc.text(line, 48, 60 + n * 22));
  });
  return new Uint8Array(doc.output('arraybuffer'));
}

async function docxBytes(paragraphs: string[]): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>');
  zip.file(
    'word/document.xml',
    `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs
      .map((p) => `<w:p><w:r><w:t>${p.replace(/&/g, '&amp;')}</w:t></w:r></w:p>`)
      .join('')}</w:body></w:document>`
  );
  return new Uint8Array(await zip.generateAsync({ type: 'uint8array' }));
}

const PNG_1X1 = new Uint8Array(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  )
);

describe('Clean-document intake (no OCR, no reconstruction)', () => {
  test('PDF: text layer is read for every page and the page count is real', async () => {
    const bytes = pdfBytes([
      ['GST 101 Use of English', '1. Explain the concept of concord in English grammar.'],
      ['2. Describe how skimming differs from scanning when reading.'],
      ['3. Discuss the structure of a formal letter and its main parts.'],
    ]);
    const r = await intakeCleanDocument({ name: 'gst101.pdf', type: 'application/pdf' }, bytes, 'd-pdf');
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.result.pageCount, 3);
    assert.equal(r.result.detectedFormat, 'pdf');
    assert.match(r.result.extractedText, /concord/);
    assert.match(r.result.extractedText, /skimming/);
    assert.match(r.result.extractedText, /formal letter/);
  });

  test('DOCX: paragraphs are read in order and XML entities are decoded', async () => {
    const bytes = await docxBytes(['MTH 101 Calculus', '1. Evaluate the integral of x & y dx.', '2. State the mean value theorem.']);
    const r = await intakeCleanDocument({ name: 'mth101.docx' }, bytes, 'd-docx');
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.deepEqual(r.result.extractedText.split('\n'), [
      'MTH 101 Calculus',
      '1. Evaluate the integral of x & y dx.',
      '2. State the mean value theorem.',
    ]);
  });

  test('the original file is stored byte for byte and fingerprinted', async () => {
    const bytes = pdfBytes([['PHY 101', '1. Define velocity and give its SI unit.']]);
    const r = await intakeCleanDocument({ name: 'phy101.pdf', type: 'application/pdf' }, bytes, 'd-orig');
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.result.sha256, createHash('sha256').update(bytes).digest('hex'));
    assert.equal(r.result.fileSizeBytes, bytes.byteLength);
    const stored = await documentStorageAdapter.getBinary(r.result.originalStorageRef.key);
    assert.ok(stored?.bytes);
    assert.deepEqual(Buffer.from(stored!.bytes!), Buffer.from(bytes));
  });

  test('images are stored as uploaded and no text is invented from them', async () => {
    const r = await intakeCleanDocument({ name: 'scan.png', type: 'image/png' }, PNG_1X1, 'd-img');
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.result.detectedFormat, 'image');
    assert.equal(r.result.extractedText, '');
    assert.match(r.result.notes.join(' '), /No text is read from them/);
    const stored = await documentStorageAdapter.getBinary(r.result.originalStorageRef.key);
    assert.deepEqual(Buffer.from(stored!.bytes!), Buffer.from(PNG_1X1));
  });

  test('a PDF with no text layer is still saved and the uploader is told', async () => {
    const bytes = pdfBytes([[]]);
    const r = await intakeCleanDocument({ name: 'blank.pdf', type: 'application/pdf' }, bytes, 'd-blank');
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(r.result.extractedText.trim(), '');
    assert.match(r.result.notes.join(' '), /No readable text/);
  });

  test('ZIP archives, disguised files and oversized files are rejected', async () => {
    const zip = await new JSZip().file('a.txt', 'hello').generateAsync({ type: 'uint8array' });
    const z = await intakeCleanDocument({ name: 'bundle.zip' }, zip, 'd-zip');
    assert.equal(z.ok, false);
    if (!z.ok) assert.match(z.error, /ZIP archives are not accepted/);

    const exe = new TextEncoder().encode('MZ\u0090\u0000fake executable');
    const e = await intakeCleanDocument({ name: 'paper.pdf', type: 'application/pdf' }, exe, 'd-exe');
    assert.equal(e.ok, false);

    const big = await intakeCleanDocument(
      { name: 'huge.pdf', type: 'application/pdf', size: 40 * 1024 * 1024 },
      pdfBytes([['x']]),
      'd-big'
    );
    assert.equal(big.ok, false);
    if (!big.ok) assert.match(big.error, /exceeds the \d+ MB limit/);
  });

  test('a DOCX carrying macros is rejected', async () => {
    const zip = new JSZip();
    zip.file('[Content_Types].xml', '<Types/>');
    zip.file('word/document.xml', '<w:document xmlns:w="x"><w:body/></w:document>');
    zip.file('word/vbaProject.bin', 'macro');
    const bytes = new Uint8Array(await zip.generateAsync({ type: 'uint8array' }));
    const r = await intakeCleanDocument({ name: 'macro.docx' }, bytes, 'd-macro');
    assert.equal(r.ok, false);
  });
});

describe('Question text and manager-form helpers', () => {
  test('only numbered question lines are picked up', () => {
    const q = extractQuestionsFromText(
      [
        'ADEKUNLE AJASIN UNIVERSITY',
        'Instructions: answer all questions.',
        '1. Explain the concept of concord in English grammar.',
        'Question 2 Describe how skimming differs from scanning.',
        '3) State two advantages of cloud storage for students.',
        'Time allowed: 2 hours',
      ].join('\n')
    );
    assert.equal(q.length, 3);
    assert.ok(q.every((l) => !/Instructions|Time allowed/.test(l)));
  });

  test('past-question form suggestions come from the file name and text only', async () => {
    const text = '1. Explain the concept of concord in English grammar.\n2. Describe how skimming differs from scanning.';
    const file = new File([text], 'GST101_2023-2024.txt', { type: 'text/plain' });
    const r = await processUploadedDocument(file);
    assert.equal(r.suggestedCourseCode, 'GST 101');
    assert.equal(r.suggestedSession, '2023/2024');
    assert.equal(r.suggestedQuestions.length, 2);
    assert.equal(r.reconstructedPages, undefined);
  });

  test('study-material form suggestions never claim OCR or reconstruction', async () => {
    const file = new File(['Process scheduling\nRound robin gives each process a time slice.'], 'CSC301_notes.txt', {
      type: 'text/plain',
    });
    const r = await processUploadedStudyMaterial(file);
    assert.equal(r.suggestedCourseCode, 'CSC 301');
    assert.equal(r.reconstructedPages, undefined);
    assert.doesNotMatch(r.processingSummary, /OCR|reconstruct|scan/i);
  });
});

describe('Step 10: the scanner and reconstruction stack is gone', () => {
  const walk = (dir: string, out: string[] = []): string[] => {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name === 'dist' || name.startsWith('.')) continue;
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full, out);
      else if (/\.(ts|tsx)$/.test(name)) out.push(full);
    }
    return out;
  };

  test('removed files stay removed', () => {
    for (const f of [
      'src/services/intelligence/documentScannerEngine.ts',
      'src/services/intelligence/layoutReconstructor.ts',
      'src/services/intelligence/ocrEngine.ts',
      'src/services/intelligence/ocrRouter.ts',
      'src/services/intelligence/validationEngine.ts',
      'src/components/academic/EditableDocumentCanvas.tsx',
      'server/documentService.ts',
      'server/suryaOcrService.ts',
      'server/geminiVisionService.ts',
      'api/documents',
      'surya-service',
      'services/pix2text',
    ]) {
      assert.equal(existsSync(join(ROOT, f)), false, f);
    }
  });

  test('no source file uses OCR engines, scanner entry points or the document OCR routes', () => {
    const banned =
      /from ['"]tesseract|from ['"]jsqr|from ['"]sharp|scanSingleAcademicInput|layoutReconstructor|documentScannerEngine|\/api\/documents\/|suryaOcr|geminiVision|pix2text/i;
    const offenders = [...walk(join(ROOT, 'src')), ...walk(join(ROOT, 'server')), ...walk(join(ROOT, 'api')), join(ROOT, 'server.ts')]
      .filter((f) => banned.test(readFileSync(f, 'utf8')))
      .map((f) => relative(ROOT, f));
    assert.deepEqual(offenders, []);
  });

  test('OCR packages are no longer dependencies', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
    const all = { ...pkg.dependencies, ...pkg.devDependencies };
    for (const name of ['tesseract.js', '@tesseract.js-data/eng', '@tesseract.js-data/yor', 'jsqr', 'sharp']) {
      assert.equal(name in all, false, name);
    }
  });

  test('the upload screen stores the original and never calls a scanner', () => {
    const screen = readFileSync(join(ROOT, 'src/screens/DocumentUploadScreen.tsx'), 'utf8');
    assert.match(screen, /intakeCleanDocument/);
    assert.match(screen, /originalFileRef: r\.originalStorageRef/);
    assert.doesNotMatch(screen, /scan|OCR|reconstruct/i);
  });
});
