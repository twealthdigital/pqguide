import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test, { describe } from 'node:test';
import JSZip from 'jszip';
import { jsPDF } from 'jspdf';
import type { AuthenticatedUser } from '../src/core/types.ts';
import { MAX_PREVIOUS_ORIGINALS, archiveRepository } from '../src/services/archiveRepository.ts';
import { intakeCleanDocument } from '../src/services/intake/documentIntake.ts';
import {
  documentStorageAdapter,
  type DocumentBinaryPayload,
  type DocumentStorageAdapter,
} from '../src/services/intelligence/storageAdapter.ts';

/**
 * Step 11: the original uploaded file is kept exactly as uploaded.
 */

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

const PNG = new Uint8Array(
  Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64'
  )
);

function pdf(lines: string[][]): Uint8Array {
  const doc = new jsPDF({ unit: 'pt', format: 'a4' });
  lines.forEach((page, i) => {
    if (i > 0) doc.addPage();
    page.forEach((l, n) => doc.text(l, 48, 60 + n * 22));
  });
  return new Uint8Array(doc.output('arraybuffer'));
}

async function docx(paragraphs: string[]): Promise<Uint8Array> {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>');
  zip.file(
    'word/document.xml',
    `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs
      .map((p) => `<w:p><w:r><w:t>${p}</w:t></w:r></w:p>`)
      .join('')}</w:body></w:document>`
  );
  return new Uint8Array(await zip.generateAsync({ type: 'uint8array' }));
}

const enc = (s: string) => new TextEncoder().encode(s);

async function storedBytes(key: string): Promise<Uint8Array> {
  const s = await documentStorageAdapter.getBinary(key);
  assert.ok(s?.bytes, `no stored bytes for ${key}`);
  return s!.bytes!;
}

describe('Step 11: every supported format is stored byte for byte', () => {
  const cases: Array<[string, string, () => Promise<Uint8Array> | Uint8Array]> = [
    ['paper.pdf', 'application/pdf', () => pdf([['CSC 101', '1. Define an algorithm.'], ['2. State two uses of a stack.']])],
    ['notes.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', () => docx(['Week 1 notes', 'Week 2 notes'])],
    ['figure.png', 'image/png', () => PNG],
    ['notes.txt', 'text/plain', () => enc('Line one\r\nLine two with trailing spaces   \r\n\r\n')],
    ['readme.md', 'text/markdown', () => enc('# Title\n\n* item\n')],
    ['marks.csv', 'text/csv', () => enc('id,score\n1,70\n2,85\n')],
  ];

  for (const [name, type, make] of cases) {
    test(`${name}: stored bytes, size and SHA-256 equal the upload`, async () => {
      const bytes = await make();
      const before = sha(bytes);
      const r = await intakeCleanDocument({ name, type }, bytes, `doc-${name}`);
      assert.equal(r.ok, true, name);
      if (!r.ok) return;
      assert.equal(r.result.sha256, before);
      assert.equal(r.result.fileSizeBytes, bytes.byteLength);
      assert.equal(r.result.mimeType, type);
      const stored = await storedBytes(r.result.originalStorageRef.key);
      assert.equal(stored.byteLength, bytes.byteLength);
      assert.equal(sha(stored), before);
      // Intake itself never altered the caller's buffer either.
      assert.equal(sha(bytes), before);
    });
  }

  test('text files keep their exact characters, line endings and spacing', async () => {
    const bytes = enc('A\r\nB  \r\n\r\n\tC');
    const r = await intakeCleanDocument({ name: 'raw.txt', type: 'text/plain' }, bytes, 'doc-raw');
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.equal(new TextDecoder().decode(await storedBytes(r.result.originalStorageRef.key)), 'A\r\nB  \r\n\r\n\tC');
  });

  test('the original is saved even when its text cannot be read', async () => {
    const bytes = enc('%PDF-1.4\n% not a readable document\n%%EOF');
    const r = await intakeCleanDocument({ name: 'broken.pdf', type: 'application/pdf' }, bytes, 'doc-broken');
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.match(r.result.notes.join(' '), /original was still saved/i);
    assert.equal(sha(await storedBytes(r.result.originalStorageRef.key)), sha(bytes));
  });

  test('changing the caller buffer afterwards does not change the stored original', async () => {
    const bytes = pdf([['MTH 101', '1. Differentiate x squared.']]);
    const before = sha(bytes);
    const r = await intakeCleanDocument({ name: 'm.pdf', type: 'application/pdf' }, bytes, 'doc-mutate');
    assert.equal(r.ok, true);
    if (!r.ok) return;
    bytes.fill(0);
    assert.equal(sha(await storedBytes(r.result.originalStorageRef.key)), before);
  });

  test('uploading the same file name twice keeps both copies', async () => {
    const a = enc('first version');
    const b = enc('second version');
    const ra = await intakeCleanDocument({ name: 'same.txt', type: 'text/plain' }, a, 'doc-same-a');
    const rb = await intakeCleanDocument({ name: 'same.txt', type: 'text/plain' }, b, 'doc-same-b');
    assert.ok(ra.ok && rb.ok);
    if (!ra.ok || !rb.ok) return;
    assert.notEqual(ra.result.originalStorageRef.key, rb.result.originalStorageRef.key);
    assert.equal(sha(await storedBytes(ra.result.originalStorageRef.key)), sha(a));
    assert.equal(sha(await storedBytes(rb.result.originalStorageRef.key)), sha(b));
  });
});

describe('Step 11: a lost or damaged save is never treated as success', () => {
  function fakeAdapter(
    behaviour: { put?: 'ok' | 'throw'; get?: 'same' | 'other' | 'null' } = {}
  ) {
    const deleted: string[] = [];
    const store = new Map<string, Uint8Array>();
    const adapter: DocumentStorageAdapter = {
      kind: 'indexeddb',
      async putBinary(p) {
        if (behaviour.put === 'throw') throw new Error('The original file could not be saved on this device.');
        const key = `originals/${p.docId}/x`;
        store.set(key, p.bytes!);
        return { adapter: 'indexeddb', key, sizeBytes: p.bytes!.byteLength, mimeType: p.mimeType, storedAt: new Date().toISOString() };
      },
      async getBinary(key): Promise<DocumentBinaryPayload | null> {
        if (behaviour.get === 'null') return null;
        const bytes = store.get(key);
        if (!bytes) return null;
        const out = behaviour.get === 'other' ? Uint8Array.from([...bytes].reverse().concat([1])) : bytes;
        return { key, bytes: out, mimeType: 'text/plain', sizeBytes: out.byteLength, storedAt: 'now' };
      },
      async deleteBinary(key) {
        deleted.push(key);
        store.delete(key);
      },
    };
    return { adapter, deleted, store };
  }
  const file = { name: 'a.txt', type: 'text/plain' };

  test('a failed write rejects the upload with a clear message', async () => {
    const { adapter } = fakeAdapter({ put: 'throw' });
    const r = await intakeCleanDocument(file, enc('hello'), 'd1', { adapter, requireDurableStorage: true });
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.error, /could not be saved/);
  });

  test('a stored copy that differs from the upload is rejected and removed', async () => {
    const { adapter, deleted } = fakeAdapter({ get: 'other' });
    const r = await intakeCleanDocument(file, enc('hello world'), 'd2', { adapter, requireDurableStorage: true });
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.error, /could not be verified/);
    assert.equal(deleted.length, 1);
  });

  test('a stored copy that cannot be read back is rejected and removed', async () => {
    const { adapter, deleted } = fakeAdapter({ get: 'null' });
    const r = await intakeCleanDocument(file, enc('hello'), 'd3', { adapter, requireDurableStorage: true });
    assert.equal(r.ok, false);
    assert.equal(deleted.length, 1);
  });

  test('a matching stored copy passes verification', async () => {
    const { adapter, deleted } = fakeAdapter();
    const r = await intakeCleanDocument(file, enc('hello'), 'd4', { adapter, requireDurableStorage: true });
    assert.equal(r.ok, true);
    assert.equal(deleted.length, 0);
  });

  test('even without a durable requirement, a corrupted copy is rejected', async () => {
    const { adapter } = fakeAdapter({ get: 'other' });
    const r = await intakeCleanDocument(file, enc('hello world'), 'd5', { adapter, requireDurableStorage: false });
    assert.equal(r.ok, false);
  });

  test('the durable flag is passed to the adapter', async () => {
    let seen: boolean | undefined;
    const { adapter } = fakeAdapter();
    const original = adapter.putBinary.bind(adapter);
    adapter.putBinary = async (p) => {
      seen = p.requireDurable;
      return original(p);
    };
    await intakeCleanDocument(file, enc('hello'), 'd6', { adapter, requireDurableStorage: true });
    assert.equal(seen, true);
  });

  test('the real adapter refuses to pretend: with no browser storage, durable saves fail and leave nothing', async () => {
    const r = await intakeCleanDocument(file, enc('hello'), 'd7', { requireDurableStorage: true });
    assert.equal(r.ok, false);
    if (!r.ok) assert.match(r.error, /cannot keep files between visits/);
  });

  test('the real adapter bypassCache reads only persistent storage', async () => {
    const ref = await documentStorageAdapter.putBinary({
      folder: 'originals', docId: 'd8', fileName: 'x.txt', mimeType: 'text/plain', bytes: enc('x'),
    });
    assert.ok(await documentStorageAdapter.getBinary(ref.key));
    assert.equal(await documentStorageAdapter.getBinary(ref.key, { bypassCache: true }), null);
  });
});

function schoolAdmin(): AuthenticatedUser {
  return {
    id: 'usr-sadmin-p', fullName: 'Dr. Femi Ogunleye', email: 'exam@aaua.edu.ng', role: 'school_admin',
    status: 'active', isEmailVerified: true, matricNumber: 'STAFF-01', department: 'Exams', faculty: 'Senate',
    level: '500L', assignedSchoolId: 'sch-aaua', assignedSchoolCode: 'AAUA', createdAt: '2026-01-10T10:00:00.000Z',
  } as AuthenticatedUser;
}
function superAdmin(): AuthenticatedUser {
  return {
    id: 'usr-super-p', fullName: 'Fortune Adeola', email: 'fortune@pqguide.test', role: 'super_admin',
    status: 'active', isEmailVerified: true, matricNumber: 'PQG-01', department: 'Control', faculty: 'Central',
    level: '500L', createdAt: '2026-01-10T10:00:00.000Z',
  } as AuthenticatedUser;
}

async function submit(
  actor: AuthenticatedUser,
  name: string,
  content: string,
  docId: string,
  replaceDocId?: string
) {
  const bytes = enc(content);
  const intake = await intakeCleanDocument({ name, type: 'text/plain' }, bytes, docId);
  assert.equal(intake.ok, true);
  if (!intake.ok) throw new Error('intake failed');
  const a = intake.result;
  const record = archiveRepository.submitAcademicDocument(actor, {
    id: docId,
    schoolId: 'sch-aaua',
    title: 'CSC 301 Notes',
    courseCode: 'CSC 301',
    courseTitle: 'Operating Systems',
    level: '300L',
    session: '2024/2025',
    semester: 'First Semester',
    category: 'lecture_note',
    originalFileName: a.fileName,
    mimeType: a.mimeType,
    detectedFormat: a.detectedFormat,
    fileSizeBytes: a.fileSizeBytes,
    sha256: a.sha256,
    pageCount: a.pageCount,
    extractedText: a.extractedText,
    originalFileRef: a.originalStorageRef,
    summary: '',
    headings: [],
    decision: 'auto_approved',
    riskLevel: 'low',
    replaceDocId,
  });
  return { record, bytes };
}

describe('Step 11: updating or publishing a document never discards an original', () => {
  test('replacing a file keeps the earlier original, byte for byte, in order', async () => {
    const admin = schoolAdmin();
    const v1 = await submit(admin, 'notes.txt', 'Version one of the notes', 'adoc-keep-1');
    const v2 = await submit(admin, 'notes-v2.txt', 'Version two, corrected', 'adoc-keep-2', v1.record.id);
    const v3 = await submit(admin, 'notes-v3.txt', 'Version three, final', 'adoc-keep-3', v1.record.id);

    const current = archiveRepository.getSnapshot().academicDocuments.find((d) => d.id === v1.record.id)!;
    assert.equal(current.sha256, sha(v3.bytes));
    assert.deepEqual(current.previousOriginals?.map((p) => p.originalFileName), ['notes.txt', 'notes-v2.txt']);
    assert.deepEqual(current.previousOriginals?.map((p) => p.sha256), [sha(v1.bytes), sha(v2.bytes)]);
    for (const [prev, original] of [[current.previousOriginals![0], v1.bytes], [current.previousOriginals![1], v2.bytes]] as const) {
      assert.equal(sha(await storedBytes(prev.originalFileRef!.key)), sha(original));
      assert.ok(prev.replacedAt);
      assert.equal(prev.replacedByName, 'Dr. Femi Ogunleye');
    }
    assert.equal(sha(await storedBytes(current.originalFileRef!.key)), sha(v3.bytes));
  });

  test('the list of earlier originals is capped without touching the files', async () => {
    const admin = schoolAdmin();
    const first = await submit(admin, 'cap.txt', 'cap 0', 'adoc-cap-0');
    for (let i = 1; i <= MAX_PREVIOUS_ORIGINALS + 2; i += 1) {
      await submit(admin, `cap-${i}.txt`, `cap ${i}`, `adoc-cap-${i}`, first.record.id);
    }
    const current = archiveRepository.getSnapshot().academicDocuments.find((d) => d.id === first.record.id)!;
    assert.equal(current.previousOriginals?.length, MAX_PREVIOUS_ORIGINALS);
    assert.equal(current.previousOriginals?.[MAX_PREVIOUS_ORIGINALS - 1].originalFileName, `cap-${MAX_PREVIOUS_ORIGINALS + 1}.txt`);
  });

  test('editing details and publishing leave the original file untouched', async () => {
    const admin = schoolAdmin();
    const sup = superAdmin();
    const up = await submit(admin, 'publish.txt', '1. Define a process.\n2. Define a thread.', 'adoc-pub-1');
    const before = { ref: up.record.originalFileRef, sha: up.record.sha256, name: up.record.originalFileName, size: up.record.fileSizeBytes };

    archiveRepository.updateAcademicDocumentDetails(admin, up.record.id, { title: 'Renamed notes', courseTitle: 'OS' });
    archiveRepository.reviewSubmittedDocument(sup, up.record.id, 'approve');

    const after = archiveRepository.getSnapshot().academicDocuments.find((d) => d.id === up.record.id)!;
    assert.deepEqual(
      { ref: after.originalFileRef, sha: after.sha256, name: after.originalFileName, size: after.fileSizeBytes },
      before
    );
    assert.equal(sha(await storedBytes(after.originalFileRef!.key)), sha(up.bytes));
  });
});
