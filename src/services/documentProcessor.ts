import type {
  DocumentSourceType,
  ExtractedPageContent,
  AcademicExamStructureReport,
  MaterialSection,
  SemesterType,
} from '../core/types';
import { sanitizePlainText, sanitizeSingleLine } from '../core/security';
import { extractQuestionsFromText } from './intake/questionText';
import { extractDocxText, extractPdfText, fileToBytes, screenDocxArchive } from './intake/documentIntake';
import { validateMagicAndSecurity } from './intelligence/fileSecurity';

/**
 * Reads plain text from a clean uploaded file for the manager forms. No OCR,
 * no layout reconstruction. Course code, session and title are only guessed
 * from the file name; the administrator confirms or corrects them.
 */

export interface ProcessedDocumentResult {
  sourceType: DocumentSourceType;
  originalFileName: string;
  scannedPagePreviewUrl?: string;
  extractedText: string;
  suggestedCourseCode: string;
  suggestedSession: string;
  suggestedSemester: SemesterType;
  suggestedQuestions: string[];
  /** Always undefined: pages are no longer reconstructed. Kept for stored-record compatibility. */
  reconstructedPages?: ExtractedPageContent[];
  academicStructure?: AcademicExamStructureReport;
  processingSummary: string;
}

export interface ProcessedStudyMaterialResult {
  sourceType: DocumentSourceType;
  originalFileName: string;
  attachmentPreviewUrl?: string;
  extractedText: string;
  suggestedCourseCode: string;
  suggestedTitle: string;
  suggestedSummary: string;
  suggestedSections: MaterialSection[];
  suggestedReadMinutes: number;
  reconstructedPages?: ExtractedPageContent[];
  processingSummary: string;
}

async function readPlainText(file: File): Promise<{ text: string; pages: number; fileName: string; isImage: boolean }> {
  const bytes = await fileToBytes(file);
  const check = validateMagicAndSecurity({ fileName: file.name, mimeType: file.type, bytes });
  if (!check.valid) throw new Error(check.error ?? 'Unsupported or unsafe file.');
  if (check.format === 'zip') throw new Error('ZIP archives are not accepted. Upload each document on its own.');
  if (check.format === 'docx') {
    const unsafe = await screenDocxArchive(bytes);
    if (unsafe) throw new Error(unsafe);
  }
  let text = '';
  let pages = 1;
  try {
    if (check.format === 'pdf') {
      const pdf = await extractPdfText(bytes);
      text = pdf.text;
      pages = pdf.pageCount;
    } else if (check.format === 'docx') {
      text = await extractDocxText(bytes);
    } else if (check.format === 'text') {
      text = new TextDecoder('utf-8').decode(bytes);
    }
  } catch {
    text = '';
  }
  return {
    text: sanitizePlainText(text, 120_000),
    pages,
    fileName: check.safeFileName,
    isImage: check.format === 'image',
  };
}

function guessCourseCode(fileName: string): string {
  const m = fileName.toUpperCase().match(/(?<![A-Z])([A-Z]{2,4})[\s_-]?(\d{3})(?!\d)/);
  return m ? `${m[1]} ${m[2]}` : '';
}

function guessSession(fileName: string): string {
  const m = fileName.match(/(?<!\d)(20\d{2})\s?[/_-]\s?(20\d{2})(?!\d)/);
  return m ? `${m[1]}/${m[2]}` : '';
}

export async function processUploadedDocument(file: File): Promise<ProcessedDocumentResult> {
  const read = await readPlainText(file);
  const questions = extractQuestionsFromText(read.text, 24).map((q) => sanitizeSingleLine(q, 420));
  return {
    sourceType: read.isImage ? 'scanned_image' : 'typed_document',
    originalFileName: read.fileName,
    extractedText: read.text,
    suggestedCourseCode: guessCourseCode(read.fileName),
    suggestedSession: guessSession(read.fileName),
    suggestedSemester: 'First Semester',
    suggestedQuestions: questions,
    processingSummary: read.isImage
      ? 'Image stored as uploaded. Enter the questions below.'
      : questions.length > 0
        ? `Read ${questions.length} numbered question(s) from ${read.pages} page(s).`
        : 'No numbered questions were found. Enter them below.',
  };
}

export async function processUploadedStudyMaterial(file: File): Promise<ProcessedStudyMaterialResult> {
  const read = await readPlainText(file);
  const lines = read.text
    .split(/\r?\n/)
    .map((l) => sanitizeSingleLine(l, 400))
    .filter(Boolean);
  const wordCount = read.text.split(/\s+/).filter(Boolean).length;
  const baseName = read.fileName.replace(/\.[^.]+$/, '').replace(/[_-]+/g, ' ').trim();
  return {
    sourceType: read.isImage ? 'scanned_image' : 'typed_document',
    originalFileName: read.fileName,
    extractedText: read.text,
    suggestedCourseCode: guessCourseCode(read.fileName),
    suggestedTitle: sanitizeSingleLine(baseName, 120),
    suggestedSummary: sanitizeSingleLine(lines.slice(0, 2).join(' '), 300),
    suggestedSections: [
      {
        heading: lines[0] ? sanitizeSingleLine(lines[0], 140) : 'Notes',
        paragraphs: lines.slice(1, 5),
        points: lines.slice(5, 13),
      },
    ],
    suggestedReadMinutes: Math.max(2, Math.min(45, Math.ceil(wordCount / 180))),
    processingSummary: read.isImage
      ? 'Image stored as uploaded. Enter the notes below.'
      : `Read ${wordCount} words from ${read.pages} page(s).`,
  };
}
