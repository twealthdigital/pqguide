import JSZip from 'jszip';
import type { AcademicDocFormat, StorageObjectRef } from '../../core/types';
import { sanitizePlainText } from '../../core/security';
import {
  MAX_PDF_PAGES,
  MAX_UPLOAD_FILE_BYTES,
  MAX_ZIP_COMPRESSION_RATIO,
  MAX_ZIP_UNCOMPRESSED_BYTES,
  computeSha256Hex,
  validateMagicAndSecurity,
} from '../intelligence/fileSecurity';
import { documentStorageAdapter, type DocumentStorageAdapter } from '../intelligence/storageAdapter';

/**
 * Clean-document intake.
 *
 * Pqguide accepts clean uploaded documents. The ORIGINAL file is stored exactly
 * as uploaded and is never rewritten. The only thing derived from it is plain
 * text read from the file's own text layer (PDF text, DOCX text, TXT), which
 * powers question lists, search and the academic intelligence features.
 *
 * There is no OCR, no layout reconstruction and no recreation of the page
 * appearance here. Images are stored as-is and carry no extracted text.
 */

export const INTAKE_MAX_TEXT_CHARS = 120_000;

export interface IntakeResult {
  fileName: string;
  mimeType: string;
  fileSizeBytes: number;
  detectedFormat: AcademicDocFormat;
  sha256: string;
  originalStorageRef: StorageObjectRef;
  pageCount: number;
  extractedText: string;
  /** Short notes for the uploader, such as "no readable text found". */
  notes: string[];
}

export type IntakeResultOrError =
  | { ok: true; result: IntakeResult }
  | { ok: false; error: string };

const MIME_BY_EXTENSION: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
};

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

/**
 * A DOCX is a ZIP archive. Before any of it is expanded, refuse macros, unsafe
 * entry names and archives that would expand far beyond their size.
 * Returns a message when the file is unsafe, otherwise null.
 */
export async function screenDocxArchive(bytes: Uint8Array): Promise<string | null> {
  let zip: JSZip;
  try {
    zip = await JSZip.loadAsync(bytes);
  } catch {
    return 'This DOCX file is damaged and could not be opened.';
  }
  const names = Object.keys(zip.files);
  if (names.some((n) => /vbaProject\.bin$/i.test(n))) {
    return 'This DOCX contains macros, which are not allowed.';
  }
  if (names.some((n) => n.startsWith('/') || n.split(/[\\/]/).includes('..'))) {
    return 'This DOCX contains unsafe file paths.';
  }
  let expanded = 0;
  for (const name of names) {
    const size = (zip.files[name] as unknown as { _data?: { uncompressedSize?: number } })._data
      ?.uncompressedSize;
    if (typeof size === 'number') expanded += size;
  }
  if (expanded > MAX_ZIP_UNCOMPRESSED_BYTES || expanded / Math.max(1, bytes.byteLength) > MAX_ZIP_COMPRESSION_RATIO * 8) {
    return 'This DOCX expands to an unsafe size and was rejected.';
  }
  return null;
}

/** Plain text from a DOCX body, paragraph by paragraph. */
export async function extractDocxText(bytes: Uint8Array): Promise<string> {
  const zip = await JSZip.loadAsync(bytes);
  const entry = zip.file('word/document.xml');
  if (!entry) return '';
  const xml = await entry.async('string');
  const paragraphs = xml.split(/<\/w:p>/);
  const lines: string[] = [];
  for (const p of paragraphs) {
    const withBreaks = p.replace(/<w:tab\/>/g, '\t').replace(/<w:br[^>]*\/>/g, '\n');
    const runs = [...withBreaks.matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|(\t|\n)/g)];
    const text = runs.map((m) => (m[1] !== undefined ? decodeXmlEntities(m[1]) : m[2])).join('');
    if (text.trim()) lines.push(text.trim());
  }
  return lines.join('\n');
}

/** Text from a PDF's own text layer, page by page. No OCR. */
export async function extractPdfText(
  bytes: Uint8Array
): Promise<{ text: string; pageCount: number; truncated: boolean }> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  if (typeof window !== 'undefined' && pdfjs.GlobalWorkerOptions && !pdfjs.GlobalWorkerOptions.workerSrc) {
    pdfjs.GlobalWorkerOptions.workerSrc = new URL(
      'pdfjs-dist/legacy/build/pdf.worker.mjs',
      import.meta.url
    ).toString();
  }
  const task = pdfjs.getDocument({
    data: bytes.slice(),
    disableWorker: typeof window === 'undefined',
    isEvalSupported: false,
    useSystemFonts: true,
  } as Parameters<typeof pdfjs.getDocument>[0]);
  const doc = await task.promise;
  try {
    const total = doc.numPages;
    const limit = Math.min(total, MAX_PDF_PAGES);
    const parts: string[] = [];
    for (let n = 1; n <= limit; n += 1) {
      const page = await doc.getPage(n);
      const content = await page.getTextContent();
      let line = '';
      const lines: string[] = [];
      for (const item of content.items as Array<{ str?: string; hasEOL?: boolean }>) {
        if (typeof item.str !== 'string') continue;
        line += item.str;
        if (item.hasEOL) {
          lines.push(line);
          line = '';
        }
      }
      if (line) lines.push(line);
      parts.push(lines.join('\n'));
    }
    return { text: parts.join('\n\n'), pageCount: total, truncated: total > limit };
  } finally {
    void task.destroy();
  }
}

export interface IntakeOptions {
  /** Where the original is kept. Defaults to the browser document store. */
  adapter?: DocumentStorageAdapter;
  /**
   * The original must survive closing the page. Defaults to true in a browser
   * and false where there is no browser storage at all (tests, server).
   */
  requireDurableStorage?: boolean;
}

export async function intakeCleanDocument(
  file: { name: string; type?: string; size?: number },
  bytes: Uint8Array,
  docId: string,
  options: IntakeOptions = {}
): Promise<IntakeResultOrError> {
  const size = file.size ?? bytes.byteLength;
  if (size > MAX_UPLOAD_FILE_BYTES) {
    return {
      ok: false,
      error: `File exceeds the ${Math.round(MAX_UPLOAD_FILE_BYTES / (1024 * 1024))} MB limit.`,
    };
  }

  const check = validateMagicAndSecurity({
    fileName: file.name,
    mimeType: file.type ?? '',
    bytes,
  });
  if (!check.valid) {
    return { ok: false, error: check.error ?? 'Unsupported or unsafe file.' };
  }
  if (check.format === 'zip') {
    return { ok: false, error: 'ZIP archives are not accepted. Upload each document on its own.' };
  }

  if (check.format === 'docx') {
    const unsafe = await screenDocxArchive(bytes);
    if (unsafe) return { ok: false, error: unsafe };
  }

  const notes: string[] = [];
  let text = '';
  let pageCount = 1;

  try {
    if (check.format === 'pdf') {
      const pdf = await extractPdfText(bytes);
      text = pdf.text;
      pageCount = Math.max(1, pdf.pageCount);
      if (pdf.truncated) notes.push(`Only the first ${MAX_PDF_PAGES} pages were read for text.`);
    } else if (check.format === 'docx') {
      text = await extractDocxText(bytes);
    } else if (check.format === 'text') {
      text = new TextDecoder('utf-8').decode(bytes);
    }
  } catch {
    notes.push('The text could not be read from this file. The original was still saved.');
  }

  text = sanitizePlainText(text, INTAKE_MAX_TEXT_CHARS);
  if (check.format === 'image') {
    notes.push('Images are stored as uploaded. No text is read from them.');
  } else if (!text.trim()) {
    notes.push('No readable text was found in this file. The original was still saved.');
  }

  const sha256 = await computeSha256Hex(bytes);
  const mimeType =
    file.type || MIME_BY_EXTENSION[check.extension.toLowerCase()] || 'application/octet-stream';

  const adapter = options.adapter ?? documentStorageAdapter;
  const requireDurable = options.requireDurableStorage ?? typeof window !== 'undefined';

  // Keep our own copy of the file as received, so the stored original cannot be
  // affected by anything that happens to `bytes` afterwards.
  let originalStorageRef: StorageObjectRef;
  try {
    originalStorageRef = await adapter.putBinary({
      folder: 'originals',
      docId,
      fileName: check.safeFileName,
      mimeType,
      bytes,
      requireDurable,
    });
  } catch (e) {
    return {
      ok: false,
      error: e instanceof Error ? e.message : 'The original file could not be saved.',
    };
  }

  // Read the stored copy back from storage itself and compare it with what was uploaded.
  const stored = await adapter.getBinary(originalStorageRef.key, { bypassCache: true }).catch(() => null);
  const storedHash = stored?.bytes ? await computeSha256Hex(stored.bytes) : null;
  if (storedHash !== sha256 && (requireDurable || storedHash !== null)) {
    await adapter.deleteBinary(originalStorageRef.key).catch(() => undefined);
    return {
      ok: false,
      error: 'The saved copy of this file could not be verified, so the upload was stopped. Try again.',
    };
  }

  return {
    ok: true,
    result: {
      fileName: check.safeFileName,
      mimeType,
      fileSizeBytes: size || bytes.byteLength,
      detectedFormat: check.format,
      sha256,
      originalStorageRef,
      pageCount,
      extractedText: text,
      notes,
    },
  };
}

export async function fileToBytes(file: File): Promise<Uint8Array> {
  return new Uint8Array(await file.arrayBuffer());
}
