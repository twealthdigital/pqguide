import JSZip from 'jszip';
import { sanitizePlainText, sanitizeSingleLine } from '../../core/security';
import type {
  AcademicDocFormat,
  AcademicExamStructureReport,
  CoordinateGranularity,
  DeterministicCheckResult,
  DocumentClassificationResult,
  DocumentIntegrityReport,
  ExtractedAcademicMetadata,
  ExtractedDiagramAsset,
  ExtractedFormula,
  ExtractedPageContent,
  ExtractedTable,
  ExtractionQualityStatus,
  FormExtractionResult,
  HandwritingAnalysisResult,
  LanguageAnalysisResult,
  MergedTableCellSpan,
  OmrScanResult,
  OmrTemplateConfig,
  PageExtractionMethod,
  PageShapeElement,
  QrCodeMatch,
  ReconstructedBlock,
  ScannerModuleName,
  ScannerModuleRunReport,
  SignatureDetection,
  StampDetection,
  UncertainSpan,
} from '../../core/types';
import {
  computeSha256Hex,
  isSafeZipEntryPath,
  MAX_PDF_PAGES,
  MAX_ZIP_COMPRESSION_RATIO,
  MAX_ZIP_ENTRIES,
  MAX_ZIP_UNCOMPRESSED_BYTES,
  validateMagicAndSecurity,
} from './fileSecurity';
import {
  cropImageRegionToPngDataUrl,
  dataUrlToUint8Array,
  decodeBytesToRgbaAndGray,
  detectGeometricRulesAndBorders,
  encodeRgbaCompressedDataUrl,
  mapOcrBoxToPageSpace,
  preprocessImageForOcr,
  uint8ToBase64DataUrl,
  type OcrToPageSpaceTransform,
  type PreprocessedImageResult,
} from './imagePreprocessor';
import {
  extractPdfVectorDiagrams,
  extractPdfVectorShapes,
  extractRasterDiagramsFromGrayscale,
  type PdfTextTokenLike,
} from './diagramExtractor';
import {
  recognizeWithTesseractPool,
  type OcrLineBox,
  type OcrWordBox,
  type VisionFallbackMode,
  type VisionOcrRunner,
} from './ocrEngine';
import {
  detectRepeatedHeadersFooters,
  extractTablesFromText,
  formatMultiPageStructuredText,
  parseStructuredDocument,
} from './structuredParser';
import {
  documentStorageAdapter,
  getCachedExtractionByHash,
  setCachedExtractionByHash,
} from './storageAdapter';
import { scanBarcodesAndQrFromBuffer, isSafeBarcodePayload } from './barcodeQrEngine';
import { scanOmrSheet } from './omrEngine';
import { recognizeFormFields } from './formRecognizer';
import {
  analyzeHandwritingRegions,
  type HandwritingEngineAdapter,
} from './handwritingRecognizer';
import { detectSignaturesAndStamps } from './signatureStampDetector';
import { analyzeDocumentLanguages } from './languageDetector';
import {
  createPix2TextMathAdapter,
  extractMathFormulasAdvanced,
  injectInlineLatexIntoText,
  type MathOcrAdapter,
} from './mathFormulaEngine';
import {
  enrichExtractedTable,
  extractBorderedTablesFromGrayscale,
  linkMultiPageTables,
} from './advancedTableExtractor';
import { classifyAcademicDocument } from './documentClassifier';
import { inspectDocumentIntegrity } from './documentIntegrityChecker';
import { extractAcademicMetadata } from './academicMetadataExtractor';
import {
  buildBlocksFromStructuredText,
  enrichSuryaBlocksWithExtractedAssets,
  reconstructPageBlocks,
  type PdfPlacedTokenInput,
} from './layoutReconstructor';
import { parseAcademicExamStructure } from './academicQuestionParser';
import { validateAndCorrectVisualLayout } from './visualLayoutValidator';
import {
  createBackendHandwritingAdapter,
  queryServerOcrCapabilities,
  type OcrEngineMode,
  type SuryaOcrRunner,
} from './ocrRouter';

export type ScanStageId =
  | 'queued'
  | 'validating'
  | 'hashing'
  | 'optimizing'
  | 'extracting'
  | 'ocr'
  | 'deterministic_checks'
  | 'ai_cross_check'
  | 'decision'
  | 'completed'
  | 'cancelled'
  | 'failed';

export interface ScanProgressUpdate {
  stage: ScanStageId;
  stageLabel: string;
  currentPage?: number;
  totalPages?: number;
  progressPercent?: number;
  ocrProgress?: number;
  preprocessingStatus?: string;
  detail?: string;
}

export interface OcrRunnerResult {
  text: string;
  confidence: number; // 0..100
  warnings?: string[];
  preprocessed?: PreprocessedImageResult;
  orientationCorrectedDeg?: 0 | 90 | 180 | 270;
  pageWidth?: number;
  pageHeight?: number;
  pageRotationDeg?: number;
  ocrToPageTransform?: OcrToPageSpaceTransform;
  ocrEngineUsed?: ExtractedPageContent['ocrEngineUsed'];
  visionFallbackUsed?: boolean;
  visionFallbackError?: string;
  uncertainSpans?: UncertainSpan[];
  wordBoxes?: OcrWordBox[];
  lineBoxes?: OcrLineBox[];
  perspectiveCorrected?: boolean;
  suryaBlocks?: ReconstructedBlock[];
  suryaEquations?: ExtractedFormula[];
  suryaTables?: ExtractedTable[];
  coordinateGranularity?: CoordinateGranularity;
  engineRoutingReason?: string;
}

export type OcrRunner = (input: {
  imageDataUrl?: string;
  bytes?: Uint8Array;
  mimeType?: string;
  pageNumber?: number;
  signal?: AbortSignal;
  skipPreprocessing?: boolean;
  visionFallback?: VisionFallbackMode;
  visionOcrRunner?: VisionOcrRunner;
  engineMode?: OcrEngineMode;
  suryaRunner?: SuryaOcrRunner;
  language?: string;
  onOcrProgress?: (pct: number, statusText: string) => void;
  preprocessed?: PreprocessedImageResult;
}) => Promise<OcrRunnerResult>;

export type PdfPageRenderer = (params: {
  pageNumber: number;
  totalPages: number;
}) => Promise<{
  imageDataUrl?: string;
  bytes?: Uint8Array;
  mimeType?: string;
  width?: number;
  height?: number;
} | null>;

export interface ScannedArtifactOutput {
  fileName: string;
  mimeType: string;
  fileSizeBytes: number;
  detectedFormat: AcademicDocFormat;
  sha256: string;
  originalFileRefKey?: string;
  originalStorageRef?: Awaited<ReturnType<typeof documentStorageAdapter.putBinary>>;
  optimizedPreviewUrl?: string;
  pageCount: number;
  extractedText: string;
  pages: ExtractedPageContent[];
  diagrams: ExtractedDiagramAsset[];
  tables: ExtractedTable[];
  formulas: ExtractedFormula[];
  headings: string[];
  summary: string;
  suggestedTitle: string;
  courseCode: string;
  courseTitle: string;
  level: ReturnType<typeof parseStructuredDocument>['level'];
  session: string;
  semester: ReturnType<typeof parseStructuredDocument>['semester'];
  category: ReturnType<typeof parseStructuredDocument>['category'];
  qrCodesFound: QrCodeMatch[];
  averageOcrConfidence: number | null;
  extractionQualityStatus: ExtractionQualityStatus;
  processedPages: number[];
  unprocessedPages: number[];
  extractionWarnings: string[];
  securityFlags: string[];
  earlyChecks: DeterministicCheckResult[];
  parentZipName?: string;
  processingDurationMs: number;
  academicMetadata?: ExtractedAcademicMetadata;
  classification?: DocumentClassificationResult;
  integrityReport?: DocumentIntegrityReport;
  languageAnalysis?: LanguageAnalysisResult;
  academicStructure?: AcademicExamStructureReport;
  ocrEngineSummary?: string;
  omrResults?: OmrScanResult;
  formResults?: FormExtractionResult;
  handwritingAnalysis?: HandwritingAnalysisResult;
  signatures?: SignatureDetection[];
  stamps?: StampDetection[];
  moduleReports?: ScannerModuleRunReport[];
}

export interface ScanInputFile {
  name: string;
  type: string;
  size: number;
  bytes: Uint8Array;
  parentZipName?: string;
}

const MAX_PAGE_TEXT_CHARS = 60_000;
const MAX_DOC_TEXT_CHARS = 240_000;

export async function fileToScanInput(file: File): Promise<ScanInputFile> {
  const buf = await file.arrayBuffer();
  return {
    name: file.name,
    type: file.type,
    size: file.size,
    bytes: new Uint8Array(buf),
  };
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException('Document scan cancelled by user.', 'AbortError');
  }
}

function guessMimeFromExtension(ext: string, fallback = 'application/octet-stream'): string {
  switch (ext.toLowerCase()) {
    case 'pdf':
      return 'application/pdf';
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'webp':
      return 'image/webp';
    case 'docx':
      return 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
    case 'zip':
      return 'application/zip';
    case 'txt':
      return 'text/plain';
    case 'md':
      return 'text/markdown';
    case 'csv':
      return 'text/csv';
    default:
      return fallback;
  }
}

function uint8ToDataUrl(bytes: Uint8Array, mimeType: string): string {
  return uint8ToBase64DataUrl(bytes, mimeType);
}

async function createCanonicalMathPageImage(
  dataUrl: string | undefined,
  fallbackGray: Uint8Array | undefined,
  fallbackWidth: number,
  fallbackHeight: number,
  coordinateWidth: number,
  coordinateHeight: number
): Promise<{
  gray: Uint8Array;
  width: number;
  height: number;
  coordinateWidth: number;
  coordinateHeight: number;
} | undefined> {
  if (
    fallbackGray &&
    fallbackWidth > 0 &&
    fallbackHeight > 0 &&
    fallbackGray.length === fallbackWidth * fallbackHeight
  ) {
    return {
      gray: fallbackGray,
      width: fallbackWidth,
      height: fallbackHeight,
      coordinateWidth,
      coordinateHeight,
    };
  }
  if (dataUrl) {
    try {
      const parsed = dataUrlToUint8Array(dataUrl);
      const decoded = await decodeBytesToRgbaAndGray(parsed.bytes, parsed.mimeType);
      return {
        gray: decoded.gray,
        width: decoded.width,
        height: decoded.height,
        coordinateWidth,
        coordinateHeight,
      };
    } catch {
      // Unreadable compressed image
    }
  }
  return undefined;
}

/** Unified adaptive OCR runner working seamlessly in Browser and Node.js. */
export async function defaultBrowserOcrRunner(input: {
  imageDataUrl?: string;
  bytes?: Uint8Array;
  mimeType?: string;
  pageNumber?: number;
  signal?: AbortSignal;
  skipPreprocessing?: boolean;
  visionFallback?: VisionFallbackMode;
  visionOcrRunner?: VisionOcrRunner;
  engineMode?: OcrEngineMode;
  suryaRunner?: SuryaOcrRunner;
  language?: string;
  onOcrProgress?: (pct: number, statusText: string) => void;
  preprocessed?: PreprocessedImageResult;
}): Promise<OcrRunnerResult> {
  throwIfAborted(input.signal);
  const res = await recognizeWithTesseractPool({
    imageDataUrl: input.imageDataUrl,
    bytes: input.bytes,
    mimeType: input.mimeType,
    pageNumber: input.pageNumber,
    signal: input.signal,
    skipPreprocessing: input.skipPreprocessing,
    visionFallback: input.visionFallback,
    visionOcrRunner: input.visionOcrRunner,
    engineMode: input.engineMode,
    suryaRunner: input.suryaRunner,
    language: input.language,
    onOcrProgress: input.onOcrProgress,
    preprocessed: input.preprocessed,
  });
  return {
    text: res.text,
    confidence: res.confidence,
    warnings: res.warnings,
    preprocessed: res.preprocessed,
    orientationCorrectedDeg: res.orientationCorrectedDeg,
    pageWidth: res.pageWidth,
    pageHeight: res.pageHeight,
    pageRotationDeg: res.pageRotationDeg,
    ocrToPageTransform: res.ocrToPageTransform,
    ocrEngineUsed: res.ocrEngineUsed,
    visionFallbackUsed: res.visionFallbackUsed,
    visionFallbackError: res.visionFallbackError,
    uncertainSpans: res.uncertainSpans,
    wordBoxes: res.wordBoxes,
    lineBoxes: res.lineBoxes,
    perspectiveCorrected: res.perspectiveCorrected,
    suryaBlocks: res.suryaBlocks,
    suryaEquations: res.suryaEquations,
    suryaTables: res.suryaTables,
    coordinateGranularity: res.coordinateGranularity,
    engineRoutingReason: res.engineRoutingReason,
  };
}

function deduplicateExtractedTables(raw: ExtractedTable[]): ExtractedTable[] {
  const seen = new Set<string>();
  const out: ExtractedTable[] = [];
  for (const tbl of raw) {
    const hSig = tbl.headers.map((h) => h.trim().toLowerCase()).filter(Boolean).join('|');
    const rSig = tbl.rows
      .map((r) => r.map((c) => c.trim().toLowerCase()).filter(Boolean).join('|'))
      .filter(Boolean)
      .join(';');
    const sig = `${hSig}::${rSig}`;
    if (seen.has(sig)) continue;
    seen.add(sig);
    out.push(tbl);
  }
  return out;
}

function isSafeQrUrl(payload: string): boolean {
  return isSafeBarcodePayload(payload);
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)));
}

function extractXmlTagsText(xmlSnippet: string): string {
  return decodeXmlEntities(
    xmlSnippet
      .replace(/<w:tab\b[^>]*\/>/g, '\t')
      .replace(/<w:br\b[^>]*\/>/g, '\n')
      .replace(/<[^>]+>/g, ' ')
      .replace(/[ \t]+/g, ' ')
      .trim()
  );
}

async function parseDocxArchive(
  bytes: Uint8Array,
  docId: string,
  signal?: AbortSignal
): Promise<{
  text: string;
  headings: string[];
  tables: ExtractedTable[];
  formulas: ExtractedFormula[];
  diagrams: ExtractedDiagramAsset[];
  blocks: ReconstructedBlock[];
  hasMacros: boolean;
  wasTruncated: boolean;
}> {
  throwIfAborted(signal);
  const zip = await JSZip.loadAsync(bytes);
  const entryNames = Object.keys(zip.files);
  const hasMacros = entryNames.some((n) => /vbaProject\.bin$/i.test(n));
  const documentEntry = zip.file('word/document.xml');
  if (!documentEntry) {
    throw new Error('Corrupt or unsupported DOCX: missing word/document.xml.');
  }
  const xml = await documentEntry.async('string');

  // Map DOCX relationship IDs -> word/media/... entries so embedded images render at exact DOM spot
  const relIdToMediaPath = new Map<string, string>();
  const relsEntry = zip.file('word/_rels/document.xml.rels');
  if (relsEntry) {
    try {
      const relsXml = await relsEntry.async('string');
      const relRegex = /<Relationship\b([^>]+)\/?>/gi;
      let relMatch: RegExpExecArray | null;
      while ((relMatch = relRegex.exec(relsXml)) !== null) {
        const attrs = relMatch[1];
        const idM = attrs.match(/\bId="([^"]+)"/i);
        const targetM = attrs.match(/\bTarget="([^"]+)"/i);
        if (idM && targetM) {
          const cleanTarget = targetM[1].replace(/^\/+/, '');
          const fullPath = cleanTarget.startsWith('word/') ? cleanTarget : `word/${cleanTarget}`;
          relIdToMediaPath.set(idM[1], fullPath);
        }
      }
    } catch {
      // Non-fatal
    }
  }

  // Load embedded images first so inline DOM blocks can reference them directly
  const diagramByMediaPath = new Map<string, ExtractedDiagramAsset>();
  const diagrams: ExtractedDiagramAsset[] = [];
  const mediaEntries = entryNames.filter(
    (name) => /^word\/media\/.+\.(png|jpg|jpeg|webp)$/i.test(name) && !zip.files[name].dir
  );
  for (let i = 0; i < Math.min(mediaEntries.length, 10); i += 1) {
    throwIfAborted(signal);
    const entryName = mediaEntries[i];
    const mediaBytes = await zip.files[entryName].async('uint8array');
    const ext = entryName.split('.').pop()?.toLowerCase() ?? 'png';
    const mimeType = guessMimeFromExtension(ext, 'image/png');
    const dataUrl =
      mediaBytes.byteLength <= 450_000 ? uint8ToDataUrl(mediaBytes, mimeType) : undefined;
    const ref = await documentStorageAdapter.putBinary({
      folder: 'diagrams',
      docId,
      fileName: entryName.split('/').pop() ?? `figure-${i + 1}.${ext}`,
      mimeType,
      bytes: mediaBytes,
      dataUrl,
    });
    const asset: ExtractedDiagramAsset = {
      id: `docx-fig-${i + 1}`,
      pageNumber: 1,
      caption: `Figure ${i + 1} (${entryName.split('/').pop() ?? 'diagram'})`,
      kind: 'diagram',
      mimeType,
      dataUrl,
      storageRef: ref,
    };
    diagrams.push(asset);
    diagramByMediaPath.set(entryName, asset);
  }

  const headings: string[] = [];
  const tables: ExtractedTable[] = [];
  const formulas: ExtractedFormula[] = [];
  const blocks: ReconstructedBlock[] = [];
  const textStreamLines: string[] = [];
  const placedDiagramIds = new Set<string>();
  let blockSeq = 1;

  // Walk <w:body> top-level <w:p> and <w:tbl> nodes in true DOM sequence without duplicating nested table <w:p> cells
  const bodyMatch = xml.match(/<w:body\b[^>]*>([\s\S]*)<\/w:body>/i);
  const bodyXml = bodyMatch ? bodyMatch[1] : xml;

  const extractTopLevelNodes = (source: string): Array<{ kind: 'p' | 'tbl'; xml: string }> => {
    const out: Array<{ kind: 'p' | 'tbl'; xml: string }> = [];
    let cursor = 0;
    const tagRe = /<(?:(\/)?w:(tbl|p))\b[^>]*(\/?)>/g;
    let tblDepth = 0;
    let pDepth = 0;
    let curKind: 'p' | 'tbl' | null = null;
    let curStart = 0;
    let m: RegExpExecArray | null;

    while ((m = tagRe.exec(source)) !== null) {
      const isClose = Boolean(m[1]);
      const tagType = m[2] as 'p' | 'tbl';
      const selfClose = Boolean(m[3]);
      if (selfClose) continue;

      if (tagType === 'tbl') {
        if (!isClose) {
          if (tblDepth === 0 && pDepth === 0) {
            curKind = 'tbl';
            curStart = m.index;
          }
          tblDepth += 1;
        } else {
          tblDepth = Math.max(0, tblDepth - 1);
          if (tblDepth === 0 && curKind === 'tbl') {
            out.push({ kind: 'tbl', xml: source.slice(curStart, tagRe.lastIndex) });
            curKind = null;
            cursor = tagRe.lastIndex;
          }
        }
      } else if (tagType === 'p') {
        if (tblDepth > 0) continue; // Ignore nested <w:p> inside table cells
        if (!isClose) {
          if (pDepth === 0) {
            curKind = 'p';
            curStart = m.index;
          }
          pDepth += 1;
        } else {
          pDepth = Math.max(0, pDepth - 1);
          if (pDepth === 0 && curKind === 'p') {
            out.push({ kind: 'p', xml: source.slice(curStart, tagRe.lastIndex) });
            curKind = null;
            cursor = tagRe.lastIndex;
          }
        }
      }
    }
    void cursor;
    return out;
  };

  const nodes = extractTopLevelNodes(bodyXml);

  for (const node of nodes) {
    if (node.kind === 'tbl') {
      if (tables.length >= 16) continue;
      const rows: string[][] = [];
      const mergedCells: MergedTableCellSpan[] = [];
      const trRegex = /<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/g;
      let trMatch: RegExpExecArray | null;
      let rIdx = 0;

      while ((trMatch = trRegex.exec(node.xml)) !== null) {
        const rowCells: string[] = [];
        const tcRegex = /<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/g;
        let tcMatch: RegExpExecArray | null;
        let cIdx = 0;

        while ((tcMatch = tcRegex.exec(trMatch[1])) !== null) {
          const tcXml = tcMatch[1];
          const cellVal = sanitizeSingleLine(extractXmlTagsText(tcXml), 140);
          const spanMatch = tcXml.match(/<w:gridSpan\b[^>]*w:val="(\d+)"/i);
          const colSpan = spanMatch ? Math.max(1, Number(spanMatch[1])) : 1;
          const hasVMergeRestart = /<w:vMerge\b[^>]*w:val="restart"/i.test(tcXml);
          const hasVMergeCont =
            /<w:vMerge\b(?![^>]*w:val="restart")/i.test(tcXml) ||
            /<w:vMerge\b[^>]*w:val="continue"/i.test(tcXml);

          if (colSpan > 1 || hasVMergeRestart) {
            mergedCells.push({
              row: rIdx,
              col: cIdx,
              rowSpan: hasVMergeRestart ? 2 : 1,
              colSpan,
              value: cellVal,
            });
          }
          if (hasVMergeCont) {
            const prevRowSpan = mergedCells.find(
              (m) => m.col === cIdx && m.row < rIdx && m.row + m.rowSpan >= rIdx
            );
            if (prevRowSpan) prevRowSpan.rowSpan += 1;
          }

          rowCells.push(cellVal);
          for (let k = 1; k < colSpan; k += 1) {
            rowCells.push('');
          }
          cIdx += colSpan;
        }

        if (rowCells.length > 0) {
          rows.push(rowCells);
          rIdx += 1;
        }
      }

      if (rows.length >= 2 && rows[0].length >= 2) {
        const colCount = Math.max(...rows.map((r) => r.length));
        const headers = Array.from({ length: colCount }, (_, i) => rows[0][i] ?? '');
        const bodyRows = rows.slice(1).map((r) => Array.from({ length: colCount }, (_, i) => r[i] ?? ''));
        const tblObj = enrichExtractedTable(
          {
            id: `docx-tbl-${tables.length + 1}`,
            pageNumber: 1,
            headers,
            rows: bodyRows,
          },
          {
            borderStyle: 'bordered',
            mergedCells: mergedCells.length > 0 ? mergedCells : undefined,
          }
        );
        tables.push(tblObj);
        blocks.push({
          id: `docx-blk-${blockSeq++}`,
          kind: 'table',
          pageNumber: 1,
          table: tblObj,
        });
        if (tblObj.markdown) {
          textStreamLines.push(tblObj.markdown);
        }
      }
      continue;
    }

    // Paragraph <w:p> node: inspect OMML math, drawings, style, alignment, and text
    const pXml = node.xml;
    const styleMatch = pXml.match(/<w:pStyle\b[^>]*w:val="([^"]+)"/i);
    const styleVal = styleMatch?.[1] ?? '';
    const isTitleStyle = /^Title$/i.test(styleVal);
    const isHeadingStyle = /^(Heading\d|Subtitle)$/i.test(styleVal);
    const jcMatch = pXml.match(/<w:jc\b[^>]*w:val="(center|right|left)"/i);
    const alignment = (jcMatch?.[1]?.toLowerCase() as 'center' | 'right' | 'left' | undefined) ?? 'left';

    // Check embedded OMML formulas inside this paragraph
    const pMathRegex = /<m:oMath[^>]*>([\s\S]*?)<\/m:oMath>/g;
    let pMathMatch: RegExpExecArray | null;
    while ((pMathMatch = pMathRegex.exec(pXml)) !== null && formulas.length < 32) {
      const mathText = extractXmlTagsText(pMathMatch[1]).replace(/\s+/g, ' ').trim();
      if (mathText) {
        formulas.push({
          id: `omml-${formulas.length + 1}`,
          pageNumber: 1,
          rawText: mathText,
          latex: mathText,
          displayMode: true,
          sourceMethod: 'omml_xml',
        });
      }
    }

    const text = extractXmlTagsText(pXml);
    if (text) {
      if (isTitleStyle || isHeadingStyle) {
        if (headings.length < 24) headings.push(sanitizeSingleLine(text, 120));
        const hLevel: 1 | 2 | 3 = isTitleStyle || /Heading1/i.test(styleVal) ? 1 : /Heading2/i.test(styleVal) ? 2 : 3;
        textStreamLines.push(`${'#'.repeat(hLevel)} ${text}`);
        blocks.push({
          id: `docx-blk-${blockSeq++}`,
          kind: hLevel === 3 ? 'subheading' : 'heading',
          headingLevel: hLevel,
          pageNumber: 1,
          text,
          alignment: isTitleStyle ? 'center' : alignment,
        });
      } else {
        textStreamLines.push(text);
        const qMatch = text.match(/^((?:Q(?:uestion)?\s*)?\d+[.)]|Question\s+(?:One|Two|Three|Four|Five|Six|Seven|Eight|Nine|Ten|\d+)[:.)]?)\s+(.+)$/i);
        const subMatch = text.match(/^(\([a-z0-9]{1,4}\)|[A-Ea-e][.)]|[ivxlcdm]{1,4}[.)])\s+(.+)$/);
        if (qMatch) {
          blocks.push({
            id: `docx-blk-${blockSeq++}`,
            kind: 'question',
            pageNumber: 1,
            label: qMatch[1],
            text: injectInlineLatexIntoText(qMatch[2]),
            alignment,
          });
        } else if (subMatch) {
          blocks.push({
            id: `docx-blk-${blockSeq++}`,
            kind: 'subquestion',
            pageNumber: 1,
            label: subMatch[1],
            text: injectInlineLatexIntoText(subMatch[2]),
            indentLevel: 1,
            alignment,
          });
        } else if (/<m:oMathPara/i.test(pXml) || (/^<m:oMath/i.test(pXml.trim()) && text.length < 100)) {
          blocks.push({
            id: `docx-blk-${blockSeq++}`,
            kind: 'formula',
            pageNumber: 1,
            latex: text,
            text,
            displayMode: true,
            alignment: 'center',
          });
        } else {
          blocks.push({
            id: `docx-blk-${blockSeq++}`,
            kind: 'paragraph',
            pageNumber: 1,
            text: injectInlineLatexIntoText(text),
            alignment,
          });
        }
      }
    }

    // Emit any embedded images referenced inside this <w:p> right at its DOM position
    const blipRegex = /r:embed="(rId\d+)"/gi;
    let blipMatch: RegExpExecArray | null;
    while ((blipMatch = blipRegex.exec(pXml)) !== null) {
      const targetPath = relIdToMediaPath.get(blipMatch[1]);
      const diagAsset = targetPath ? diagramByMediaPath.get(targetPath) : undefined;
      if (diagAsset && !placedDiagramIds.has(diagAsset.id)) {
        placedDiagramIds.add(diagAsset.id);
        blocks.push({
          id: `docx-blk-${blockSeq++}`,
          kind: 'diagram',
          pageNumber: 1,
          diagram: diagAsset,
          text: diagAsset.caption,
        });
      }
    }
  }

  for (const diagAsset of diagrams) {
    if (!placedDiagramIds.has(diagAsset.id)) {
      blocks.push({
        id: `docx-blk-${blockSeq++}`,
        kind: 'diagram',
        pageNumber: 1,
        diagram: diagAsset,
        text: diagAsset.caption,
      });
    }
  }

  const joined = textStreamLines.join('\n');
  const sanitized = sanitizePlainText(joined, MAX_PAGE_TEXT_CHARS);
  return {
    text: sanitized,
    headings,
    tables,
    formulas,
    diagrams,
    blocks,
    hasMacros,
    wasTruncated: joined.trim().length > MAX_PAGE_TEXT_CHARS,
  };
}

interface PdfTextItemLike {
  str?: string;
  width?: number;
  height?: number;
  hasEOL?: boolean;
  transform?: number[];
  fontName?: string;
}

interface PdfTextStyleLike {
  fontFamily?: string;
}

interface NativePdfTextInspection {
  text: string;
  alnumCount: number;
  wordCount: number;
  garbleRatio: number;
  isMultiColumn: boolean;
  wasTruncated: boolean;
  placedTokens?: PdfPlacedTokenInput[];
}

/**
 * Reconstructs reading order from PDF text items by grouping Y baselines, reconstructing
 * coordinate-aligned 2+ column tables inline as clean Markdown tables, and detecting
 * true 2-column vertical prose gutters.
 */
export function extractPdfPageStructuredText(
  rawItems: PdfTextItemLike[],
  pageWidth = 612,
  styles?: Record<string, PdfTextStyleLike>
): NativePdfTextInspection {
  type PlacedToken = PdfPlacedTokenInput;

  const tokens: PlacedToken[] = [];
  for (const item of rawItems) {
    const str = typeof item.str === 'string' ? item.str : '';
    if (!str.trim()) continue;
    const x = Array.isArray(item.transform) ? Number(item.transform[4] ?? 0) : 0;
    const y = Array.isArray(item.transform) ? Number(item.transform[5] ?? 0) : 0;
    const h = Math.abs(
      typeof item.height === 'number' && item.height > 0
        ? item.height
        : Array.isArray(item.transform)
          ? Number(item.transform[3] ?? 10)
          : 10
    );
    const w =
      typeof item.width === 'number' && item.width >= 0 ? item.width : str.length * h * 0.45;
    const fontKey = item.fontName ?? '';
    const styleFamily = (fontKey && styles?.[fontKey]?.fontFamily) || '';
    const fontDesc = `${fontKey} ${styleFamily}`.trim();
    const isBold = /\b(?:bold|black|heavy|semibold|demi|700|800)\b|[-_]b(?:old)?$/i.test(fontDesc);
    const isItalic = /\b(?:italic|oblique|slant)\b|[-_]i(?:talic)?$/i.test(fontDesc);
    tokens.push({
      str: str.trimEnd(),
      x,
      y,
      w,
      h,
      bold: isBold || undefined,
      italic: isItalic || undefined,
      fontFamilyHint: styleFamily || undefined,
    });
  }

  if (tokens.length === 0) {
    return {
      text: '',
      alnumCount: 0,
      wordCount: 0,
      garbleRatio: 0,
      isMultiColumn: false,
      wasTruncated: false,
      placedTokens: [],
    };
  }

  // Cluster into horizontal baseline rows first so crossing lines & 3+ col tables stay intact
  const midX = pageWidth * 0.5;
  const gutterHalf = Math.max(12, pageWidth * 0.035);
  const qPrefixRe = /^((?:Q(?:uestion)?\s*)?\d+[.)]|\([a-z0-9]{1,3}\)|[A-D][.)])\s+[A-Za-z0-9]/i;

  const sortedAll = tokens.slice().sort((a, b) => {
    if (Math.abs(a.y - b.y) > 4.2) return b.y - a.y;
    return a.x - b.x;
  });
  const baseRows: PlacedToken[][] = [];
  for (const tok of sortedAll) {
    const cur = baseRows[baseRows.length - 1];
    if (!cur || Math.abs(cur[0].y - tok.y) > 4.2) {
      baseRows.push([tok]);
    } else {
      cur.push(tok);
    }
  }

  type RowTag = {
    y: number;
    avgH: number;
    side: 'full' | 'left' | 'right' | 'split';
    fullTokens: PlacedToken[];
    leftTokens: PlacedToken[];
    rightTokens: PlacedToken[];
  };

  const taggedRows: RowTag[] = [];
  for (const row of baseRows) {
    row.sort((a, b) => a.x - b.x);
    const avgH = row.reduce((s, t) => s + t.h, 0) / Math.max(1, row.length) || 10;
    const y = row[0].y;
    const cellGapThresh = Math.max(11, avgH * 1.15);

    const hasCrossingToken = row.some(
      (t) => t.x < midX - gutterHalf && t.x + t.w > midX + gutterHalf && t.w > gutterHalf * 2.2
    );

    // Count cell clusters across the full row to spot 3+ column tables crossing center
    let cellCount = 1;
    let prevEndX = row[0].x + row[0].w;
    for (let i = 1; i < row.length; i += 1) {
      if (row[i].x - prevEndX > cellGapThresh) cellCount += 1;
      prevEndX = Math.max(prevEndX, row[i].x + row[i].w);
    }

    const leftPart: PlacedToken[] = [];
    const rightPart: PlacedToken[] = [];
    const centerBridgePart: PlacedToken[] = [];
    for (const t of row) {
      const endX = t.x + t.w;
      if (t.x < midX - gutterHalf && endX > midX + gutterHalf) {
        centerBridgePart.push(t);
      } else if (endX <= midX + gutterHalf * 0.5) {
        leftPart.push(t);
      } else if (t.x >= midX - gutterHalf * 0.5) {
        rightPart.push(t);
      } else {
        centerBridgePart.push(t);
      }
    }

    const leftText = leftPart.map((t) => t.str.trim()).join(' ').trim();
    const rightText = rightPart.map((t) => t.str.trim()).join(' ').trim();
    const isMcqRowPair = /^[A-D][.)]\s/i.test(leftText) && /^[A-D][.)]\s/i.test(rightText);
    const isQuestionPair = qPrefixRe.test(leftText) || qPrefixRe.test(rightText);
    const isMultiColTableRow = cellCount >= 3 && !isMcqRowPair && !isQuestionPair;

    if (hasCrossingToken || centerBridgePart.length > 0 || isMultiColTableRow) {
      taggedRows.push({
        y,
        avgH,
        side: 'full',
        fullTokens: row,
        leftTokens: [],
        rightTokens: [],
      });
    } else if (leftPart.length > 0 && rightPart.length > 0) {
      taggedRows.push({
        y,
        avgH,
        side: 'split',
        fullTokens: row,
        leftTokens: leftPart,
        rightTokens: rightPart,
      });
    } else if (leftPart.length > 0) {
      taggedRows.push({
        y,
        avgH,
        side: 'left',
        fullTokens: row,
        leftTokens: leftPart,
        rightTokens: [],
      });
    } else {
      taggedRows.push({
        y,
        avgH,
        side: 'right',
        fullTokens: row,
        leftTokens: [],
        rightTokens: rightPart,
      });
    }
  }

  const rebuildStream = (stream: PlacedToken[], allowInlineTables: boolean): string => {
    if (stream.length === 0) return '';
    // Sort top-to-bottom (higher PDF Y first), then left-to-right (smaller X first)
    const sorted = stream.slice().sort((a, b) => {
      if (Math.abs(a.y - b.y) > 4.2) return b.y - a.y;
      return a.x - b.x;
    });

    // Cluster into horizontal baseline lines
    const lines: PlacedToken[][] = [];
    for (const tok of sorted) {
      const curLine = lines[lines.length - 1];
      if (!curLine || Math.abs(curLine[0].y - tok.y) > 4.2) {
        lines.push([tok]);
      } else {
        curLine.push(tok);
      }
    }

    interface LineRowInfo {
      y: number;
      avgH: number;
      text: string;
      cells: Array<{ text: string; x0: number; x1: number }>;
    }

    const rowInfos: LineRowInfo[] = [];
    for (const line of lines) {
      line.sort((a, b) => a.x - b.x);
      const baselineY = line[0].y;
      const avgH = line.reduce((acc, t) => acc + t.h, 0) / line.length || 10;

      // Split into coordinate cell spans for table detection + normal assembled text
      const cells: Array<{ text: string; x0: number; x1: number }> = [];
      let curCellText = '';
      let cellX0 = line[0].x;
      let cellX1 = line[0].x + line[0].w;
      let assembled = '';
      let prevEndX: number | null = null;
      const cellGapThresh = Math.max(11, avgH * 1.15);

      for (const tok of line) {
        const cleanedTok = tok.str.trim();
        if (!cleanedTok) continue;
        if (prevEndX !== null) {
          const gap = tok.x - prevEndX;
          if (gap > Math.max(18, avgH * 1.9)) {
            assembled += '\t';
          } else if (gap > Math.max(1.5, avgH * 0.14) && !assembled.endsWith(' ')) {
            assembled += ' ';
          }
          if (gap > cellGapThresh && curCellText.trim()) {
            cells.push({ text: curCellText.trim(), x0: cellX0, x1: cellX1 });
            curCellText = cleanedTok;
            cellX0 = tok.x;
            cellX1 = tok.x + tok.w;
          } else {
            curCellText = curCellText ? `${curCellText} ${cleanedTok}` : cleanedTok;
            cellX1 = Math.max(cellX1, tok.x + tok.w);
          }
        } else {
          curCellText = cleanedTok;
          cellX0 = tok.x;
          cellX1 = tok.x + tok.w;
        }
        assembled += tok.str;
        prevEndX = tok.x + tok.w;
      }
      if (curCellText.trim()) {
        cells.push({ text: curCellText.trim(), x0: cellX0, x1: cellX1 });
      }
      if (assembled.trim()) {
        rowInfos.push({ y: baselineY, avgH, text: assembled.trimEnd(), cells });
      }
    }

    const isTableCandidateRow = (r: LineRowInfo): boolean => {
      if (!allowInlineTables) return false;
      if (r.cells.length < 2 || r.cells.length > 8) return false;
      if (r.text.length > 165) return false;
      const avgWords =
        r.cells.reduce((s, c) => s + c.text.split(/\s+/).filter(Boolean).length, 0) / r.cells.length;
      if (avgWords > 6) return false;
      if (
        r.cells.length === 2 &&
        (/^((?:Q(?:uestion)?\s*)?\d+[.)])\s+[A-Za-z]/i.test(r.cells[0].text) ||
          /^((?:Q(?:uestion)?\s*)?\d+[.)])\s+[A-Za-z]/i.test(r.cells[1].text))
      ) {
        return false;
      }
      if (
        r.cells.length === 2 &&
        /^[A-D][.)]\s/i.test(r.cells[0].text) &&
        /^[A-D][.)]\s/i.test(r.cells[1].text)
      ) {
        return false;
      }
      return true;
    };

    const outBlocks: string[] = [];
    let prevBaselineY: number | null = null;
    let idx = 0;

    while (idx < rowInfos.length) {
      const row = rowInfos[idx];
      if (isTableCandidateRow(row)) {
        let end = idx + 1;
        while (end < rowInfos.length && isTableCandidateRow(rowInfos[end])) {
          const vGap = rowInfos[end - 1].y - rowInfos[end].y;
          if (vGap > row.avgH * 4.2) break;
          end += 1;
        }
        const run = rowInfos.slice(idx, end);
        if (run.length >= 2) {
          const bands: Array<{ minX: number; maxX: number; center: number }> = [];
          const runCells = run.flatMap((r) => r.cells).sort((a, b) => a.x0 - b.x0);
          for (const cell of runCells) {
            const match = bands.find(
              (b) => cell.x0 <= b.maxX + row.avgH * 0.85 && cell.x1 >= b.minX - row.avgH * 0.85
            );
            if (match) {
              match.minX = Math.min(match.minX, cell.x0);
              match.maxX = Math.max(match.maxX, cell.x1);
              match.center = (match.minX + match.maxX) * 0.5;
            } else {
              bands.push({ minX: cell.x0, maxX: cell.x1, center: (cell.x0 + cell.x1) * 0.5 });
            }
          }
          bands.sort((a, b) => a.center - b.center);
          const avgCellWords =
            runCells.reduce((s, c) => s + c.text.split(/\s+/).filter(Boolean).length, 0) /
            Math.max(1, runCells.length);

          if (bands.length >= 2 && bands.length <= 8 && (bands.length >= 3 || avgCellWords <= 4.2)) {
            const grid = run.map((r) => {
              const slots = Array.from({ length: bands.length }, () => '');
              for (const cell of r.cells) {
                let bestIdx = 0;
                let bestDist = Infinity;
                const center = (cell.x0 + cell.x1) * 0.5;
                for (let bi = 0; bi < bands.length; bi += 1) {
                  const overlap = Math.min(cell.x1, bands[bi].maxX) - Math.max(cell.x0, bands[bi].minX);
                  const d = overlap > 0 ? -overlap : Math.abs(center - bands[bi].center);
                  if (d < bestDist) {
                    bestDist = d;
                    bestIdx = bi;
                  }
                }
                slots[bestIdx] = slots[bestIdx] ? `${slots[bestIdx]} ${cell.text}` : cell.text;
              }
              return slots;
            });
            if (prevBaselineY !== null && prevBaselineY - row.y > row.avgH * 1.5) {
              outBlocks.push('');
            }
            outBlocks.push(
              [
                `| ${grid[0].map((c) => c || ' ').join(' | ')} |`,
                `| ${bands.map(() => '---').join(' | ')} |`,
                ...grid.slice(1).map((r) => `| ${r.map((c) => c || ' ').join(' | ')} |`),
              ].join('\n')
            );
            prevBaselineY = run[run.length - 1].y;
            idx = end;
            continue;
          }
        }
      }

      if (prevBaselineY !== null && prevBaselineY - row.y > row.avgH * 1.65) {
        outBlocks.push('');
      }
      outBlocks.push(row.text);
      prevBaselineY = row.y;
      idx += 1;
    }

    return outBlocks.join('\n');
  };

  // Group tagged baseline rows into consecutive `'full'` runs vs `'band'` runs
  interface RowRun {
    kind: 'full' | 'band';
    rows: RowTag[];
  }
  const runs: RowRun[] = [];
  for (const r of taggedRows) {
    const k = r.side === 'full' ? 'full' : 'band';
    const prev = runs[runs.length - 1];
    if (prev && prev.kind === k) {
      prev.rows.push(r);
    } else {
      runs.push({ kind: k, rows: [r] });
    }
  }

  let isMultiColumn = false;
  const assembledSegments: string[] = [];

  for (const run of runs) {
    if (run.kind === 'full') {
      const textSeg = rebuildStream(run.rows.flatMap((r) => r.fullTokens), true);
      if (textSeg.trim()) assembledSegments.push(textSeg);
      continue;
    }

    const leftRows = run.rows.filter((r) => r.leftTokens.length > 0);
    const rightRows = run.rows.filter((r) => r.rightTokens.length > 0);
    const leftTextRows = leftRows.map((r) => r.leftTokens.map((t) => t.str.trim()).join(' ').trim());
    const rightTextRows = rightRows.map((r) => r.rightTokens.map((t) => t.str.trim()).join(' ').trim());
    const avgLeftW =
      leftTextRows.reduce((s, txt) => s + txt.split(/\s+/).filter(Boolean).length, 0) /
      Math.max(1, leftRows.length);
    const avgRightW =
      rightTextRows.reduce((s, txt) => s + txt.split(/\s+/).filter(Boolean).length, 0) /
      Math.max(1, rightRows.length);
    const leftQCount = leftTextRows.filter((t) => qPrefixRe.test(t) || t.split(/\s+/).filter(Boolean).length >= 4).length;
    const rightQCount = rightTextRows.filter((t) => qPrefixRe.test(t) || t.split(/\s+/).filter(Boolean).length >= 4).length;

    const colOverlapY =
      leftRows.length > 0 && rightRows.length > 0
        ? Math.min(Math.max(...leftRows.map((r) => r.y)), Math.max(...rightRows.map((r) => r.y))) -
          Math.max(Math.min(...leftRows.map((r) => r.y)), Math.min(...rightRows.map((r) => r.y)))
        : -Infinity;

    const bandIsTwoCol =
      leftRows.length >= 2 &&
      rightRows.length >= 2 &&
      colOverlapY >= -16 &&
      ((avgLeftW >= 3.0 && avgRightW >= 3.0) || (leftQCount >= 2 && rightQCount >= 2));

    if (bandIsTwoCol) {
      isMultiColumn = true;
      const leftSeg = rebuildStream(leftRows.flatMap((r) => r.leftTokens), false);
      const rightSeg = rebuildStream(rightRows.flatMap((r) => r.rightTokens), false);
      if (leftSeg.trim()) assembledSegments.push(leftSeg);
      if (rightSeg.trim()) assembledSegments.push(rightSeg);
    } else {
      const singleSeg = rebuildStream(run.rows.flatMap((r) => r.fullTokens), true);
      if (singleSeg.trim()) assembledSegments.push(singleSeg);
    }
  }

  const rawText = assembledSegments.join('\n\n');

  const cleanText = sanitizePlainText(rawText, MAX_PAGE_TEXT_CHARS);
  const nonWs = cleanText.replace(/\s+/g, '');
  const alnumCount = (cleanText.match(/[A-Za-z0-9]/g) ?? []).length;
  const wordCount = cleanText.split(/\s+/).filter((w) => /[A-Za-z0-9]{2,}/.test(w)).length;
  const weirdChars = (
    rawText.match(/[\uFFFD\uE000-\uF8FF]|[^\x20-\x7E\n\r\t\u00A0-\u024F\u2000-\u22FF]/g) ?? []
  ).length;
  const garbleRatio = nonWs.length > 0 ? weirdChars / nonWs.length : 0;

  return {
    text: cleanText,
    alnumCount,
    wordCount,
    garbleRatio,
    isMultiColumn,
    wasTruncated: rawText.trim().length > MAX_PAGE_TEXT_CHARS,
    placedTokens: tokens,
  };
}

/** Merges OCR lines from embedded graphics/scans into native PDF text without duplicating native lines or appending diagnostic headers. */
function mergeNativeAndOcrText(nativeText: string, ocrText: string): {
  merged: string;
  addedLines: number;
} {
  const nativeLines = nativeText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const nativeTokenSets = nativeLines.map(
    (l) =>
      new Set(
        l
          .toLowerCase()
          .replace(/[^a-z0-9\s]/g, ' ')
          .split(/\s+/)
          .filter((w) => w.length >= 2)
      )
  );

  const ocrLines = ocrText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => (l.match(/[A-Za-z0-9]/g) ?? []).length >= 5);

  const uniqueOcrLines: string[] = [];
  for (const line of ocrLines) {
    const norm = line.toLowerCase().replace(/[^a-z0-9]/g, '');
    if (norm.length < 4) continue;
    const words = line
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length >= 2);
    const isDuplicate = nativeTokenSets.some((set) => {
      if (set.size === 0 || words.length === 0) return false;
      let overlap = 0;
      for (const w of words) {
        if (set.has(w)) overlap += 1;
      }
      return overlap / Math.max(words.length, set.size) >= 0.55 || overlap / words.length >= 0.72;
    });
    if (!isDuplicate) {
      uniqueOcrLines.push(line);
    }
  }

  if (uniqueOcrLines.length === 0) {
    return { merged: nativeText, addedLines: 0 };
  }

  return {
    merged: `${nativeText.trim()}\n\n${uniqueOcrLines.join('\n')}`,
    addedLines: uniqueOcrLines.length,
  };
}

/** Extracts raw raster image bytes embedded inside a PDF page in headless Node environments. */
async function extractNodePdfPageRasterFallback(
  page: {
    getOperatorList: () => Promise<{ fnArray: number[]; argsArray: unknown[][] }>;
    objs: { has: (id: string) => boolean; get: (id: string) => unknown };
    commonObjs?: { has: (id: string) => boolean; get: (id: string) => unknown };
  },
  imageOpIds: Set<number>
): Promise<{ bytes: Uint8Array; mimeType: string; width: number; height: number } | null> {
  if (typeof window !== 'undefined' && typeof document !== 'undefined') return null;
  try {
    const dynamicImport = new Function('mod', 'return import(mod)') as (
      mod: string
    ) => Promise<{
      default?: (
        buf: Uint8Array,
        opts: { raw: { width: number; height: number; channels: 1 | 3 | 4 } }
      ) => { png: () => { toBuffer: () => Promise<Buffer> } };
    }>;
    const sharpMod = await dynamicImport('sharp');
    const sharpFn = sharpMod.default;
    if (!sharpFn) return null;

    const opList = await page.getOperatorList();
    let bestImg: {
      width: number;
      height: number;
      channels: 1 | 3 | 4;
      data: Uint8Array | Uint8ClampedArray;
      pixels: number;
    } | null = null;

    for (let idx = 0; idx < opList.fnArray.length; idx += 1) {
      if (!imageOpIds.has(opList.fnArray[idx])) continue;
      const objId = opList.argsArray[idx]?.[0];
      if (typeof objId !== 'string') continue;
      const imgObj = (
        page.objs.has(objId)
          ? page.objs.get(objId)
          : page.commonObjs?.has(objId)
            ? page.commonObjs.get(objId)
            : null
      ) as {
        width?: number;
        height?: number;
        kind?: number;
        data?: Uint8Array | Uint8ClampedArray;
      } | null;
      if (!imgObj || !imgObj.data || !imgObj.width || !imgObj.height) continue;
      const pixelCount = imgObj.width * imgObj.height;
      if (pixelCount < 400) continue;
      const channels: 0 | 1 | 3 | 4 =
        imgObj.data.length === pixelCount * 4
          ? 4
          : imgObj.data.length === pixelCount * 3
            ? 3
            : imgObj.data.length === pixelCount
              ? 1
              : 0;
      if (channels === 0) continue;
      if (!bestImg || pixelCount > bestImg.pixels) {
        bestImg = {
          width: imgObj.width,
          height: imgObj.height,
          channels,
          data: imgObj.data,
          pixels: pixelCount,
        };
      }
    }

    if (bestImg) {
      const pngBuf = await sharpFn(new Uint8Array(bestImg.data), {
        raw: { width: bestImg.width, height: bestImg.height, channels: bestImg.channels },
      })
        .png()
        .toBuffer();
      return {
        bytes: new Uint8Array(pngBuf),
        mimeType: 'image/png',
        width: bestImg.width,
        height: bestImg.height,
      };
    }
  } catch {
    // Non-fatal fallback; browser canvas or pdfPageRenderer handles rendering
  }
  return null;
}

function classifyPageStatus(params: {
  text: string;
  ocrApplied: boolean;
  ocrConfidence: number | null;
  warnings: string[];
  errors: string[];
}): { status: ExtractionQualityStatus; isIncomplete: boolean } {
  const alnum = (params.text.match(/[A-Za-z0-9]/g) ?? []).length;
  if (params.errors.length > 0 && alnum < 15) {
    return { status: 'failed', isIncomplete: true };
  }
  if (alnum < 15) {
    return { status: 'needs_review', isIncomplete: true };
  }
  if (params.ocrApplied && (params.ocrConfidence ?? 0) < 42) {
    return { status: 'needs_review', isIncomplete: alnum < 60 };
  }
  if (
    params.errors.length > 0 ||
    params.warnings.length > 0 ||
    (params.ocrApplied && (params.ocrConfidence ?? 100) < 65)
  ) {
    return { status: 'completed_with_warnings', isIncomplete: false };
  }
  return { status: 'completed', isIncomplete: false };
}

function buildScaleTransform(
  fromW: number,
  fromH: number,
  toW: number,
  toH: number
): OcrToPageSpaceTransform {
  const safeFromW = Math.max(1, fromW);
  const safeFromH = Math.max(1, fromH);
  return {
    ocrWidth: safeFromW,
    ocrHeight: safeFromH,
    pageWidth: Math.max(1, toW),
    pageHeight: Math.max(1, toH),
    rectifiedWidth: safeFromW,
    rectifiedHeight: safeFromH,
    ocrRotationDeg: 0,
    pageRotationDeg: 0,
  };
}

function isIdentityTransform(tx: OcrToPageSpaceTransform): boolean {
  return (
    Math.abs(tx.ocrWidth - tx.pageWidth) < 1e-4 &&
    Math.abs(tx.ocrHeight - tx.pageHeight) < 1e-4 &&
    Math.abs((tx.ocrRotationDeg ?? 0) - (tx.pageRotationDeg ?? 0)) < 1e-4 &&
    Math.abs(tx.cropOffsetX ?? 0) < 1e-4 &&
    Math.abs(tx.cropOffsetY ?? 0) < 1e-4
  );
}

function mapBboxToPageSpace<T extends { x: number; y: number; width: number; height: number }>(
  bbox: T | undefined,
  tx: OcrToPageSpaceTransform
): T | undefined {
  if (!bbox) return undefined;
  if (isIdentityTransform(tx)) return bbox;
  const mapped = mapOcrBoxToPageSpace(bbox, tx);
  return {
    ...bbox,
    x: mapped.x,
    y: mapped.y,
    width: mapped.width,
    height: mapped.height,
  };
}

function mapWordBoxesWithTx(
  boxes: OcrWordBox[] | undefined,
  tx: OcrToPageSpaceTransform
): OcrWordBox[] | undefined {
  if (!boxes || boxes.length === 0) return boxes;
  if (isIdentityTransform(tx)) return boxes;
  return boxes.map((w) => {
    const wb = mapOcrBoxToPageSpace({ x0: w.x0, y0: w.y0, x1: w.x1, y1: w.y1 }, tx);
    const lb = mapOcrBoxToPageSpace({ x0: w.x0, y0: w.lineY0, x1: w.x1, y1: w.lineY1 }, tx);
    return {
      ...w,
      x0: wb.x,
      y0: wb.y,
      x1: Math.round((wb.x + wb.width) * 10) / 10,
      y1: Math.round((wb.y + wb.height) * 10) / 10,
      lineY0: lb.y,
      lineY1: Math.round((lb.y + lb.height) * 10) / 10,
    };
  });
}

function mapLineBoxesWithTx(
  lines: OcrLineBox[] | undefined,
  tx: OcrToPageSpaceTransform
): OcrLineBox[] | undefined {
  if (!lines || lines.length === 0) return lines;
  if (isIdentityTransform(tx)) return lines;
  return lines.map((l) => {
    const lb = mapOcrBoxToPageSpace({ x0: l.x0, y0: l.y0, x1: l.x1, y1: l.y1 }, tx);
    return {
      ...l,
      x0: lb.x,
      y0: lb.y,
      x1: Math.round((lb.x + lb.width) * 10) / 10,
      y1: Math.round((lb.y + lb.height) * 10) / 10,
    };
  });
}

function mapUncertainSpansWithTx(
  spans: UncertainSpan[],
  tx: OcrToPageSpaceTransform
): UncertainSpan[] {
  if (spans.length === 0 || isIdentityTransform(tx)) return spans;
  return spans.map((sp) => {
    if (!sp.bbox) return sp;
    const b = mapOcrBoxToPageSpace(sp.bbox, tx);
    return {
      ...sp,
      bbox: {
        x0: b.x,
        y0: b.y,
        x1: Math.round((b.x + b.width) * 10) / 10,
        y1: Math.round((b.y + b.height) * 10) / 10,
      },
    };
  });
}

function mapBlockToPageSpace(
  blk: ReconstructedBlock,
  tx: OcrToPageSpaceTransform
): ReconstructedBlock {
  if (isIdentityTransform(tx)) return blk;
  const sx = tx.pageWidth / Math.max(1, tx.ocrWidth);
  const sy = tx.pageHeight / Math.max(1, tx.ocrHeight);
  return {
    ...blk,
    bbox: mapBboxToPageSpace(blk.bbox, tx),
    cropBbox: mapBboxToPageSpace(blk.cropBbox, tx),
    indentPx: blk.indentPx !== undefined ? Math.round(blk.indentPx * sx) : undefined,
    lineSpacingPx:
      blk.lineSpacingPx !== undefined ? Math.round(blk.lineSpacingPx * sy * 10) / 10 : undefined,
    paragraphSpacingPx:
      blk.paragraphSpacingPx !== undefined
        ? Math.round(blk.paragraphSpacingPx * sy * 10) / 10
        : undefined,
    fontSizeEstimate:
      blk.fontSizeEstimate !== undefined
        ? Math.round(blk.fontSizeEstimate * sy * 10) / 10
        : undefined,
    spans: blk.spans?.map((sp) => ({
      ...sp,
      fontSize: sp.fontSize !== undefined ? Math.round(sp.fontSize * sy * 10) / 10 : undefined,
      bbox: mapBboxToPageSpace(sp.bbox, tx),
    })),
    table: blk.table
      ? { ...blk.table, bbox: mapBboxToPageSpace(blk.table.bbox, tx) }
      : undefined,
    diagram: blk.diagram
      ? { ...blk.diagram, bbox: mapBboxToPageSpace(blk.diagram.bbox, tx) }
      : undefined,
  };
}

function extractPdfVectorRectBorders(params: {
  opList: { fnArray: number[]; argsArray: unknown[][] };
  OPS: Record<string, number>;
  pageWidth: number;
  pageHeight: number;
}): PageShapeElement[] {
  const { opList, OPS, pageWidth, pageHeight } = params;
  if (!opList || !Array.isArray(opList.fnArray)) return [];
  type M6 = [number, number, number, number, number, number];
  let ctm: M6 = [1, 0, 0, 1, 0, 0];
  const stack: M6[] = [];
  let subpaths: Array<{ pts: Array<[number, number]>; closed: boolean }> = [];
  let cur: { pts: Array<[number, number]>; closed: boolean } | null = null;
  const rects: PageShapeElement[] = [];

  const toPagePt = (m: M6, x: number, y: number): [number, number] => [
    m[0] * x + m[2] * y + m[4],
    pageHeight - (m[1] * x + m[3] * y + m[5]),
  ];

  const pushRect = (x0: number, y0: number, x1: number, y1: number) => {
    const minX = Math.max(0, Math.min(x0, x1));
    const minY = Math.max(0, Math.min(y0, y1));
    const maxX = Math.min(pageWidth, Math.max(x0, x1));
    const maxY = Math.min(pageHeight, Math.max(y0, y1));
    const w = maxX - minX;
    const h = maxY - minY;
    if (w < 36 || h < 18) return;
    if (w > pageWidth * 0.9 && h > pageHeight * 0.9) return;
    const duplicate = rects.some(
      (r) =>
        Math.abs(r.bbox.x - minX) < 3 &&
        Math.abs(r.bbox.y - minY) < 3 &&
        Math.abs(r.bbox.width - w) < 4 &&
        Math.abs(r.bbox.height - h) < 4
    );
    if (!duplicate) {
      rects.push({
        id: `pdf-rect-${rects.length + 1}`,
        kind: 'rect',
        bbox: {
          x: Math.round(minX * 10) / 10,
          y: Math.round(minY * 10) / 10,
          width: Math.round(w * 10) / 10,
          height: Math.round(h * 10) / 10,
        },
        strokeWidth: 1,
      });
    }
  };

  const flushStroke = (isStroked: boolean) => {
    if (isStroked) {
      for (const sp of subpaths) {
        if (!sp.closed || sp.pts.length < 4) continue;
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const [px, py] of sp.pts) {
          if (px < minX) minX = px;
          if (py < minY) minY = py;
          if (px > maxX) maxX = px;
          if (py > maxY) maxY = py;
        }
        const axisAligned = sp.pts.every(
          ([px, py]) =>
            (Math.abs(px - minX) < 1.5 || Math.abs(px - maxX) < 1.5) &&
            (Math.abs(py - minY) < 1.5 || Math.abs(py - maxY) < 1.5)
        );
        if (axisAligned) pushRect(minX, minY, maxX, maxY);
      }
    }
    subpaths = [];
    cur = null;
  };

  for (let i = 0; i < opList.fnArray.length; i += 1) {
    const fn = opList.fnArray[i];
    const args = opList.argsArray[i] ?? [];
    if (fn === OPS.save) {
      stack.push([...ctm] as M6);
    } else if (fn === OPS.restore) {
      const prev = stack.pop();
      if (prev) ctm = prev;
    } else if (fn === OPS.transform && args.length >= 6) {
      const a = Number(args[0]) || 0;
      const b = Number(args[1]) || 0;
      const c = Number(args[2]) || 0;
      const d = Number(args[3]) || 0;
      const e = Number(args[4]) || 0;
      const f = Number(args[5]) || 0;
      ctm = [
        ctm[0] * a + ctm[2] * b,
        ctm[1] * a + ctm[3] * b,
        ctm[0] * c + ctm[2] * d,
        ctm[1] * c + ctm[3] * d,
        ctm[0] * e + ctm[2] * f + ctm[4],
        ctm[1] * e + ctm[3] * f + ctm[5],
      ];
    } else if (fn === OPS.constructPath && typeof args[0] === 'number') {
      const buffers = Array.isArray(args[1])
        ? args[1]
        : args[1] && ArrayBuffer.isView(args[1])
          ? [args[1]]
          : [];
      for (const b of buffers) {
        const arr = b as ArrayLike<number>;
        let k = 0;
        while (k < arr.length) {
          const op = arr[k++];
          if (op === 0 && k + 1 < arr.length) {
            cur = { pts: [toPagePt(ctm, arr[k], arr[k + 1])], closed: false };
            subpaths.push(cur);
            k += 2;
          } else if (op === 1 && k + 1 < arr.length) {
            if (cur) cur.pts.push(toPagePt(ctm, arr[k], arr[k + 1]));
            k += 2;
          } else if (op === 2) {
            k += 6;
          } else if (op === 3 && k + 3 < arr.length) {
            const p0 = toPagePt(ctm, arr[k], arr[k + 1]);
            const p1 = toPagePt(ctm, arr[k] + arr[k + 2], arr[k + 1] + arr[k + 3]);
            cur = {
              pts: [p0, [p1[0], p0[1]], p1, [p0[0], p1[1]], p0],
              closed: true,
            };
            subpaths.push(cur);
            k += 4;
          } else if (op === 4) {
            if (cur) cur.closed = true;
          } else break;
        }
      }
      const paintOp = args[0];
      flushStroke(
        paintOp === OPS.stroke ||
          paintOp === OPS.closeStroke ||
          paintOp === OPS.fillStroke ||
          paintOp === OPS.eoFillStroke ||
          paintOp === OPS.closeFillStroke ||
          paintOp === OPS.closeEOFillStroke
      );
    } else if (fn === OPS.rectangle && args.length >= 4) {
      const rx = Number(args[0]);
      const ry = Number(args[1]);
      const rw = Number(args[2]);
      const rh = Number(args[3]);
      if ([rx, ry, rw, rh].every(Number.isFinite)) {
        const p0 = toPagePt(ctm, rx, ry);
        const p1 = toPagePt(ctm, rx + rw, ry + rh);
        cur = { pts: [p0, [p1[0], p0[1]], p1, [p0[0], p1[1]], p0], closed: true };
        subpaths.push(cur);
      }
    } else if (
      fn === OPS.stroke ||
      fn === OPS.closeStroke ||
      fn === OPS.fillStroke ||
      fn === OPS.eoFillStroke ||
      fn === OPS.closeFillStroke
    ) {
      flushStroke(true);
    } else if (fn === OPS.fill || fn === OPS.eoFill || fn === OPS.endPath) {
      flushStroke(false);
    }
  }
  return rects.slice(0, 20);
}

function toExtractedWordBoxes(
  boxes: OcrWordBox[] | undefined
): ExtractedPageContent['wordBoxes'] {
  if (!boxes || boxes.length === 0) return undefined;
  return boxes.map((w) => ({
    text: w.text,
    confidence: w.confidence,
    x0: w.x0,
    y0: w.y0,
    x1: w.x1,
    y1: w.y1,
    lineY0: w.lineY0,
    lineY1: w.lineY1,
    bold: w.bold,
    italic: w.italic,
    pointSize: w.pointSize,
    bbox: {
      x: w.x0,
      y: w.y0,
      width: Math.max(0, Math.round((w.x1 - w.x0) * 10) / 10),
      height: Math.max(0, Math.round((w.y1 - w.y0) * 10) / 10),
    },
  }));
}

function toExtractedLineBoxes(
  lines: OcrLineBox[] | undefined
): ExtractedPageContent['lineBoxes'] {
  if (!lines || lines.length === 0) return undefined;
  return lines.map((l) => ({
    text: l.text,
    confidence: l.confidence,
    x0: l.x0,
    y0: l.y0,
    x1: l.x1,
    y1: l.y1,
    bbox: {
      x: l.x0,
      y: l.y0,
      width: Math.max(0, Math.round((l.x1 - l.x0) * 10) / 10),
      height: Math.max(0, Math.round((l.y1 - l.y0) * 10) / 10),
    },
  }));
}

/**
 * Enforces the Batch 2 page-space invariant: every bbox on the page must lie inside
 * [0, pageWidth] x [0, pageHeight]. Minor rounding overhang (<= 1 px) is clamped
 * silently; anything beyond 1 px is clamped and adds an explicit warning on the page.
 */
export function enforcePageSpaceBounds(page: ExtractedPageContent): ExtractedPageContent {
  const pw = page.pageWidth;
  const ph = page.pageHeight;
  if (!pw || !ph || pw <= 0 || ph <= 0) return page;

  let exceededCount = 0;
  const tol = 1.0;
  const round1 = (v: number) => Math.round(v * 10) / 10;

  const clampRect = (box: { x: number; y: number; width: number; height: number } | undefined) => {
    if (!box) return box;
    const x2 = box.x + box.width;
    const y2 = box.y + box.height;
    if (box.x < -tol || box.y < -tol || x2 > pw + tol || y2 > ph + tol || box.width < 0 || box.height < 0) {
      exceededCount += 1;
    }
    const nx = round1(Math.max(0, Math.min(pw, box.x)));
    const ny = round1(Math.max(0, Math.min(ph, box.y)));
    const nx2 = round1(Math.max(nx, Math.min(pw, x2)));
    const ny2 = round1(Math.max(ny, Math.min(ph, y2)));
    box.x = nx;
    box.y = ny;
    box.width = round1(Math.max(0, nx2 - nx));
    box.height = round1(Math.max(0, ny2 - ny));
    return box;
  };

  const clampCorners = (box: { x0: number; y0: number; x1: number; y1: number } | undefined) => {
    if (!box) return box;
    if (box.x0 < -tol || box.y0 < -tol || box.x1 > pw + tol || box.y1 > ph + tol) {
      exceededCount += 1;
    }
    const nx0 = round1(Math.max(0, Math.min(pw, box.x0)));
    const ny0 = round1(Math.max(0, Math.min(ph, box.y0)));
    const nx1 = round1(Math.max(nx0, Math.min(pw, box.x1)));
    const ny1 = round1(Math.max(ny0, Math.min(ph, box.y1)));
    box.x0 = nx0;
    box.y0 = ny0;
    box.x1 = nx1;
    box.y1 = ny1;
    return box;
  };

  for (const w of page.wordBoxes ?? []) {
    clampCorners(w);
    clampRect(w.bbox);
    if (w.lineY0 !== undefined) w.lineY0 = round1(Math.max(0, Math.min(ph, w.lineY0)));
    if (w.lineY1 !== undefined) w.lineY1 = round1(Math.max(w.lineY0 ?? 0, Math.min(ph, w.lineY1)));
  }
  for (const l of page.lineBoxes ?? []) {
    clampCorners(l);
    clampRect(l.bbox);
  }
  for (const u of page.uncertainSpans ?? []) {
    if (u.bbox) clampCorners(u.bbox);
  }
  for (const blk of page.blocks ?? []) {
    clampRect(blk.bbox);
    clampRect(blk.cropBbox);
    for (const sp of blk.spans ?? []) {
      clampRect(sp.bbox);
    }
    if (blk.table?.bbox) clampRect(blk.table.bbox);
    if (blk.diagram?.bbox) clampRect(blk.diagram.bbox);
  }
  for (const tbl of page.tables ?? []) {
    clampRect(tbl.bbox);
  }
  for (const f of page.formulas ?? []) {
    clampRect(f.bbox);
  }
  for (const s of page.shapes ?? []) {
    clampRect(s.bbox);
  }
  for (const d of page.diagrams ?? []) {
    clampRect(d.bbox);
  }
  for (const h of page.handwritingRegions ?? []) {
    clampRect(h.bbox);
  }
  for (const q of page.omrResult ?? []) {
    for (const b of q.bubbles ?? []) {
      clampRect(b.bbox);
    }
  }
  for (const ff of page.formFields ?? []) {
    clampRect(ff.bbox);
  }
  for (const sig of page.signatures ?? []) {
    clampRect(sig.bbox);
  }
  for (const st of page.stamps ?? []) {
    clampRect(st.bbox);
  }

  if (exceededCount > 0) {
    const warn = `Clamped ${exceededCount} bounding box(es) outside page-space bounds [0, ${pw}] x [0, ${ph}].`;
    if (!page.warnings.includes(warn)) {
      page.warnings = [...page.warnings, warn];
    }
  }

  return page;
}

function boxOverlapShareOfA(
  a: { x: number; y: number; width: number; height: number } | undefined,
  b: { x: number; y: number; width: number; height: number } | undefined
): number {
  if (!a || !b || a.width <= 0 || a.height <= 0 || b.width <= 0 || b.height <= 0) return 0;
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.width, b.x + b.width);
  const y1 = Math.min(a.y + a.height, b.y + b.height);
  if (x1 <= x0 || y1 <= y0) return 0;
  return ((x1 - x0) * (y1 - y0)) / (a.width * a.height);
}

/**
 * Crops visual assets for every `diagram` and `logo` block from the aligned colour
 * page-space (or fallback grayscale) buffer so Vision/Surya diagram blocks always render
 * real cropped images rather than plain placeholder descriptions.
 */
async function populateDiagramAndLogoCrops(params: {
  blocks: ReconstructedBlock[];
  diagrams: ExtractedDiagramAsset[];
  docId: string;
  pageNumber: number;
  gray?: Uint8Array;
  rgba?: Uint8ClampedArray;
  pixelWidth: number;
  pixelHeight: number;
  pageWidth: number;
  pageHeight: number;
}): Promise<void> {
  const { blocks, diagrams, docId, pageNumber, gray, rgba, pixelWidth, pixelHeight, pageWidth, pageHeight } = params;
  if ((!gray && !rgba) || pixelWidth <= 0 || pixelHeight <= 0 || pageWidth <= 0 || pageHeight <= 0) {
    return;
  }
  const toPxX = pixelWidth / pageWidth;
  const toPxY = pixelHeight / pageHeight;

  for (const blk of blocks) {
    if (blk.kind !== 'diagram' && blk.kind !== 'logo') continue;
    const box = blk.diagram?.bbox ?? blk.cropBbox ?? blk.bbox;
    if (!box || box.width < 4 || box.height < 4) continue;

    const matchingAsset = diagrams.find(
      (d) =>
        (blk.diagram?.id && d.id === blk.diagram.id) ||
        (d.bbox && boxOverlapShareOfA(box, d.bbox) >= 0.4 && boxOverlapShareOfA(d.bbox, box) >= 0.35)
    );
    let cropUrl =
      blk.diagram?.dataUrl ||
      blk.diagram?.originalCropDataUrl ||
      blk.originalCropDataUrl ||
      matchingAsset?.dataUrl ||
      matchingAsset?.originalCropDataUrl;

    if (!cropUrl) {
      cropUrl = await cropImageRegionToPngDataUrl({
        rgba,
        gray: rgba ? undefined : gray,
        width: pixelWidth,
        height: pixelHeight,
        bbox: {
          x: box.x * toPxX,
          y: box.y * toPxY,
          width: box.width * toPxX,
          height: box.height * toPxY,
        },
        paddingPx: 8,
      });
    }
    if (!cropUrl) continue;

    const assetId = blk.diagram?.id ?? `p${pageNumber}-${blk.kind}-${blk.id}`;
    const ref =
      blk.diagram?.storageRef ??
      matchingAsset?.storageRef ??
      (await documentStorageAdapter.putBinary({
        folder: 'diagrams',
        docId,
        fileName: `${assetId}.png`,
        mimeType: 'image/png',
        dataUrl: cropUrl,
      }));

    const enrichedAsset: ExtractedDiagramAsset = {
      id: assetId,
      pageNumber,
      caption: blk.diagram?.caption || (blk.kind === 'logo' ? 'Logo' : 'Diagram'),
      kind: blk.diagram?.kind ?? (blk.kind === 'logo' ? 'logo' : 'diagram'),
      extractedLabels: blk.diagram?.extractedLabels ?? matchingAsset?.extractedLabels,
      vectorScene: blk.diagram?.vectorScene ?? matchingAsset?.vectorScene,
      mimeType: 'image/png',
      dataUrl: cropUrl,
      originalCropDataUrl: cropUrl,
      storageRef: ref,
      bbox: box,
      width: Math.max(1, Math.round(box.width)),
      height: Math.max(1, Math.round(box.height)),
    };

    blk.diagram = enrichedAsset;
    blk.originalCropDataUrl = cropUrl;
    blk.cropBbox = blk.cropBbox ?? box;
    blk.fidelityStatus = 'exact';

    if (matchingAsset) {
      Object.assign(matchingAsset, enrichedAsset);
    } else {
      const sheetIdx = diagrams.findIndex((d) => d.id.startsWith('scan-sheet-') || d.id.startsWith('pdf-diag-'));
      if (sheetIdx >= 0) diagrams.splice(sheetIdx, 0, enrichedAsset);
      else diagrams.push(enrichedAsset);
    }
  }
}

async function populateUncertainBlockCrops(params: {
  blocks: ReconstructedBlock[];
  gray?: Uint8Array;
  rgba?: Uint8ClampedArray;
  pixelWidth: number;
  pixelHeight: number;
  pageWidth: number;
  pageHeight: number;
}): Promise<void> {
  const { blocks, gray, rgba, pixelWidth, pixelHeight, pageWidth, pageHeight } = params;
  if ((!gray && !rgba) || pixelWidth <= 0 || pixelHeight <= 0 || pageWidth <= 0 || pageHeight <= 0) {
    return;
  }
  const toPxX = pixelWidth / pageWidth;
  const toPxY = pixelHeight / pageHeight;
  let cropsTaken = 0;
  for (const blk of blocks) {
    if (cropsTaken >= 12) break;
    if (blk.originalCropDataUrl) continue;
    const isUncertain = Boolean(blk.uncertain || blk.fidelityStatus === 'uncertain_crop' || blk.kind === 'uncertain');
    if (!isUncertain || !blk.bbox) continue;
    const pxBbox = {
      x: blk.bbox.x * toPxX,
      y: blk.bbox.y * toPxY,
      width: blk.bbox.width * toPxX,
      height: blk.bbox.height * toPxY,
    };
    const dataUrl = await cropImageRegionToPngDataUrl({
      gray,
      rgba,
      width: pixelWidth,
      height: pixelHeight,
      bbox: pxBbox,
      paddingPx: 6,
    });
    if (dataUrl) {
      blk.originalCropDataUrl = dataUrl;
      blk.cropBbox = blk.cropBbox ?? blk.bbox;
      blk.fidelityStatus = 'uncertain_crop';
      cropsTaken += 1;
    }
  }
}

async function processPdfBuffer(params: {
  bytes: Uint8Array;
  docId: string;
  signal?: AbortSignal;
  ocrRunner: OcrRunner;
  pdfPageRenderer?: PdfPageRenderer;
  visionFallback?: VisionFallbackMode;
  visionOcrRunner?: VisionOcrRunner;
  engineMode?: OcrEngineMode;
  suryaRunner?: SuryaOcrRunner;
  language?: string;
  onProgress?: (update: ScanProgressUpdate) => void;
  handwritingAdapter?: HandwritingEngineAdapter;
  mathAdapter?: MathOcrAdapter;
  omrTemplate?: OmrTemplateConfig;
}): Promise<{
  pages: ExtractedPageContent[];
  diagrams: ExtractedDiagramAsset[];
  tables: ExtractedTable[];
  formulas: ExtractedFormula[];
  qrMatches: QrCodeMatch[];
  averageOcrConfidence: number | null;
  optimizedPreviewUrl?: string;
  processedPages: number[];
  unprocessedPages: number[];
  pdfWarnings: string[];
  omrPages: OmrScanResult[];
  formPages: FormExtractionResult[];
  handwritingPages: HandwritingAnalysisResult[];
  signatures: SignatureDetection[];
  stamps: StampDetection[];
}> {
  throwIfAborted(params.signal);
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  if (typeof window !== 'undefined' && pdfjs.GlobalWorkerOptions) {
    if (!pdfjs.GlobalWorkerOptions.workerSrc) {
      pdfjs.GlobalWorkerOptions.workerSrc = new URL(
        'pdfjs-dist/legacy/build/pdf.worker.mjs',
        import.meta.url
      ).toString();
    }
  }

  const loadingTask = pdfjs.getDocument({
    data: params.bytes.slice(),
    disableWorker: typeof window === 'undefined',
    isEvalSupported: false,
    useSystemFonts: true,
  } as Parameters<typeof pdfjs.getDocument>[0]);

  if (params.signal) {
    params.signal.addEventListener(
      'abort',
      () => {
        void loadingTask.destroy().catch(() => {});
      },
      { once: true }
    );
  }

  const pdfDoc = await loadingTask.promise;
  const totalPagesInPdf = pdfDoc.numPages;
  const totalPages = Math.min(totalPagesInPdf, MAX_PDF_PAGES);
  const processedPages: number[] = [];
  const unprocessedPages: number[] = [];
  for (let p = MAX_PDF_PAGES + 1; p <= totalPagesInPdf; p += 1) {
    unprocessedPages.push(p);
  }

  const pages: ExtractedPageContent[] = [];
  const allDiagrams: ExtractedDiagramAsset[] = [];
  const allTables: ExtractedTable[] = [];
  const allFormulas: ExtractedFormula[] = [];
  const qrMatches: QrCodeMatch[] = [];
  const ocrScores: number[] = [];
  const pdfWarnings: string[] = [];
  const omrPages: OmrScanResult[] = [];
  const formPages: FormExtractionResult[] = [];
  const handwritingPages: HandwritingAnalysisResult[] = [];
  const signatures: SignatureDetection[] = [];
  const stamps: StampDetection[] = [];
  let optimizedPreviewUrl: string | undefined;

  const imageOpIds = new Set<number>([
    pdfjs.OPS.paintImageXObject,
    pdfjs.OPS.paintInlineImageXObject,
  ]);

  interface PdfSinglePageResult {
    pageNo: number;
    pageContent: ExtractedPageContent;
    pageDiagrams: ExtractedDiagramAsset[];
    pageTables: ExtractedTable[];
    pageFormulas: ExtractedFormula[];
    pageQrMatches: QrCodeMatch[];
    ocrScore: number | null;
    renderedPreviewUrl?: string;
    pageOmr?: OmrScanResult;
    pageForms?: FormExtractionResult;
    pageHandwriting?: HandwritingAnalysisResult;
    pageSignatures: SignatureDetection[];
    pageStamps: StampDetection[];
  }

  let completedPdfPages = 0;
  const processSinglePdfPage = async (pageNo: number): Promise<PdfSinglePageResult> => {
    throwIfAborted(params.signal);
    const basePercent = Math.round(((completedPdfPages) / Math.max(1, totalPages)) * 70) + 15;
    params.onProgress?.({
      stage: 'extracting',
      stageLabel: `Inspecting PDF page ${pageNo} of ${totalPages}`,
      currentPage: pageNo,
      totalPages,
      progressPercent: basePercent,
    });

    const page = await pdfDoc.getPage(pageNo);
    const baseViewport = page.getViewport({ scale: 1 });
    const textContent = await page.getTextContent();
    const nativeInspection = extractPdfPageStructuredText(
      textContent.items as PdfTextItemLike[],
      baseViewport.width || 612,
      (textContent as { styles?: Record<string, { fontFamily?: string }> }).styles
    );

    let cleanedPageText = nativeInspection.text;
    let renderedPreviewUrl: string | undefined;
    let highResOcrDataUrl: string | undefined;
    let highResOcrBytes: Uint8Array | undefined;
    let highResMime: string | undefined;
    let hasFullPageRender = false;
    let ocrApplied = false;
    let ocrConfidence: number | null = null;
    let ocrScoreForPage: number | null = null;
    let extractionMethod: PageExtractionMethod = 'native_text';
    let wasTruncated = nativeInspection.wasTruncated;
    const warnings: string[] = [];
    const errors: string[] = [];
    const preprocessingApplied: string[] = [];
    const pageDiagrams: ExtractedDiagramAsset[] = [];
    const pageQrMatches: QrCodeMatch[] = [];
    const vectorShapes: PageShapeElement[] = [];

    let hasEmbeddedGraphics = false;
    let hasVectorDrawings = false;
    try {
      const opList = await page.getOperatorList();
      hasEmbeddedGraphics = opList.fnArray.some((fn: number) => imageOpIds.has(fn));
      const vectorDiagrams = extractPdfVectorDiagrams({
        opList: opList as { fnArray: number[]; argsArray: unknown[][] },
        OPS: pdfjs.OPS as unknown as Record<string, number>,
        pageWidth: baseViewport.width || 612,
        pageHeight: baseViewport.height || 792,
        textTokens: nativeInspection.placedTokens,
        pageNumber: pageNo,
      });
      if (vectorDiagrams.length > 0) {
        hasVectorDrawings = true;
        pageDiagrams.push(...vectorDiagrams);
      }
      const rawVecShapes = extractPdfVectorShapes({
        opList: opList as { fnArray: number[]; argsArray: unknown[][] },
        OPS: pdfjs.OPS as unknown as Record<string, number>,
        pageWidth: baseViewport.width || 612,
        pageHeight: baseViewport.height || 792,
      });
      if (rawVecShapes.length > 0) {
        vectorShapes.push(...rawVecShapes);
      }
      const rectBorders = extractPdfVectorRectBorders({
        opList: opList as { fnArray: number[]; argsArray: unknown[][] },
        OPS: pdfjs.OPS as unknown as Record<string, number>,
        pageWidth: baseViewport.width || 612,
        pageHeight: baseViewport.height || 792,
      });
      if (rectBorders.length > 0) {
        vectorShapes.push(...rectBorders);
      }
    } catch {
      // Non-fatal
    }

    const nativeGarbled = nativeInspection.garbleRatio > 0.16;
    const nativeTooSparse =
      nativeInspection.alnumCount < 60 ||
      (nativeInspection.wordCount < 14 && hasEmbeddedGraphics);
    const needsFullOcr = nativeGarbled || nativeTooSparse;
    const isMixedPage = !needsFullOcr && hasEmbeddedGraphics;

    if (nativeGarbled) {
      warnings.push(
        `Native text encoding on page ${pageNo} appears garbled; triggering OCR recovery.`
      );
    }
    if (nativeInspection.wasTruncated) {
      warnings.push(`Page ${pageNo} exceeded ${MAX_PAGE_TEXT_CHARS} characters and was capped.`);
    }

    if (params.pdfPageRenderer) {
      try {
        const custom = await params.pdfPageRenderer({ pageNumber: pageNo, totalPages });
        if (custom) {
          hasFullPageRender = true;
          highResOcrBytes = custom.bytes;
          highResMime = custom.mimeType || 'image/png';
          highResOcrDataUrl =
            custom.imageDataUrl ??
            (custom.bytes ? uint8ToDataUrl(custom.bytes, highResMime) : undefined);
          if (!highResOcrBytes && highResOcrDataUrl) {
            try {
              const parsed = dataUrlToUint8Array(highResOcrDataUrl);
              highResOcrBytes = parsed.bytes;
              highResMime = parsed.mimeType;
            } catch {
              // Non-fatal
            }
          }
        }
      } catch (err) {
        warnings.push(
          `Custom renderer failed on page ${pageNo}: ${err instanceof Error ? err.message : 'unknown error'}`
        );
      }
    } else if (typeof document !== 'undefined') {
      try {
        const targetScale = Math.min(3.0, Math.max(2.4, 2100 / Math.max(300, baseViewport.width)));
        const ocrViewport = page.getViewport({ scale: targetScale });
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(ocrViewport.width));
        canvas.height = Math.max(1, Math.round(ocrViewport.height));
        const ctx = canvas.getContext('2d');
        if (ctx) {
          hasFullPageRender = true;
          ctx.fillStyle = '#FFFFFF';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          await page.render({ canvasContext: ctx, viewport: ocrViewport, canvas }).promise;
          highResOcrDataUrl = canvas.toDataURL('image/png');
          highResMime = 'image/png';
          try {
            highResOcrBytes = dataUrlToUint8Array(highResOcrDataUrl).bytes;
          } catch {
            // Non-fatal
          }

          const prevW = Math.min(1280, canvas.width);
          const prevH = Math.max(1, Math.round((canvas.height * prevW) / canvas.width));
          const prevCanvas = document.createElement('canvas');
          prevCanvas.width = prevW;
          prevCanvas.height = prevH;
          const prevCtx = prevCanvas.getContext('2d');
          if (prevCtx) {
            prevCtx.fillStyle = '#FFFFFF';
            prevCtx.fillRect(0, 0, prevW, prevH);
            prevCtx.drawImage(canvas, 0, 0, prevW, prevH);
            renderedPreviewUrl = prevCanvas.toDataURL('image/jpeg', 0.85);
            try {
              const imgData = prevCtx.getImageData(0, 0, prevW, prevH);
              const grayBuf = new Uint8Array(prevW * prevH);
              for (let k = 0; k < grayBuf.length; k += 1) {
                const off = k * 4;
                grayBuf[k] = Math.round(
                  0.299 * imgData.data[off] +
                    0.587 * imgData.data[off + 1] +
                    0.114 * imgData.data[off + 2]
                );
              }
              const pageCodes = scanBarcodesAndQrFromBuffer({
                rgba: imgData.data,
                gray: grayBuf,
                width: prevW,
                height: prevH,
                pageNumber: pageNo,
                fastMode: (params.visionFallback ?? 'off') !== 'off',
              });
              for (const code of pageCodes) {
                if (!code.unreadableDetected) pageQrMatches.push(code);
              }
            } catch {
              // Ignore QR/barcode scan issues
            }
          }

          if (
            (hasEmbeddedGraphics || hasVectorDrawings) &&
            pageDiagrams.length === 0 &&
            renderedPreviewUrl
          ) {
            const ref = await documentStorageAdapter.putBinary({
              folder: 'diagrams',
              docId: params.docId,
              fileName: `pdf-page-${pageNo}-diagram.jpg`,
              mimeType: 'image/jpeg',
              dataUrl: renderedPreviewUrl,
            });
            pageDiagrams.push({
              id: `pdf-diag-${pageNo}`,
              pageNumber: pageNo,
              caption: `Embedded figure / page graphic (Page ${pageNo})`,
              kind: 'diagram',
              mimeType: 'image/jpeg',
              dataUrl: renderedPreviewUrl,
              storageRef: ref,
              width: canvas.width,
              height: canvas.height,
            });
          }
        }
      } catch {
        warnings.push(`Visual preview render unavailable for page ${pageNo}.`);
      }
    } else if (hasEmbeddedGraphics && (needsFullOcr || isMixedPage)) {
      const nodeRaster = await extractNodePdfPageRasterFallback(
        page as unknown as Parameters<typeof extractNodePdfPageRasterFallback>[0],
        imageOpIds
      );
      if (nodeRaster) {
        highResOcrBytes = nodeRaster.bytes;
        highResMime = nodeRaster.mimeType;
        highResOcrDataUrl = uint8ToDataUrl(nodeRaster.bytes, nodeRaster.mimeType);
      }
    }

    let ocrEngineUsed: ExtractedPageContent['ocrEngineUsed'];
    let ocrCoordinateGranularity: CoordinateGranularity | undefined;
    let visionFallbackUsed = false;
    let visionFallbackError: string | undefined;
    let uncertainSpans: UncertainSpan[] = [];
    let perspectiveCorrected = false;
    let pageLineBoxes: OcrLineBox[] | undefined;
    let pageWordBoxes: OcrWordBox[] | undefined;
    let ocrResPageWidth: number | undefined;
    let ocrResToPageTx: OcrToPageSpaceTransform | undefined;
    let pagePrep: PreprocessedImageResult | undefined;
    let pageSuryaBlocks: ReconstructedBlock[] | undefined;
    let pageSuryaEquations: ExtractedFormula[] = [];
    let pageSuryaTables: ExtractedTable[] = [];

    const canRunOcr = Boolean(highResOcrBytes || highResOcrDataUrl);
    if ((needsFullOcr || isMixedPage) && canRunOcr) {
      params.onProgress?.({
        stage: 'ocr',
        stageLabel: needsFullOcr
          ? `Running OCR on scanned PDF page ${pageNo} of ${totalPages}`
          : `Inspecting embedded graphics on mixed page ${pageNo} of ${totalPages}`,
        currentPage: pageNo,
        totalPages,
        progressPercent: basePercent + 5,
        preprocessingStatus: 'Adaptive contrast & deskew active',
      });
      try {
        const ocrRes = await params.ocrRunner({
          imageDataUrl: highResOcrDataUrl,
          bytes: highResOcrBytes,
          mimeType: highResMime || 'image/png',
          pageNumber: pageNo,
          signal: params.signal,
          visionFallback: params.visionFallback ?? 'off',
          visionOcrRunner: params.visionOcrRunner,
          engineMode: params.engineMode,
          suryaRunner: params.suryaRunner,
          language: params.language,
          onOcrProgress: (pct, statusText) => {
            params.onProgress?.({
              stage: 'ocr',
              stageLabel: `OCR page ${pageNo}/${totalPages} (${pct}%)`,
              currentPage: pageNo,
              totalPages,
              ocrProgress: pct,
              progressPercent: Math.min(88, basePercent + Math.round((pct / 100) * 15)),
              detail: statusText,
            });
          },
        });
        ocrApplied = true;
        ocrConfidence = ocrRes.confidence;
        ocrScoreForPage = ocrRes.confidence;
        ocrEngineUsed = ocrRes.ocrEngineUsed ?? 'tesseract';
        ocrCoordinateGranularity = ocrRes.coordinateGranularity;
        visionFallbackUsed = Boolean(ocrRes.visionFallbackUsed);
        visionFallbackError = ocrRes.visionFallbackError;
        uncertainSpans = ocrRes.uncertainSpans ?? [];
        pageLineBoxes = ocrRes.lineBoxes;
        pageWordBoxes = ocrRes.wordBoxes;
        ocrResPageWidth = ocrRes.pageWidth;
        ocrResToPageTx = ocrRes.ocrToPageTransform;
        pagePrep = ocrRes.preprocessed;
        perspectiveCorrected = Boolean(ocrRes.perspectiveCorrected);
        pageSuryaBlocks = ocrRes.suryaBlocks;
        pageSuryaEquations = ocrRes.suryaEquations ?? [];
        pageSuryaTables = ocrRes.suryaTables ?? [];
        if (ocrRes.preprocessed?.appliedSteps) {
          preprocessingApplied.push(...ocrRes.preprocessed.appliedSteps);
        }
        if (ocrRes.preprocessed?.previewDataUrl) {
          renderedPreviewUrl = ocrRes.preprocessed.previewDataUrl;
        }
        if (ocrRes.warnings) warnings.push(...ocrRes.warnings);

        if (needsFullOcr) {
          extractionMethod = 'ocr';
          const ocrAlnum = (ocrRes.text.match(/[A-Za-z0-9]/g) ?? []).length;
          if (nativeGarbled || ocrAlnum >= nativeInspection.alnumCount) {
            cleanedPageText = ocrRes.text;
          } else if (ocrAlnum > 0) {
            const merged = mergeNativeAndOcrText(cleanedPageText, ocrRes.text);
            cleanedPageText = merged.merged;
            extractionMethod = 'hybrid_native_plus_ocr';
          }
        } else {
          const merged = mergeNativeAndOcrText(cleanedPageText, ocrRes.text);
          if (merged.addedLines > 0) {
            cleanedPageText = sanitizePlainText(merged.merged, MAX_PAGE_TEXT_CHARS);
            extractionMethod = 'hybrid_native_plus_ocr';
            if (merged.merged.length > MAX_PAGE_TEXT_CHARS) wasTruncated = true;
          }
        }
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError') throw err;
        errors.push(
          `OCR failed on page ${pageNo}: ${err instanceof Error ? err.message : 'unknown error'}`
        );
      }
    } else if (needsFullOcr && !canRunOcr) {
      warnings.push(
        `Page ${pageNo} appears scanned or image-based (${nativeInspection.alnumCount} native alphanumeric chars), but no visual rasterizer was available to run OCR.`
      );
    }

    const usePageRasterForFullPage = hasFullPageRender || needsFullOcr;

    let visualGray: Uint8Array | undefined = usePageRasterForFullPage
      ? pagePrep?.isPageSpaceOnly
        ? pagePrep.pageSpaceGray
        : pagePrep?.ocrGray
      : undefined;
    let visualRgba: Uint8ClampedArray | undefined = usePageRasterForFullPage
      ? pagePrep?.isPageSpaceOnly
        ? pagePrep.pageSpaceRgba
        : pagePrep?.orientedRgba ??
          (pagePrep && pagePrep.originalWidth === pagePrep.width && pagePrep.originalHeight === pagePrep.height
            ? pagePrep.rawRgba
            : undefined)
      : undefined;
    let visualW = usePageRasterForFullPage ? pagePrep?.width ?? 0 : 0;
    let visualH = usePageRasterForFullPage ? pagePrep?.height ?? 0 : 0;

    let decodedRenderRgba: Uint8ClampedArray | undefined;
    let decodedRenderW = 0;
    let decodedRenderH = 0;

    if (
      usePageRasterForFullPage &&
      (!visualGray || visualW <= 0 || visualH <= 0) &&
      (highResOcrBytes || highResOcrDataUrl)
    ) {
      try {
        const rawBytes = highResOcrBytes ?? dataUrlToUint8Array(highResOcrDataUrl!).bytes;
        const decoded = await decodeBytesToRgbaAndGray(rawBytes, highResMime || 'image/png');
        visualGray = decoded.gray;
        visualRgba = decoded.rgba;
        visualW = decoded.width;
        visualH = decoded.height;
        decodedRenderRgba = decoded.rgba;
        decodedRenderW = decoded.width;
        decodedRenderH = decoded.height;
      } catch {
        // Non-fatal
      }
    }

    const pdfPtW = baseViewport.width || 612;
    const pdfPtH = baseViewport.height || 792;

    let canonicalPageImageUrl: string | undefined = usePageRasterForFullPage
      ? pagePrep?.originalPreviewDataUrl
      : undefined;
    let pageSpaceW = usePageRasterForFullPage ? pagePrep?.pageSpaceWidth ?? 0 : 0;
    let pageSpaceH = usePageRasterForFullPage ? pagePrep?.pageSpaceHeight ?? 0 : 0;
    const pageRotationDeg = usePageRasterForFullPage ? pagePrep?.totalRotationDeg ?? 0 : 0;

    if (
      usePageRasterForFullPage &&
      !canonicalPageImageUrl &&
      (decodedRenderRgba || (visualRgba && visualW > 0 && visualH > 0))
    ) {
      try {
        const srcRgba = decodedRenderRgba ?? visualRgba!;
        const srcW = decodedRenderW || visualW;
        const srcH = decodedRenderH || visualH;
        const enc = await encodeRgbaCompressedDataUrl({
          rgba: srcRgba,
          width: srcW,
          height: srcH,
          maxLongEdge: 1800,
          quality: 0.82,
        });
        canonicalPageImageUrl = enc.dataUrl;
        pageSpaceW = enc.width;
        pageSpaceH = enc.height;
      } catch {
        // Non-fatal fallback below
      }
    }

    const isNativePointSpace = !needsFullOcr && Boolean(nativeInspection.placedTokens?.length);
    const hasRenderedPageImage = Boolean(canonicalPageImageUrl && pageSpaceW > 0 && pageSpaceH > 0);
    const unifiedW = hasRenderedPageImage
      ? pageSpaceW
      : isNativePointSpace
        ? pdfPtW
        : visualW || pdfPtW;
    const unifiedH = hasRenderedPageImage
      ? pageSpaceH
      : isNativePointSpace
        ? pdfPtH
        : visualH || pdfPtH;

    const visualTx: OcrToPageSpaceTransform =
      usePageRasterForFullPage &&
      pagePrep?.ocrToPageTransform &&
      Math.abs(pagePrep.ocrToPageTransform.pageWidth - unifiedW) < 1e-4 &&
      Math.abs(pagePrep.ocrToPageTransform.pageHeight - unifiedH) < 1e-4
        ? pagePrep.ocrToPageTransform
        : buildScaleTransform(visualW || unifiedW, visualH || unifiedH, unifiedW, unifiedH);
    const ptToUnifiedTx = buildScaleTransform(pdfPtW, pdfPtH, unifiedW, unifiedH);
    const pageToVisualTx = buildScaleTransform(unifiedW, unifiedH, visualW || unifiedW, visualH || unifiedH);

    const ocrAlreadyInPageSpace = Boolean(ocrResToPageTx || ocrResPageWidth !== undefined);
    const pageSpaceWordBoxes = usePageRasterForFullPage
      ? ocrAlreadyInPageSpace
        ? pageWordBoxes
        : mapWordBoxesWithTx(pageWordBoxes, visualTx)
      : undefined;
    const pageSpaceLineBoxes = usePageRasterForFullPage
      ? ocrAlreadyInPageSpace
        ? pageLineBoxes
        : mapLineBoxesWithTx(pageLineBoxes, visualTx)
      : undefined;
    const pageSpaceUncertainSpans = ocrAlreadyInPageSpace
      ? uncertainSpans
      : mapUncertainSpansWithTx(uncertainSpans, visualTx);
    const pageSpaceSuryaBlocks = usePageRasterForFullPage
      ? ocrAlreadyInPageSpace
        ? pageSuryaBlocks
        : pageSuryaBlocks?.map((b) => mapBlockToPageSpace(b, visualTx))
      : undefined;
    const pageSpaceSuryaEquations = ocrAlreadyInPageSpace
      ? pageSuryaEquations
      : pageSuryaEquations.map((f) => ({ ...f, bbox: mapBboxToPageSpace(f.bbox, visualTx) }));
    const pageSpaceSuryaTables = ocrAlreadyInPageSpace
      ? pageSuryaTables
      : pageSuryaTables.map((t) => ({ ...t, bbox: mapBboxToPageSpace(t.bbox, visualTx) }));

    const detectorWordBoxes = mapWordBoxesWithTx(pageSpaceWordBoxes, pageToVisualTx);
    const detectorLineBoxes = mapLineBoxesWithTx(pageSpaceLineBoxes, pageToVisualTx);

    const isGeminiStructured = ocrEngineUsed === 'gemini_vision' && Boolean(pageSpaceSuryaBlocks?.length);
    const geminiDiagramBoxes = (pageSpaceSuryaBlocks ?? [])
      .filter((b) => (b.kind === 'diagram' || b.kind === 'logo') && b.bbox)
      .map((b) => b.bbox!);
    const geminiDiagramBoxesVisual = geminiDiagramBoxes
      .map((b) => mapBboxToPageSpace(b, pageToVisualTx))
      .filter((b): b is NonNullable<typeof b> => Boolean(b));

    const visualTablesRaw =
      visualGray && visualW > 0 && visualH > 0 && !(isGeminiStructured && pageSpaceSuryaTables.length > 0)
        ? extractBorderedTablesFromGrayscale({
            gray: visualGray,
            width: visualW,
            height: visualH,
            pageNumber: pageNo,
            wordBoxes: detectorWordBoxes,
            lineBoxes: detectorLineBoxes,
          })
        : [];
    const visualTables = visualTablesRaw.filter(
      (vt) => !geminiDiagramBoxesVisual.some((db) => boxOverlapShareOfA(vt.bbox, db) >= 0.25 || boxOverlapShareOfA(db, vt.bbox) >= 0.35)
    );
    const mappedVisualTables = visualTables.map((vt) => ({
      ...vt,
      bbox: mapBboxToPageSpace(vt.bbox, visualTx),
    }));
    const textTables = isGeminiStructured ? [] : extractTablesFromText(cleanedPageText, pageNo);
    const pageTables = deduplicateExtractedTables([
      ...pageSpaceSuryaTables.map((t) => enrichExtractedTable(t)),
      ...mappedVisualTables,
      ...textTables.filter((tt) => tt.rows.length > 0 || mappedVisualTables.length === 0),
    ]);

    const hasGeminiDiagramAsset = Boolean(
      (pageSpaceSuryaBlocks ?? []).some((b) => b.kind === 'diagram' || b.kind === 'logo')
    );
    if (!hasVectorDrawings && visualGray && visualW > 0 && visualH > 0 && !(isGeminiStructured && hasGeminiDiagramAsset)) {
      try {
        const rasterFigs = await extractRasterDiagramsFromGrayscale({
          gray: visualGray,
          rgba: visualRgba,
          width: visualW,
          height: visualH,
          pageNumber: pageNo,
          wordBoxes: detectorWordBoxes,
          lineBoxes: detectorLineBoxes,
          ocrText: cleanedPageText,
          excludeBboxes: [
            ...visualTables.map((t) => t.bbox).filter((b): b is NonNullable<typeof b> => Boolean(b)),
            ...geminiDiagramBoxesVisual,
          ],
        });
        if (rasterFigs.length > 0) {
          const nonFullPage = pageDiagrams
            .filter((d) => !d.id.startsWith('pdf-diag-'))
            .map((d) => ({ ...d, bbox: mapBboxToPageSpace(d.bbox, ptToUnifiedTx) }));
          const mappedRasterFigs = rasterFigs.map((fig) => ({
            ...fig,
            bbox: mapBboxToPageSpace(fig.bbox, visualTx),
          }));
          pageDiagrams.length = 0;
          pageDiagrams.push(...nonFullPage, ...mappedRasterFigs);
        }
      } catch {
        // Non-fatal
      }
    } else if (pageDiagrams.length > 0) {
      for (let di = 0; di < pageDiagrams.length; di += 1) {
        if (!pageDiagrams[di].id.startsWith('pdf-diag-')) {
          pageDiagrams[di] = {
            ...pageDiagrams[di],
            bbox: mapBboxToPageSpace(pageDiagrams[di].bbox, ptToUnifiedTx),
          };
        }
      }
    }

    const mappedVectorShapes: PageShapeElement[] = vectorShapes.map((s) => ({
      ...s,
      bbox: mapBboxToPageSpace(s.bbox, ptToUnifiedTx)!,
    }));
    const rasterRuleExcludes = [
      ...visualTables.map((t) => t.bbox).filter((b): b is NonNullable<typeof b> => Boolean(b)),
      ...geminiDiagramBoxesVisual,
    ];
    const rawRasterShapes =
      visualGray && visualW > 0 && visualH > 0
        ? detectGeometricRulesAndBorders(visualGray, visualW, visualH, rasterRuleExcludes)
        : [];
    const mappedRasterShapes: PageShapeElement[] = rawRasterShapes.map((s) => ({
      ...s,
      bbox: mapBboxToPageSpace(s.bbox, visualTx)!,
    }));
    const pageShapes: PageShapeElement[] = [...mappedVectorShapes, ...mappedRasterShapes].slice(0, 48);

    const mathPageImage = await createCanonicalMathPageImage(
      canonicalPageImageUrl,
      visualGray,
      visualW,
      visualH,
      unifiedW,
      unifiedH
    );
    const nativePdfMathWordBoxes = isNativePointSpace
      ? (nativeInspection.placedTokens || []).map((token) => {
          const box = mapOcrBoxToPageSpace(
            { x: token.x, y: token.y, width: token.w, height: token.h },
            ptToUnifiedTx
          );
          return {
            text: token.str,
            confidence: 100,
            x0: box.x,
            y0: box.y,
            x1: box.x + box.width,
            y1: box.y + box.height,
            lineY0: box.y,
            lineY1: box.y + box.height,
            bold: token.bold,
            italic: token.italic,
          };
        })
      : undefined;
    const formulaWordBoxes = pageSpaceWordBoxes ?? nativePdfMathWordBoxes;
    const baseFormulas = await extractMathFormulasAdvanced({
      text: cleanedPageText,
      pageNumber: pageNo,
      wordBoxes: formulaWordBoxes,
      lineBoxes: pageSpaceLineBoxes,
      adapter: params.mathAdapter,
      pageImage: mathPageImage,
    });
    const seenLatexPdf = new Set(pageSpaceSuryaEquations.map((f) => f.latex.replace(/\s+/g, '')));
    const pageFormulas: ExtractedFormula[] = [
      ...pageSpaceSuryaEquations,
      ...baseFormulas.filter((f) => !seenLatexPdf.has(f.latex.replace(/\s+/g, ''))),
    ];

    let pageHandwriting: HandwritingAnalysisResult | undefined;
    let pageOmr: OmrScanResult | undefined;
    let pageForms: FormExtractionResult | undefined;
    let pageSignatures: SignatureDetection[] = [];
    let pageStamps: StampDetection[] = [];

    if (visualGray && visualW > 0 && visualH > 0) {
      const hasBarcodeCue = /\b(?:qr\s*code|barcode|bar\s*code)\b/i.test(cleanedPageText);
      const hasOmrCue = Boolean(params.omrTemplate) || /\b(?:omr|answer\s+sheet|shade\s+(?:the|one|correctly)|bubble\s+sheet)\b/i.test(cleanedPageText);
      const hasFormCue = /\b(?:checkbox|tick\s+the\s+box|declaration\s+form|applicant|registration\s+form)\b|[□☐☑✓✔]/i.test(cleanedPageText);
      const hasHandwritingCue =
        Boolean(params.handwritingAdapter) ||
        /\b(?:handwritten|handwriting|written\s+by\s+hand|\[illegible)/i.test(cleanedPageText) ||
        uncertainSpans.length >= 2 ||
        (ocrConfidence !== null && ocrConfidence < 72);
      const hasSigCue =
        /\b(?:signature|signed|sign\s+here|stamp|official\s+seal|registrar|invigilator)\b/i.test(cleanedPageText) ||
        Boolean(pageSpaceSuryaBlocks?.some((b) => b.kind === 'logo'));

      const codes = scanBarcodesAndQrFromBuffer({
        rgba: visualRgba,
        gray: visualGray,
        width: visualW,
        height: visualH,
        pageNumber: pageNo,
        fastMode: isGeminiStructured && !hasBarcodeCue,
      });
      for (const code of codes) {
        if (!pageQrMatches.some((existing) => existing.payload === code.payload)) {
          pageQrMatches.push(code);
        }
        if (code.warning) warnings.push(code.warning);
      }

      if (!isGeminiStructured || hasOmrCue) {
        const rawOmr = scanOmrSheet({
          gray: visualGray,
          width: visualW,
          height: visualH,
          pageNumber: pageNo,
          ocrText: cleanedPageText,
          template: params.omrTemplate,
        });
        pageOmr = rawOmr.detected
          ? {
              ...rawOmr,
              questions: rawOmr.questions.map((q) => ({
                ...q,
                bubbles: q.bubbles.map((b) => ({
                  ...b,
                  bbox: mapBboxToPageSpace(b.bbox, visualTx)!,
                })),
              })),
            }
          : rawOmr;
        if (pageOmr.detected) {
          warnings.push(...pageOmr.warnings);
        }
      }

      if (!isGeminiStructured || hasFormCue) {
        const rawForms = recognizeFormFields({
          gray: visualGray,
          width: visualW,
          height: visualH,
          pageNumber: pageNo,
          ocrText: cleanedPageText,
          wordBoxes: detectorWordBoxes,
        });
        pageForms = rawForms.detected
          ? {
              ...rawForms,
              fields: rawForms.fields.map((ff) => ({
                ...ff,
                bbox: mapBboxToPageSpace(ff.bbox, visualTx),
              })),
            }
          : rawForms;
        if (pageForms.detected) {
          warnings.push(...pageForms.warnings);
        }
      }

      if (!isGeminiStructured || hasHandwritingCue) {
        const rawHandwriting = await analyzeHandwritingRegions({
          gray: visualGray,
          width: visualW,
          height: visualH,
          pageNumber: pageNo,
          ocrText: cleanedPageText,
          ocrConfidence,
          wordBoxes: detectorWordBoxes,
          lineBoxes: detectorLineBoxes,
          adapter: params.handwritingAdapter,
          isScannedOrRaster: needsFullOcr || isMixedPage,
        });
        pageHandwriting = rawHandwriting.detected
          ? {
              ...rawHandwriting,
              regions: rawHandwriting.regions.map((r) => ({
                ...r,
                bbox: mapBboxToPageSpace(r.bbox, visualTx)!,
              })),
            }
          : rawHandwriting;
      }

      if (!isGeminiStructured || hasSigCue) {
        const sigStamp = detectSignaturesAndStamps({
          rgba: visualRgba,
          gray: visualGray,
          width: visualW,
          height: visualH,
          pageNumber: pageNo,
          ocrText: cleanedPageText,
          wordBoxes: detectorWordBoxes,
        });
        pageSignatures = sigStamp.signatures.map((sig) => ({
          ...sig,
          bbox: mapBboxToPageSpace(sig.bbox, visualTx),
        }));
        pageStamps = sigStamp.stamps.map((st) => ({
          ...st,
          bbox: mapBboxToPageSpace(st.bbox, visualTx),
        }));
      }
    }

    const charCount = cleanedPageText.replace(/\s+/g, '').length;
    const wordCount = cleanedPageText.split(/\s+/).filter(Boolean).length;
    const pageStatus = classifyPageStatus({
      text: cleanedPageText,
      ocrApplied,
      ocrConfidence,
      warnings,
      errors,
    });

    const pageGranularity: CoordinateGranularity = isNativePointSpace
      ? 'word'
      : ocrCoordinateGranularity ??
        (pageSpaceWordBoxes && pageSpaceWordBoxes.length > 0
          ? 'word'
          : pageSpaceLineBoxes && pageSpaceLineBoxes.length > 0
            ? 'line'
            : 'none');

    const mappedPdfTokens = isNativePointSpace
      ? nativeInspection.placedTokens?.map((tok) => {
          const b = mapOcrBoxToPageSpace(
            { x: tok.x, y: tok.y, width: tok.w, height: tok.h },
            ptToUnifiedTx
          );
          return {
            ...tok,
            x: b.x,
            y: b.y,
            w: b.width,
            h: b.height,
          };
        })
      : undefined;

    const pageBlocks =
      pageSpaceSuryaBlocks && pageSpaceSuryaBlocks.length >= 2 && !isNativePointSpace
        ? enrichSuryaBlocksWithExtractedAssets({
            pageNumber: pageNo,
            suryaBlocks: pageSpaceSuryaBlocks,
            tables: pageTables,
            diagrams: pageDiagrams,
            formulas: pageFormulas,
            uncertainSpans: pageSpaceUncertainSpans,
            pageWidth: unifiedW,
            coordinateGranularity: pageGranularity,
          })
        : reconstructPageBlocks({
            pageNumber: pageNo,
            text: cleanedPageText,
            tables: pageTables,
            formulas: pageFormulas,
            diagrams: pageDiagrams,
            lineBoxes: pageSpaceLineBoxes,
            wordBoxes: pageSpaceWordBoxes,
            pdfPlacedTokens: mappedPdfTokens,
            pdfPageWidth: unifiedW,
            pdfPageHeight: unifiedH,
            pageWidth: unifiedW,
            pageHeight: unifiedH,
            uncertainSpans: pageSpaceUncertainSpans,
            shapes: pageShapes,
            coordinateGranularity: pageGranularity,
          });

    await populateDiagramAndLogoCrops({
      blocks: pageBlocks,
      diagrams: pageDiagrams,
      docId: params.docId,
      pageNumber: pageNo,
      gray: pagePrep?.pageSpaceRgba ? undefined : visualGray,
      rgba: pagePrep?.pageSpaceRgba ?? visualRgba,
      pixelWidth: pagePrep?.pageSpaceRgba ? unifiedW : visualW,
      pixelHeight: pagePrep?.pageSpaceRgba ? unifiedH : visualH,
      pageWidth: unifiedW,
      pageHeight: unifiedH,
    });

    await populateUncertainBlockCrops({
      blocks: pageBlocks,
      gray: pagePrep?.pageSpaceRgba ? undefined : visualGray,
      rgba: pagePrep?.pageSpaceRgba ?? visualRgba,
      pixelWidth: pagePrep?.pageSpaceRgba ? unifiedW : visualW,
      pixelHeight: pagePrep?.pageSpaceRgba ? unifiedH : visualH,
      pageWidth: unifiedW,
      pageHeight: unifiedH,
    });

    const columnCount = Math.max(1, ...pageBlocks.map((b) => b.columnCount ?? 1));
    const distinctPreviewUrl =
      renderedPreviewUrl && renderedPreviewUrl !== canonicalPageImageUrl
        ? renderedPreviewUrl
        : undefined;

    const pageContent = validateAndCorrectVisualLayout(
      enforcePageSpaceBounds({
        pageNumber: pageNo,
        text: cleanedPageText,
        wordCount,
        charCount,
        extractionMethod,
        ocrApplied,
        ocrConfidence,
        ocrEngineUsed,
        visionFallbackUsed,
        visionFallbackError,
        uncertainSpans: pageSpaceUncertainSpans.length > 0 ? pageSpaceUncertainSpans : undefined,
        perspectiveCorrected,
        qualityMetrics: pagePrep?.qualityMetrics,
        processingStatus: pageStatus.status,
        isIncomplete: pageStatus.isIncomplete,
        wasTruncated,
        pageWidth: Math.round(unifiedW * 10) / 10,
        pageHeight: Math.round(unifiedH * 10) / 10,
        sourcePageWidth: Math.round(pdfPtW * 10) / 10,
        sourcePageHeight: Math.round(pdfPtH * 10) / 10,
        pageRotationDeg,
        coordinateGranularity: pageGranularity,
        columnCount,
        wordBoxes: toExtractedWordBoxes(pageSpaceWordBoxes),
        lineBoxes: toExtractedLineBoxes(pageSpaceLineBoxes),
        originalPageImageUrl: canonicalPageImageUrl,
        shapes: pageShapes.length > 0 ? pageShapes : undefined,
        preprocessingApplied: preprocessingApplied.length > 0 ? preprocessingApplied : undefined,
        errors: errors.length > 0 ? errors : undefined,
        renderedPreviewUrl: distinctPreviewUrl,
        handwritingRegions:
          pageHandwriting?.detected ? pageHandwriting.regions : undefined,
        omrResult: pageOmr?.detected ? pageOmr.questions : undefined,
        formFields: pageForms?.detected ? pageForms.fields : undefined,
        signatures: pageSignatures.length > 0 ? pageSignatures : undefined,
        stamps: pageStamps.length > 0 ? pageStamps : undefined,
        diagrams: pageDiagrams,
        tables: pageTables,
        formulas: pageFormulas,
        blocks: pageBlocks,
        warnings: Array.from(new Set(warnings)),
      })
    );

    completedPdfPages += 1;
    return {
      pageNo,
      pageContent,
      pageDiagrams,
      pageTables,
      pageFormulas,
      pageQrMatches,
      ocrScore: ocrScoreForPage,
      renderedPreviewUrl: distinctPreviewUrl,
      pageOmr,
      pageForms,
      pageHandwriting,
      pageSignatures,
      pageStamps,
    };
  };

  // Bounded concurrency across independent PDF pages while preserving deterministic 1..totalPages ordering.
  const pageNumbers = Array.from({ length: totalPages }, (_, idx) => idx + 1);
  const perPageResults: Array<PdfSinglePageResult | undefined> = new Array(totalPages);
  const workerCount = Math.min(3, totalPages);
  let nextQueueIndex = 0;
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextQueueIndex < pageNumbers.length) {
        throwIfAborted(params.signal);
        const myIdx = nextQueueIndex;
        nextQueueIndex += 1;
        const pageNo = pageNumbers[myIdx];
        perPageResults[myIdx] = await processSinglePdfPage(pageNo);
      }
    })
  );

  for (const res of perPageResults) {
    if (!res) continue;
    processedPages.push(res.pageNo);
    pages.push(res.pageContent);
    allDiagrams.push(...res.pageDiagrams);
    allTables.push(...res.pageTables);
    allFormulas.push(...res.pageFormulas);
    if (res.ocrScore !== null) ocrScores.push(res.ocrScore);
    if (!optimizedPreviewUrl && res.renderedPreviewUrl) optimizedPreviewUrl = res.renderedPreviewUrl;
    if (res.pageOmr?.detected) omrPages.push(res.pageOmr);
    if (res.pageForms?.detected) formPages.push(res.pageForms);
    if (res.pageHandwriting?.detected) handwritingPages.push(res.pageHandwriting);
    signatures.push(...res.pageSignatures);
    stamps.push(...res.pageStamps);
    for (const c of res.pageQrMatches) {
      if (!qrMatches.some((e) => e.pageNumber === c.pageNumber && e.payload === c.payload)) {
        qrMatches.push(c);
      }
    }
  }

  if (unprocessedPages.length > 0) {
    const notice = `PDF has ${totalPagesInPdf} pages; processed pages 1–${totalPages}. Unprocessed pages beyond the ${MAX_PDF_PAGES}-page safety limit: ${unprocessedPages[0]}–${unprocessedPages[unprocessedPages.length - 1]}.`;
    pdfWarnings.push(notice);
    pages[pages.length - 1]?.warnings.push(notice);
  }

  await (pdfDoc as unknown as { destroy?: () => Promise<void> }).destroy?.();
  const averageOcrConfidence =
    ocrScores.length > 0
      ? Math.round(ocrScores.reduce((acc, s) => acc + s, 0) / ocrScores.length)
      : null;

  return {
    pages,
    diagrams: allDiagrams,
    tables: linkMultiPageTables(allTables),
    formulas: allFormulas,
    qrMatches,
    averageOcrConfidence,
    optimizedPreviewUrl,
    processedPages,
    unprocessedPages,
    pdfWarnings,
    omrPages,
    formPages,
    handwritingPages,
    signatures,
    stamps,
  };
}

export async function inspectAndExtractZipEntries(
  zipBytes: Uint8Array,
  zipFileName: string,
  signal?: AbortSignal
): Promise<ScanInputFile[]> {
  throwIfAborted(signal);
  const zip = await JSZip.loadAsync(zipBytes);
  const names = Object.keys(zip.files).filter((n) => !zip.files[n].dir);
  if (names.length === 0) {
    throw new Error(`Archive "${zipFileName}" contains no files.`);
  }
  if (names.length > MAX_ZIP_ENTRIES) {
    throw new Error(
      `Archive "${zipFileName}" contains ${names.length} files, exceeding the ${MAX_ZIP_ENTRIES}-file safety limit.`
    );
  }

  let totalUncompressedBytes = 0;
  const extractedFiles: ScanInputFile[] = [];

  for (const name of Object.keys(zip.files)) {
    throwIfAborted(signal);
    const entryObj = zip.files[name];
    const unsafeName =
      (entryObj as unknown as { unsafeOriginalName?: string }).unsafeOriginalName || name;
    const safetyRaw = isSafeZipEntryPath(unsafeName);
    if (!safetyRaw.safe) {
      throw new Error(safetyRaw.reason ?? `Unsafe archive entry "${unsafeName}".`);
    }
  }

  for (const name of names) {
    throwIfAborted(signal);
    const entry = zip.files[name];
    const rawEntryName =
      (entry as unknown as { unsafeOriginalName?: string }).unsafeOriginalName || name;
    const safety = isSafeZipEntryPath(rawEntryName);
    if (!safety.safe) {
      throw new Error(safety.reason ?? `Unsafe archive entry "${rawEntryName}".`);
    }
    if (name.startsWith('__MACOSX/') || safety.baseName.startsWith('._')) {
      continue;
    }
    if (safety.extension === 'zip') {
      throw new Error(`Nested ZIP archive "${safety.baseName}" is rejected for archive safety.`);
    }
    const data = await entry.async('uint8array');
    totalUncompressedBytes += data.byteLength;
    if (totalUncompressedBytes > MAX_ZIP_UNCOMPRESSED_BYTES) {
      throw new Error(
        `Archive "${zipFileName}" exceeds ${Math.round(MAX_ZIP_UNCOMPRESSED_BYTES / (1024 * 1024))} MB uncompressed safety limit.`
      );
    }
    const internalData = (entry as unknown as { _data?: { compressedSize?: number } })._data;
    const compressedSize = internalData?.compressedSize ?? 0;
    if (
      data.byteLength > 200_000 &&
      compressedSize > 0 &&
      data.byteLength / compressedSize > MAX_ZIP_COMPRESSION_RATIO
    ) {
      throw new Error(
        `Archive "${zipFileName}" rejected due to suspicious compression ratio in "${safety.baseName}".`
      );
    }

    extractedFiles.push({
      name: safety.baseName,
      type: guessMimeFromExtension(safety.extension),
      size: data.byteLength,
      bytes: data,
      parentZipName: zipFileName,
    });
  }

  if (extractedFiles.length === 0) {
    throw new Error(`Archive "${zipFileName}" contained no valid academic files.`);
  }
  return extractedFiles;
}

function summarizeExtractionQuality(params: {
  pages: ExtractedPageContent[];
  unprocessedPages: number[];
  docWarnings: string[];
  averageOcrConfidence: number | null;
  totalAlnumChars: number;
}): ExtractionQualityStatus {
  if (params.pages.length === 0) return 'failed';
  const failedPages = params.pages.filter((p) => p.processingStatus === 'failed').length;
  const reviewPages = params.pages.filter(
    (p) => p.processingStatus === 'needs_review' || p.isIncomplete
  ).length;
  if (failedPages === params.pages.length || (params.totalAlnumChars < 12 && failedPages > 0)) {
    return 'failed';
  }
  if (
    failedPages > 0 ||
    reviewPages > 0 ||
    params.unprocessedPages.length > 0 ||
    params.totalAlnumChars < 25 ||
    (params.averageOcrConfidence !== null && params.averageOcrConfidence < 45)
  ) {
    return 'needs_review';
  }
  const hasWarnings =
    params.docWarnings.length > 0 ||
    params.pages.some(
      (p) =>
        p.processingStatus === 'completed_with_warnings' ||
        p.warnings.length > 0 ||
        Boolean(p.wasTruncated)
    ) ||
    (params.averageOcrConfidence !== null && params.averageOcrConfidence < 65);
  return hasWarnings ? 'completed_with_warnings' : 'completed';
}

function aggregateOmrPages(omrPages: OmrScanResult[]): OmrScanResult | undefined {
  if (omrPages.length === 0) return undefined;
  const allQuestions = omrPages.flatMap((o) => o.questions);
  const firstWithId = omrPages.find((o) => o.studentIdGridDetected);
  const answered = allQuestions.filter((q) => q.status === 'answered').length;
  const unanswered = allQuestions.filter((q) => q.status === 'unanswered').length;
  const multipleSelected = allQuestions.filter((q) => q.status === 'multiple_selected').length;
  const ambiguous = allQuestions.filter((q) => q.status === 'ambiguous').length;
  return {
    detected: true,
    pageNumbers: Array.from(new Set(omrPages.flatMap((o) => o.pageNumbers))),
    templateUsed: omrPages[0].templateUsed,
    studentIdGridDetected: Boolean(firstWithId),
    studentIdDigits: firstWithId?.studentIdDigits,
    studentIdValue: firstWithId?.studentIdValue,
    questions: allQuestions,
    summary: {
      totalQuestions: allQuestions.length,
      answered,
      unanswered,
      multipleSelected,
      ambiguous,
    },
    needsAdminReview: omrPages.some((o) => o.needsAdminReview) || ambiguous > 0 || multipleSelected > 0,
    warnings: Array.from(new Set(omrPages.flatMap((o) => o.warnings))),
  };
}

function aggregateFormPages(formPages: FormExtractionResult[]): FormExtractionResult | undefined {
  if (formPages.length === 0) return undefined;
  const fields = formPages.flatMap((f) => f.fields);
  const filledCount = fields.filter((f) => f.status === 'filled').length;
  const unfilledCount = fields.filter((f) => f.status === 'unfilled').length;
  const ambiguousCount = fields.filter((f) => f.status === 'ambiguous').length;
  return {
    detected: fields.length > 0,
    fields,
    totalFields: fields.length,
    filledCount,
    unfilledCount,
    ambiguousCount,
    isIncompleteForm: unfilledCount > 0 || ambiguousCount > 0,
    warnings: Array.from(new Set(formPages.flatMap((f) => f.warnings))),
  };
}

function aggregateHandwritingPages(
  hwPages: HandwritingAnalysisResult[]
): HandwritingAnalysisResult | undefined {
  if (hwPages.length === 0) return undefined;
  const regions = hwPages.flatMap((h) => h.regions);
  const withExternal = hwPages.find((h) => h.engineUsed === 'external_htr_adapter');
  return {
    detected: regions.length > 0,
    engineUsed: withExternal
      ? 'external_htr_adapter'
      : hwPages[0].engineUsed,
    engineStatus: hwPages.some((h) => h.engineStatus === 'executed')
      ? 'executed'
      : hwPages[0].engineStatus,
    missingModelNote: hwPages.find((h) => h.missingModelNote)?.missingModelNote,
    regions,
    uncertainCount: hwPages.reduce((sum, h) => sum + h.uncertainCount, 0),
    unreadableCount: hwPages.reduce((sum, h) => sum + h.unreadableCount, 0),
  };
}

export async function scanSingleAcademicInput(
  input: ScanInputFile,
  options?: {
    docId?: string;
    signal?: AbortSignal;
    ocrRunner?: OcrRunner;
    pdfPageRenderer?: PdfPageRenderer;
    onProgress?: (update: ScanProgressUpdate) => void;
    bypassCache?: boolean;
    visionFallback?: VisionFallbackMode;
    visionOcrRunner?: VisionOcrRunner;
    engineMode?: OcrEngineMode;
    suryaRunner?: SuryaOcrRunner;
    language?: string;
    handwritingAdapter?: HandwritingEngineAdapter;
    mathAdapter?: MathOcrAdapter;
    omrTemplate?: OmrTemplateConfig;
  }
): Promise<ScannedArtifactOutput> {
  const startedAt = Date.now();
  const docId = options?.docId ?? `adoc-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const ocrRunner = options?.ocrRunner ?? defaultBrowserOcrRunner;
  const effectiveVisionFallback: VisionFallbackMode = options?.visionFallback ?? 'off';
  let effectiveHandwritingAdapter = options?.handwritingAdapter;
  let effectiveMathAdapter = options?.mathAdapter;
  if ((!effectiveHandwritingAdapter || !effectiveMathAdapter) && typeof window !== 'undefined') {
    try {
      const caps = await queryServerOcrCapabilities();
      if (!effectiveHandwritingAdapter && caps?.handwriting?.available) {
        effectiveHandwritingAdapter = createBackendHandwritingAdapter();
      }
      if (!effectiveMathAdapter && caps?.pix2text?.available) {
        effectiveMathAdapter = createPix2TextMathAdapter();
      }
    } catch {
      // Optional OCR capabilities never block local scanning.
    }
  }
  const moduleReports: ScannerModuleRunReport[] = [];

  throwIfAborted(options?.signal);
  options?.onProgress?.({
    stage: 'validating',
    stageLabel: 'Validating file signature & format security',
    progressPercent: 5,
  });

  const magicCheck = validateMagicAndSecurity({
    fileName: input.name,
    mimeType: input.type,
    bytes: input.bytes,
  });
  if (!magicCheck.valid) {
    throw new Error(magicCheck.error ?? 'File failed magic-byte or security validation.');
  }
  if (magicCheck.format === 'zip') {
    throw new Error('ZIP archives must be unpacked via inspectAndExtractZipEntries before scanning.');
  }

  throwIfAborted(options?.signal);
  options?.onProgress?.({
    stage: 'hashing',
    stageLabel: 'Computing SHA-256 fingerprint',
    progressPercent: 10,
  });

  const sha256 = await computeSha256Hex(input.bytes);
  const mimeType = input.type || guessMimeFromExtension(magicCheck.extension);

  const originalStorageRef = await documentStorageAdapter.putBinary({
    folder: 'originals',
    docId,
    fileName: magicCheck.safeFileName,
    mimeType,
    bytes: input.bytes,
  });

  const cached = !options?.bypassCache ? getCachedExtractionByHash(sha256) : null;

  const earlyChecks: DeterministicCheckResult[] = [
    {
      id: 'chk-magic',
      label: 'File signature & magic bytes',
      category: 'integrity',
      passed: true,
      severity: 'info',
      detail: `Verified ${magicCheck.format.toUpperCase()} signature for ${magicCheck.safeFileName}.`,
    },
  ];
  if (magicCheck.securityFlags.includes('pdf_active_script_action')) {
    earlyChecks.push({
      id: 'chk-pdf-js',
      label: 'Active script / action detection',
      category: 'security',
      passed: false,
      severity: 'blocker',
      detail: 'PDF contains /JavaScript, /JS, /Launch, or /OpenAction triggers.',
    });
  }

  let pages: ExtractedPageContent[] = [];
  let diagrams: ExtractedDiagramAsset[] = [];
  let tables: ExtractedTable[] = [];
  let formulas: ExtractedFormula[] = [];
  let qrCodesFound: QrCodeMatch[] = [];
  let optimizedPreviewUrl: string | undefined;
  let averageOcrConfidence: number | null = null;
  let extraHeadings: string[] = [];
  let processedPages: number[] = [1];
  let unprocessedPages: number[] = [];
  const docWarnings: string[] = [];

  let omrResults: OmrScanResult | undefined;
  let formResults: FormExtractionResult | undefined;
  let handwritingAnalysis: HandwritingAnalysisResult | undefined;
  let signatures: SignatureDetection[] = [];
  let stamps: StampDetection[] = [];

  if (magicCheck.format === 'image') {
    throwIfAborted(options?.signal);
    const qualStart = Date.now();
    options?.onProgress?.({
      stage: 'optimizing',
      stageLabel: 'Analyzing scan quality & preprocessing image',
      currentPage: 1,
      totalPages: 1,
      progressPercent: 22,
      preprocessingStatus: 'Detecting borders, skew & lighting profile',
    });

    let prep: PreprocessedImageResult | undefined;
    const wantFastPageSpacePrep =
      effectiveVisionFallback !== 'off' && options?.engineMode !== 'tesseract';
    try {
      prep = await preprocessImageForOcr({
        bytes: input.bytes,
        mimeType,
        fastPageSpaceOnly: wantFastPageSpacePrep,
      });
      optimizedPreviewUrl = prep.previewDataUrl || undefined;
      qrCodesFound = prep.qrMatches.map((payload) => ({
        pageNumber: 1,
        payload: sanitizeSingleLine(payload, 240),
        isSafeUrl: isSafeBarcodePayload(payload),
        format: 'QR_CODE',
      }));
      if (prep.previewDataUrl) {
        await documentStorageAdapter.putBinary({
          folder: 'optimized',
          docId,
          fileName: `opt-${magicCheck.safeFileName}.jpg`,
          mimeType: 'image/jpeg',
          dataUrl: prep.previewDataUrl,
        });
      }
      moduleReports.push({
        module: 'quality_inspector',
        status: 'executed',
        durationMs: Date.now() - qualStart,
        detail: `${prep.strategy}: ${prep.appliedSteps.join(', ') || 'clean'}`,
      });
    } catch (err) {
      optimizedPreviewUrl = undefined;
      moduleReports.push({
        module: 'quality_inspector',
        status: 'failed',
        durationMs: Date.now() - qualStart,
        detail: err instanceof Error ? err.message : 'Image preprocessing failed.',
      });
    }

    throwIfAborted(options?.signal);
    options?.onProgress?.({
      stage: 'ocr',
      stageLabel: 'Running adaptive multi-pass OCR',
      currentPage: 1,
      totalPages: 1,
      progressPercent: 35,
      ocrProgress: 0,
      preprocessingStatus: prep
        ? `${prep.strategy} (${prep.appliedSteps.join(', ') || 'clean'})`
        : 'Raw fallback',
    });

    let ocrText = '';
    const pageWarnings: string[] = [...(prep?.qualityMetrics.actionableWarnings ?? [])];
    const pageErrors: string[] = [];
    let finalPrep = prep;
    let ocrEngineUsed: ExtractedPageContent['ocrEngineUsed'] = 'tesseract';
    let ocrCoordinateGranularity: CoordinateGranularity | undefined;
    let orientationCorrectedDeg = 0;
    let visionFallbackUsed = false;
    let visionFallbackError: string | undefined;
    let uncertainSpans: UncertainSpan[] = [];
    let pageLineBoxes: OcrLineBox[] | undefined;
    let pageWordBoxes: OcrWordBox[] | undefined;
    let ocrResPageWidth: number | undefined;
    let ocrResToPageTx: OcrToPageSpaceTransform | undefined;
    let perspectiveCorrected = Boolean(prep?.perspectiveCorrected);
    let imgSuryaBlocks: ReconstructedBlock[] | undefined;
    let imgSuryaEquations: ExtractedFormula[] = [];
    let imgSuryaTables: ExtractedTable[] = [];

    try {
      const ocrRes = await ocrRunner({
        imageDataUrl: prep?.originalPreviewDataUrl || prep?.ocrDataUrl || optimizedPreviewUrl,
        bytes: input.bytes,
        mimeType,
        pageNumber: 1,
        signal: options?.signal,
        visionFallback: effectiveVisionFallback,
        visionOcrRunner: options?.visionOcrRunner,
        engineMode: options?.engineMode,
        suryaRunner: options?.suryaRunner,
        language: options?.language,
        preprocessed: prep,
        onOcrProgress: (pct, statusText) => {
          options?.onProgress?.({
            stage: 'ocr',
            stageLabel: `Recognizing scanned text (${pct}%)`,
            currentPage: 1,
            totalPages: 1,
            ocrProgress: pct,
            progressPercent: 35 + Math.round((pct / 100) * 40),
            detail: statusText,
          });
        },
      });
      ocrText = ocrRes.text;
      averageOcrConfidence = ocrRes.confidence;
      ocrEngineUsed = ocrRes.ocrEngineUsed ?? 'tesseract';
      ocrCoordinateGranularity = ocrRes.coordinateGranularity;
      orientationCorrectedDeg = ocrRes.orientationCorrectedDeg ?? 0;
      visionFallbackUsed = Boolean(ocrRes.visionFallbackUsed);
      visionFallbackError = ocrRes.visionFallbackError;
      uncertainSpans = ocrRes.uncertainSpans ?? [];
      pageLineBoxes = ocrRes.lineBoxes;
      pageWordBoxes = ocrRes.wordBoxes;
      ocrResPageWidth = ocrRes.pageWidth;
      ocrResToPageTx = ocrRes.ocrToPageTransform;
      imgSuryaBlocks = ocrRes.suryaBlocks;
      imgSuryaEquations = ocrRes.suryaEquations ?? [];
      imgSuryaTables = ocrRes.suryaTables ?? [];
      if (ocrRes.preprocessed) {
        finalPrep = ocrRes.preprocessed;
        optimizedPreviewUrl = ocrRes.preprocessed.previewDataUrl || optimizedPreviewUrl;
        perspectiveCorrected = Boolean(ocrRes.preprocessed.perspectiveCorrected);
      } else if (ocrRes.perspectiveCorrected !== undefined) {
        perspectiveCorrected = ocrRes.perspectiveCorrected;
      }
      if (ocrRes.warnings) pageWarnings.push(...ocrRes.warnings);
      if (ocrRes.orientationCorrectedDeg && ocrRes.orientationCorrectedDeg > 0) {
        pageWarnings.push(`Auto-rotated scan by ${ocrRes.orientationCorrectedDeg}° for upright text.`);
      }
      if (ocrRes.confidence < 65 && !pageWarnings.some((w) => /confidence/i.test(w))) {
        pageWarnings.push(`Low OCR confidence (${ocrRes.confidence}%). Image may be blurry or skewed.`);
      }
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') throw err;
      averageOcrConfidence = 0;
      const msg = err instanceof Error ? err.message : 'OCR recognition failed.';
      pageErrors.push(msg);
      pageWarnings.push(`OCR error: ${msg}`);
    }

    // Ensure grayscale & rgba pixel buffers exist even when custom ocrRunner skipped preprocessing
    let visualGray: Uint8Array | undefined = finalPrep?.isPageSpaceOnly
      ? finalPrep.pageSpaceGray
      : finalPrep?.ocrGray;
    let visualRgba: Uint8ClampedArray | undefined = finalPrep?.isPageSpaceOnly
      ? finalPrep.pageSpaceRgba
      : finalPrep?.orientedRgba ??
        (finalPrep && finalPrep.originalWidth === finalPrep.width && finalPrep.originalHeight === finalPrep.height
          ? finalPrep.rawRgba
          : undefined);
    let visualW = finalPrep?.width ?? 0;
    let visualH = finalPrep?.height ?? 0;
    let decodedSrcW = finalPrep?.originalWidth ?? 0;
    let decodedSrcH = finalPrep?.originalHeight ?? 0;
    if (!visualGray || visualW <= 0 || visualH <= 0) {
      try {
        const decoded = await decodeBytesToRgbaAndGray(input.bytes, mimeType);
        visualGray = decoded.gray;
        visualRgba = decoded.rgba;
        visualW = decoded.width;
        visualH = decoded.height;
        decodedSrcW = decodedSrcW || decoded.width;
        decodedSrcH = decodedSrcH || decoded.height;
      } catch {
        // Unreadable image pixels
      }
    }

    // Build canonical page-space image (WebP <= 1800px long edge, quality ~0.82) if prep skipped it
    let pageSpaceImageUrl = finalPrep?.originalPreviewDataUrl;
    let pageSpaceW = finalPrep?.pageSpaceWidth ?? 0;
    let pageSpaceH = finalPrep?.pageSpaceHeight ?? 0;
    if (!pageSpaceImageUrl && visualRgba && visualW > 0 && visualH > 0) {
      try {
        const enc = await encodeRgbaCompressedDataUrl({
          rgba: visualRgba,
          width: visualW,
          height: visualH,
          maxLongEdge: 1800,
          quality: 0.82,
        });
        pageSpaceImageUrl = enc.dataUrl;
        pageSpaceW = enc.width;
        pageSpaceH = enc.height;
      } catch {
        // Non-fatal fallback
      }
    }
    if (pageSpaceW <= 0) pageSpaceW = visualW;
    if (pageSpaceH <= 0) pageSpaceH = visualH;

    const totalRotationDeg =
      finalPrep?.totalRotationDeg ??
      Math.round(((finalPrep?.orientationAppliedDeg ?? 0) + (finalPrep?.deskewAngleDeg ?? 0) + orientationCorrectedDeg) * 100) / 100;

    // Visual detector space (visualW x visualH) <-> canonical page space (pageSpaceW x pageSpaceH)
    const visualTx: OcrToPageSpaceTransform =
      finalPrep?.ocrToPageTransform &&
      Math.abs(finalPrep.ocrToPageTransform.pageWidth - pageSpaceW) < 1e-4 &&
      Math.abs(finalPrep.ocrToPageTransform.pageHeight - pageSpaceH) < 1e-4
        ? finalPrep.ocrToPageTransform
        : buildScaleTransform(visualW || pageSpaceW || 1, visualH || pageSpaceH || 1, pageSpaceW || visualW || 1, pageSpaceH || visualH || 1);
    const pageToVisualTx = buildScaleTransform(
      pageSpaceW || visualW || 1,
      pageSpaceH || visualH || 1,
      visualW || pageSpaceW || 1,
      visualH || pageSpaceH || 1
    );

    const ocrAlreadyInPageSpace = Boolean(ocrResToPageTx || ocrResPageWidth !== undefined);
    const pageSpaceWordBoxes = ocrAlreadyInPageSpace
      ? pageWordBoxes
      : mapWordBoxesWithTx(pageWordBoxes, visualTx);
    const pageSpaceLineBoxes = ocrAlreadyInPageSpace
      ? pageLineBoxes
      : mapLineBoxesWithTx(pageLineBoxes, visualTx);
    const pageSpaceUncertainSpans = ocrAlreadyInPageSpace
      ? uncertainSpans
      : mapUncertainSpansWithTx(uncertainSpans, visualTx);
    const pageSpaceSuryaBlocks = ocrAlreadyInPageSpace
      ? imgSuryaBlocks
      : imgSuryaBlocks?.map((b) => mapBlockToPageSpace(b, visualTx));
    const pageSpaceSuryaEquations = ocrAlreadyInPageSpace
      ? imgSuryaEquations
      : imgSuryaEquations.map((f) => ({ ...f, bbox: mapBboxToPageSpace(f.bbox, visualTx) }));
    const pageSpaceSuryaTables = ocrAlreadyInPageSpace
      ? imgSuryaTables
      : imgSuryaTables.map((t) => ({ ...t, bbox: mapBboxToPageSpace(t.bbox, visualTx) }));

    // Transient boxes in visualGray space for pixel-level detectors
    const detectorWordBoxes = mapWordBoxesWithTx(pageSpaceWordBoxes, pageToVisualTx);
    const detectorLineBoxes = mapLineBoxesWithTx(pageSpaceLineBoxes, pageToVisualTx);

    const isGeminiStructured = ocrEngineUsed === 'gemini_vision' && Boolean(pageSpaceSuryaBlocks?.length);
    const geminiDiagramBoxes = (pageSpaceSuryaBlocks ?? [])
      .filter((b) => (b.kind === 'diagram' || b.kind === 'logo') && b.bbox)
      .map((b) => b.bbox!);
    const geminiDiagramBoxesVisual = geminiDiagramBoxes
      .map((b) => mapBboxToPageSpace(b, pageToVisualTx))
      .filter((b): b is NonNullable<typeof b> => Boolean(b));

    const hasBarcodeCue = /\b(?:qr\s*code|barcode|bar\s*code)\b/i.test(ocrText);
    const hasOmrCue = Boolean(options?.omrTemplate) || /\b(?:omr|answer\s+sheet|shade\s+(?:the|one|correctly)|bubble\s+sheet)\b/i.test(ocrText);
    const hasFormCue = /\b(?:checkbox|tick\s+the\s+box|declaration\s+form|applicant|registration\s+form)\b|[□☐☑✓✔]/i.test(ocrText);
    const hasHandwritingCue =
      Boolean(effectiveHandwritingAdapter) ||
      /\b(?:handwritten|handwriting|written\s+by\s+hand|\[illegible)/i.test(ocrText) ||
      uncertainSpans.length >= 2 ||
      (averageOcrConfidence !== null && averageOcrConfidence < 72);
    const hasSigCue =
      /\b(?:signature|signed|sign\s+here|stamp|official\s+seal|registrar|invigilator)\b/i.test(ocrText) ||
      Boolean(pageSpaceSuryaBlocks?.some((b) => b.kind === 'logo'));

    throwIfAborted(options?.signal);
    options?.onProgress?.({
      stage: 'extracting',
      stageLabel: 'Extracting tables, formulas, diagrams & page rules',
      currentPage: 1,
      totalPages: 1,
      progressPercent: 78,
    });

    // 1. Barcode & QR multi-angle detection
    const barcodeStart = Date.now();
    try {
      if (visualGray && visualW > 0 && visualH > 0) {
        const codes = scanBarcodesAndQrFromBuffer({
          rgba: visualRgba,
          gray: visualGray,
          width: visualW,
          height: visualH,
          pageNumber: 1,
          fastMode: isGeminiStructured && !hasBarcodeCue,
        });
        for (const c of codes) {
          if (!qrCodesFound.some((e) => e.payload === c.payload)) {
            qrCodesFound.push(c);
          }
          if (c.warning) pageWarnings.push(c.warning);
        }
      }
      moduleReports.push({
        module: 'barcode_qr',
        status: 'executed',
        durationMs: Date.now() - barcodeStart,
        detail: `${qrCodesFound.length} barcode/QR entry(ies) inspected.`,
      });
    } catch (err) {
      moduleReports.push({
        module: 'barcode_qr',
        status: 'failed',
        durationMs: Date.now() - barcodeStart,
        detail: err instanceof Error ? err.message : 'Barcode/QR scan failed.',
      });
    }

    // 2. Advanced Tables (Gemini structured + visual bordered grid excluding diagrams + text fallback)
    const tableStart = Date.now();
    let visualTablesRaw: ExtractedTable[] = [];
    try {
      const skipLocalBorderedTableScan = isGeminiStructured && pageSpaceSuryaTables.length > 0;
      const candidateVisualTables =
        !skipLocalBorderedTableScan && visualGray && visualW > 0 && visualH > 0
          ? extractBorderedTablesFromGrayscale({
              gray: visualGray,
              width: visualW,
              height: visualH,
              pageNumber: 1,
              wordBoxes: detectorWordBoxes,
              lineBoxes: detectorLineBoxes,
            })
          : [];
      visualTablesRaw = candidateVisualTables.filter(
        (vt) =>
          !geminiDiagramBoxesVisual.some(
            (db) => boxOverlapShareOfA(vt.bbox, db) >= 0.25 || boxOverlapShareOfA(db, vt.bbox) >= 0.35
          )
      );
      const mappedVisualTables = visualTablesRaw.map((vt) => ({
        ...vt,
        bbox: mapBboxToPageSpace(vt.bbox, visualTx),
      }));
      const textTables = isGeminiStructured ? [] : extractTablesFromText(ocrText, 1);
      const mergedTables = deduplicateExtractedTables([
        ...pageSpaceSuryaTables.map((t) => enrichExtractedTable(t)),
        ...mappedVisualTables,
        ...textTables.filter((tt) => tt.rows.length > 0 || mappedVisualTables.length === 0),
      ]);
      tables = linkMultiPageTables(mergedTables.map((t) => enrichExtractedTable(t)));
      moduleReports.push({
        module: 'advanced_tables',
        status: 'executed',
        durationMs: Date.now() - tableStart,
        detail: `Extracted ${tables.length} structured table(s).`,
      });
    } catch (err) {
      tables = deduplicateExtractedTables([
        ...pageSpaceSuryaTables,
        ...(isGeminiStructured ? [] : extractTablesFromText(ocrText, 1)),
      ]);
      moduleReports.push({
        module: 'advanced_tables',
        status: 'failed',
        durationMs: Date.now() - tableStart,
        detail: err instanceof Error ? err.message : 'Visual table reconstruction failed.',
      });
    }

    // 3. Mathematical Formulas (Gemini/Surya LaTeX + 2D spatial word-box + optional Pix2Text crop OCR)
    const mathStart = Date.now();
    try {
      const mathPageImage = await createCanonicalMathPageImage(
        pageSpaceImageUrl,
        visualGray,
        visualW,
        visualH,
        pageSpaceW || visualW,
        pageSpaceH || visualH
      );
      const textAndSpatialFormulas = await extractMathFormulasAdvanced({
        text: ocrText,
        pageNumber: 1,
        wordBoxes: pageSpaceWordBoxes,
        lineBoxes: pageSpaceLineBoxes,
        adapter: effectiveMathAdapter,
        pageImage: mathPageImage,
      });
      const seenLatexImg = new Set(pageSpaceSuryaEquations.map((f) => f.latex.replace(/\s+/g, '')));
      formulas = [
        ...pageSpaceSuryaEquations,
        ...textAndSpatialFormulas.filter((f) => !seenLatexImg.has(f.latex.replace(/\s+/g, ''))),
      ];
      moduleReports.push({
        module: 'math_formulas',
        status: 'executed',
        durationMs: Date.now() - mathStart,
        detail: `Extracted ${formulas.length} mathematical formula(s).`,
      });
    } catch (err) {
      moduleReports.push({
        module: 'math_formulas',
        status: 'failed',
        durationMs: Date.now() - mathStart,
        detail: err instanceof Error ? err.message : 'Math formula recognition failed.',
      });
    }

    // 4. Diagram, Logo & Graph extraction (Gemini block crop hydration + raster figure detector fallback)
    const diagStart = Date.now();
    const extractedShapeDiagrams: ExtractedDiagramAsset[] = [];
    const visualDiagExcludes: Array<{ x: number; y: number; width: number; height: number }> = [
      ...geminiDiagramBoxesVisual,
    ];
    const hasGeminiFigureOrLogo = Boolean(
      (pageSpaceSuryaBlocks ?? []).some((b) => b.kind === 'diagram' || b.kind === 'logo')
    );
    const hasGeminiNonLogoFigure = Boolean(
      (pageSpaceSuryaBlocks ?? []).some((b) => b.kind === 'diagram')
    );
    const needsSupplementDiagramScan =
      !isGeminiStructured ||
      !hasGeminiFigureOrLogo ||
      (!hasGeminiNonLogoFigure && /\b(?:fig(?:ure)?\.?|diagram|graph|circuit|chart)\b/i.test(ocrText));
    try {
      if (needsSupplementDiagramScan && visualGray && visualW > 0 && visualH > 0) {
        const tableExcludeBoxesVisual = tables
          .map((t) => mapBboxToPageSpace(t.bbox, pageToVisualTx))
          .filter((b): b is NonNullable<typeof b> => Boolean(b));
        const isolated = await extractRasterDiagramsFromGrayscale({
          gray: visualGray,
          rgba: visualRgba,
          width: visualW,
          height: visualH,
          pageNumber: 1,
          wordBoxes: detectorWordBoxes,
          lineBoxes: detectorLineBoxes,
          ocrText,
          excludeBboxes: [...tableExcludeBoxesVisual, ...geminiDiagramBoxesVisual],
        });
        for (const fig of isolated) {
          if (fig.bbox) visualDiagExcludes.push(fig.bbox);
          const ref = await documentStorageAdapter.putBinary({
            folder: 'diagrams',
            docId,
            fileName: `${fig.id}-${magicCheck.safeFileName}.png`,
            mimeType: 'image/png',
            dataUrl: fig.dataUrl,
          });
          extractedShapeDiagrams.push({
            ...fig,
            bbox: mapBboxToPageSpace(fig.bbox, visualTx),
            storageRef: ref,
          });
        }
      }
      moduleReports.push({
        module: 'diagram_recognition',
        status: 'executed',
        durationMs: Date.now() - diagStart,
        detail: `Isolated ${extractedShapeDiagrams.length} raster + ${geminiDiagramBoxes.length} structured figure/logo region(s).`,
      });
    } catch (err) {
      moduleReports.push({
        module: 'diagram_recognition',
        status: 'failed',
        durationMs: Date.now() - diagStart,
        detail: err instanceof Error ? err.message : 'Diagram extraction failed.',
      });
    }

    // 5. OMR Recognition (gated behind OMR/bubble cues when Gemini Vision structured layout is active)
    const omrStart = Date.now();
    try {
      if ((!isGeminiStructured || hasOmrCue) && visualGray && visualW > 0 && visualH > 0) {
        const omr = scanOmrSheet({
          gray: visualGray,
          width: visualW,
          height: visualH,
          pageNumber: 1,
          ocrText,
          template: options?.omrTemplate,
        });
        if (omr.detected) {
          omrResults = {
            ...omr,
            questions: omr.questions.map((q) => ({
              ...q,
              bubbles: q.bubbles.map((b) => ({
                ...b,
                bbox: mapBboxToPageSpace(b.bbox, visualTx)!,
              })),
            })),
          };
          pageWarnings.push(...omr.warnings);
        }
      }
      moduleReports.push({
        module: 'omr_recognition',
        status: omrResults ? 'executed' : 'skipped_not_applicable',
        durationMs: Date.now() - omrStart,
        detail: omrResults
          ? `Detected ${omrResults.summary.totalQuestions} OMR bubble rows.`
          : 'No OMR bubble grid detected on sheet.',
      });
    } catch (err) {
      moduleReports.push({
        module: 'omr_recognition',
        status: 'failed',
        durationMs: Date.now() - omrStart,
        detail: err instanceof Error ? err.message : 'OMR scan failed.',
      });
    }

    // 6. Checkbox & Form Recognition
    const formStart = Date.now();
    try {
      if ((!isGeminiStructured || hasFormCue) && visualGray && visualW > 0 && visualH > 0) {
        const form = recognizeFormFields({
          gray: visualGray,
          width: visualW,
          height: visualH,
          pageNumber: 1,
          ocrText,
          wordBoxes: detectorWordBoxes,
        });
        if (form.detected) {
          formResults = {
            ...form,
            fields: form.fields.map((ff) => ({
              ...ff,
              bbox: mapBboxToPageSpace(ff.bbox, visualTx),
            })),
          };
          pageWarnings.push(...form.warnings);
        }
      }
      moduleReports.push({
        module: 'form_checkbox',
        status: formResults ? 'executed' : 'skipped_not_applicable',
        durationMs: Date.now() - formStart,
        detail: formResults
          ? `Detected ${formResults.totalFields} form fields/checkboxes.`
          : 'No checkboxes or form fields detected.',
      });
    } catch (err) {
      moduleReports.push({
        module: 'form_checkbox',
        status: 'failed',
        durationMs: Date.now() - formStart,
        detail: err instanceof Error ? err.message : 'Form recognition failed.',
      });
    }

    // 7. Handwriting Recognition (HTR)
    const htrStart = Date.now();
    try {
      if ((!isGeminiStructured || hasHandwritingCue) && visualGray && visualW > 0 && visualH > 0) {
        const htr = await analyzeHandwritingRegions({
          gray: visualGray,
          width: visualW,
          height: visualH,
          pageNumber: 1,
          ocrText,
          ocrConfidence: averageOcrConfidence,
          wordBoxes: detectorWordBoxes,
          lineBoxes: detectorLineBoxes,
          adapter: effectiveHandwritingAdapter,
          isScannedOrRaster: true,
        });
        handwritingAnalysis = htr.detected
          ? {
              ...htr,
              regions: htr.regions.map((r) => ({
                ...r,
                bbox: mapBboxToPageSpace(r.bbox, visualTx)!,
              })),
            }
          : htr;
        moduleReports.push({
          module: 'handwriting_htr',
          status: htr.detected ? htr.engineStatus : 'skipped_not_applicable',
          durationMs: Date.now() - htrStart,
          detail: htr.detected
            ? `Detected ${htr.regions.length} handwritten stroke region(s).`
            : 'No distinct handwritten stroke clusters detected.',
          missingRequirement: htr.missingModelNote,
        });
      } else {
        moduleReports.push({
          module: 'handwriting_htr',
          status: 'skipped_not_applicable',
          durationMs: Date.now() - htrStart,
        });
      }
    } catch (err) {
      moduleReports.push({
        module: 'handwriting_htr',
        status: 'failed',
        durationMs: Date.now() - htrStart,
        detail: err instanceof Error ? err.message : 'Handwriting analysis failed.',
      });
    }

    // 8. Signature Presence & Stamp/Seal Detection
    const sigStart = Date.now();
    try {
      if ((!isGeminiStructured || hasSigCue) && visualGray && visualW > 0 && visualH > 0) {
        const sigStamp = detectSignaturesAndStamps({
          rgba: visualRgba,
          gray: visualGray,
          width: visualW,
          height: visualH,
          pageNumber: 1,
          ocrText,
          wordBoxes: detectorWordBoxes,
        });
        signatures = sigStamp.signatures.map((sig) => ({
          ...sig,
          bbox: mapBboxToPageSpace(sig.bbox, visualTx),
        }));
        stamps = sigStamp.stamps.map((st) => ({
          ...st,
          bbox: mapBboxToPageSpace(st.bbox, visualTx),
        }));
      }
      moduleReports.push({
        module: 'signature_detection',
        status: signatures.length > 0 ? 'executed' : 'skipped_not_applicable',
        durationMs: Date.now() - sigStart,
        detail: signatures.length > 0 ? `${signatures.length} signature region(s) flagged.` : 'No signature cues detected.',
      });
      moduleReports.push({
        module: 'stamp_seal_detection',
        status: stamps.length > 0 ? 'executed' : 'skipped_not_applicable',
        durationMs: Date.now() - sigStart,
        detail: stamps.length > 0 ? `${stamps.length} stamp/seal outline(s) flagged.` : 'No stamp/seal detected.',
      });
    } catch (err) {
      moduleReports.push({
        module: 'signature_detection',
        status: 'failed',
        durationMs: Date.now() - sigStart,
        detail: err instanceof Error ? err.message : 'Signature detection failed.',
      });
      moduleReports.push({
        module: 'stamp_seal_detection',
        status: 'failed',
        durationMs: Date.now() - sigStart,
        detail: err instanceof Error ? err.message : 'Stamp detection failed.',
      });
    }

    const distinctPreviewUrl =
      optimizedPreviewUrl && optimizedPreviewUrl !== pageSpaceImageUrl
        ? optimizedPreviewUrl
        : undefined;
    const imgDiagramRef = distinctPreviewUrl
      ? await documentStorageAdapter.putBinary({
          folder: 'diagrams',
          docId,
          fileName: `page-1-${magicCheck.safeFileName}`,
          mimeType: distinctPreviewUrl.startsWith('data:image/png') ? 'image/png' : 'image/jpeg',
          dataUrl: distinctPreviewUrl,
        })
      : undefined;
    const pageDiagrams: ExtractedDiagramAsset[] = [
      ...extractedShapeDiagrams,
      {
        id: 'scan-sheet-1',
        pageNumber: 1,
        caption: `Scanned sheet (${magicCheck.safeFileName})`,
        kind: 'illustration',
        mimeType: distinctPreviewUrl?.startsWith('data:image/png') ? 'image/png' : 'image/jpeg',
        dataUrl: distinctPreviewUrl,
        storageRef: imgDiagramRef,
        width: pageSpaceW || undefined,
        height: pageSpaceH || undefined,
      },
    ];
    diagrams = pageDiagrams;

    const dedupWarnings = Array.from(new Set(pageWarnings));
    const pageStatus = classifyPageStatus({
      text: ocrText,
      ocrApplied: true,
      ocrConfidence: averageOcrConfidence,
      warnings: dedupWarnings,
      errors: pageErrors,
    });

    const pageW = pageSpaceW || 0;
    const pageH = pageSpaceH || 0;
    const ruleExcludeBoxesVisual = [
      ...tables.map((t) => mapBboxToPageSpace(t.bbox, pageToVisualTx)),
      ...visualDiagExcludes,
    ].filter((b): b is NonNullable<typeof b> => Boolean(b));
    const rawPageShapes =
      visualGray && visualW > 0 && visualH > 0
        ? detectGeometricRulesAndBorders(visualGray, visualW, visualH, ruleExcludeBoxesVisual)
        : [];
    const pageShapes: PageShapeElement[] = rawPageShapes.map((s) => ({
      ...s,
      bbox: mapBboxToPageSpace(s.bbox, visualTx)!,
    }));
    const pageGranularity: CoordinateGranularity =
      ocrCoordinateGranularity ??
      (pageSpaceWordBoxes && pageSpaceWordBoxes.length > 0
        ? 'word'
        : pageSpaceLineBoxes && pageSpaceLineBoxes.length > 0
          ? 'line'
          : 'none');

    const pageBlocks =
      pageSpaceSuryaBlocks && pageSpaceSuryaBlocks.length >= 2
        ? enrichSuryaBlocksWithExtractedAssets({
            pageNumber: 1,
            suryaBlocks: pageSpaceSuryaBlocks,
            tables,
            diagrams: pageDiagrams,
            formulas,
            uncertainSpans: pageSpaceUncertainSpans,
            pageWidth: pageW || 1000,
            coordinateGranularity: pageGranularity,
          })
        : reconstructPageBlocks({
            pageNumber: 1,
            text: ocrText,
            tables,
            formulas,
            diagrams: pageDiagrams,
            lineBoxes: pageSpaceLineBoxes,
            wordBoxes: pageSpaceWordBoxes,
            pageWidth: pageW || undefined,
            pageHeight: pageH || undefined,
            uncertainSpans: pageSpaceUncertainSpans,
            shapes: pageShapes,
            coordinateGranularity: pageGranularity,
          });

    await populateDiagramAndLogoCrops({
      blocks: pageBlocks,
      diagrams: pageDiagrams,
      docId,
      pageNumber: 1,
      gray: finalPrep?.pageSpaceRgba ? undefined : visualGray,
      rgba: finalPrep?.pageSpaceRgba ?? visualRgba,
      pixelWidth: finalPrep?.pageSpaceRgba ? pageW : visualW,
      pixelHeight: finalPrep?.pageSpaceRgba ? pageH : visualH,
      pageWidth: pageW || visualW,
      pageHeight: pageH || visualH,
    });

    await populateUncertainBlockCrops({
      blocks: pageBlocks,
      gray: finalPrep?.pageSpaceRgba ? undefined : visualGray,
      rgba: finalPrep?.pageSpaceRgba ?? visualRgba,
      pixelWidth: finalPrep?.pageSpaceRgba ? pageW : visualW,
      pixelHeight: finalPrep?.pageSpaceRgba ? pageH : visualH,
      pageWidth: pageW || visualW,
      pageHeight: pageH || visualH,
    });

    const columnCount = Math.max(1, ...pageBlocks.map((b) => b.columnCount ?? 1));

    pages = [
      validateAndCorrectVisualLayout(
        enforcePageSpaceBounds({
          pageNumber: 1,
          text: ocrText,
          wordCount: ocrText.split(/\s+/).filter(Boolean).length,
          charCount: ocrText.replace(/\s+/g, '').length,
          extractionMethod: 'ocr',
          ocrApplied: true,
          ocrConfidence: averageOcrConfidence,
          ocrEngineUsed,
          visionFallbackUsed,
          visionFallbackError,
          uncertainSpans: pageSpaceUncertainSpans.length > 0 ? pageSpaceUncertainSpans : undefined,
          perspectiveCorrected,
          processingStatus: pageStatus.status,
          isIncomplete: pageStatus.isIncomplete,
          wasTruncated: ocrText.length >= MAX_PAGE_TEXT_CHARS,
          pageWidth: pageW || undefined,
          pageHeight: pageH || undefined,
          sourcePageWidth: decodedSrcW || visualW || undefined,
          sourcePageHeight: decodedSrcH || visualH || undefined,
          pageRotationDeg: totalRotationDeg,
          coordinateGranularity: pageGranularity,
          columnCount,
          wordBoxes: toExtractedWordBoxes(pageSpaceWordBoxes),
          lineBoxes: toExtractedLineBoxes(pageSpaceLineBoxes),
          originalPageImageUrl: pageSpaceImageUrl,
          shapes: pageShapes.length > 0 ? pageShapes : undefined,
          qualityMetrics: finalPrep?.qualityMetrics,
          preprocessingApplied: finalPrep?.appliedSteps,
          errors: pageErrors.length > 0 ? pageErrors : undefined,
          renderedPreviewUrl: distinctPreviewUrl,
          handwritingRegions: handwritingAnalysis?.detected ? handwritingAnalysis.regions : undefined,
          omrResult: omrResults?.detected ? omrResults.questions : undefined,
          formFields: formResults?.detected ? formResults.fields : undefined,
          signatures: signatures.length > 0 ? signatures : undefined,
          stamps: stamps.length > 0 ? stamps : undefined,
          diagrams: pageDiagrams,
          tables,
          formulas,
          blocks: pageBlocks,
          warnings: dedupWarnings,
        })
      ),
    ];
  } else if (magicCheck.format === 'pdf') {
    throwIfAborted(options?.signal);
    const pdfStart = Date.now();
    options?.onProgress?.({
      stage: 'extracting',
      stageLabel: 'Inspecting PDF pages & embedded graphics',
      progressPercent: 15,
    });
    const pdfOut = await processPdfBuffer({
      bytes: input.bytes,
      docId,
      signal: options?.signal,
      ocrRunner,
      pdfPageRenderer: options?.pdfPageRenderer,
      visionFallback: effectiveVisionFallback,
      visionOcrRunner: options?.visionOcrRunner,
      engineMode: options?.engineMode,
      suryaRunner: options?.suryaRunner,
      language: options?.language,
      onProgress: options?.onProgress,
      handwritingAdapter: effectiveHandwritingAdapter,
      mathAdapter: effectiveMathAdapter,
      omrTemplate: options?.omrTemplate,
    });
    pages = pdfOut.pages;
    diagrams = pdfOut.diagrams;
    tables = pdfOut.tables;
    formulas = pdfOut.formulas;
    qrCodesFound = pdfOut.qrMatches;
    averageOcrConfidence = pdfOut.averageOcrConfidence;
    optimizedPreviewUrl = pdfOut.optimizedPreviewUrl;
    processedPages = pdfOut.processedPages;
    unprocessedPages = pdfOut.unprocessedPages;
    docWarnings.push(...pdfOut.pdfWarnings);
    omrResults = aggregateOmrPages(pdfOut.omrPages);
    formResults = aggregateFormPages(pdfOut.formPages);
    handwritingAnalysis = aggregateHandwritingPages(pdfOut.handwritingPages);
    signatures = pdfOut.signatures;
    stamps = pdfOut.stamps;

    const elapsed = Date.now() - pdfStart;
    moduleReports.push(
      { module: 'quality_inspector', status: pages.some((p) => p.qualityMetrics) ? 'executed' : 'skipped_not_applicable', durationMs: Math.round(elapsed * 0.1) },
      { module: 'advanced_tables', status: 'executed', durationMs: Math.round(elapsed * 0.1), detail: `${tables.length} table(s)` },
      { module: 'math_formulas', status: 'executed', durationMs: Math.round(elapsed * 0.1), detail: `${formulas.length} formula(s)` },
      { module: 'diagram_recognition', status: 'executed', durationMs: Math.round(elapsed * 0.1), detail: `${diagrams.length} diagram asset(s)` },
      { module: 'omr_recognition', status: omrResults ? 'executed' : 'skipped_not_applicable', durationMs: 0 },
      { module: 'form_checkbox', status: formResults ? 'executed' : 'skipped_not_applicable', durationMs: 0 },
      {
        module: 'handwriting_htr',
        status: handwritingAnalysis?.detected ? handwritingAnalysis.engineStatus : 'skipped_not_applicable',
        durationMs: 0,
        missingRequirement: handwritingAnalysis?.missingModelNote,
      },
      { module: 'barcode_qr', status: 'executed', durationMs: 0, detail: `${qrCodesFound.length} barcode/QR entry(ies)` },
      { module: 'signature_detection', status: signatures.length > 0 ? 'executed' : 'skipped_not_applicable', durationMs: 0 },
      { module: 'stamp_seal_detection', status: stamps.length > 0 ? 'executed' : 'skipped_not_applicable', durationMs: 0 }
    );
  } else if (magicCheck.format === 'docx') {
    throwIfAborted(options?.signal);
    const docxStart = Date.now();
    options?.onProgress?.({
      stage: 'extracting',
      stageLabel: 'Unpacking DOCX paragraphs, tables, formulas & media',
      currentPage: 1,
      totalPages: 1,
      progressPercent: 45,
    });
    const docxOut = await parseDocxArchive(input.bytes, docId, options?.signal);
    extraHeadings = docxOut.headings;
    tables = linkMultiPageTables(docxOut.tables.map((t) => enrichExtractedTable(t)));
    formulas = docxOut.formulas;
    if (docxOut.text) {
      const textFormulas = await extractMathFormulasAdvanced({
        text: docxOut.text,
        pageNumber: 1,
        adapter: options?.mathAdapter,
      });
      const seenLatex = new Set(formulas.map((f) => f.latex.trim().toLowerCase()));
      for (const tf of textFormulas) {
        if (!seenLatex.has(tf.latex.trim().toLowerCase())) {
          formulas.push(tf);
          seenLatex.add(tf.latex.trim().toLowerCase());
        }
      }
    }
    diagrams = docxOut.diagrams;
    optimizedPreviewUrl = docxOut.diagrams[0]?.dataUrl;
    if (docxOut.hasMacros) {
      magicCheck.securityFlags.push('docx_vba_macros');
      earlyChecks.push({
        id: 'chk-docx-macro',
        label: 'DOCX macro security scan',
        category: 'security',
        passed: false,
        severity: 'blocker',
        detail: 'Embedded VBA macro archive (vbaProject.bin) detected inside DOCX.',
      });
    }
    const pageWarnings: string[] = [];
    if (docxOut.wasTruncated) {
      pageWarnings.push(`DOCX text exceeded ${MAX_PAGE_TEXT_CHARS} character page limit.`);
    }
    const pageStatus = classifyPageStatus({
      text: docxOut.text,
      ocrApplied: false,
      ocrConfidence: null,
      warnings: pageWarnings,
      errors: [],
    });
    pages = [
      validateAndCorrectVisualLayout({
        pageNumber: 1,
        text: docxOut.text,
        wordCount: docxOut.text.split(/\s+/).filter(Boolean).length,
        charCount: docxOut.text.replace(/\s+/g, '').length,
        extractionMethod: 'docx_xml',
        ocrApplied: false,
        ocrConfidence: null,
        processingStatus: pageStatus.status,
        isIncomplete: pageStatus.isIncomplete,
        wasTruncated: docxOut.wasTruncated,
        diagrams: docxOut.diagrams,
        tables,
        formulas,
        blocks: docxOut.blocks,
        warnings: pageWarnings,
      }),
    ];
    const docxMs = Date.now() - docxStart;
    moduleReports.push(
      { module: 'advanced_tables', status: 'executed', durationMs: docxMs, detail: `${tables.length} DOCX table(s)` },
      { module: 'math_formulas', status: 'executed', durationMs: 0, detail: `${formulas.length} OMML/text formula(s)` },
      { module: 'diagram_recognition', status: diagrams.length > 0 ? 'executed' : 'skipped_not_applicable', durationMs: 0 }
    );
  } else {
    throwIfAborted(options?.signal);
    const txtStart = Date.now();
    options?.onProgress?.({
      stage: 'extracting',
      stageLabel: 'Reading text & tabular structure',
      currentPage: 1,
      totalPages: 1,
      progressPercent: 45,
    });
    const rawDecoded = new TextDecoder('utf-8', { fatal: false }).decode(input.bytes);
    const decoded = sanitizePlainText(rawDecoded, MAX_PAGE_TEXT_CHARS);
    const wasTruncated = rawDecoded.trim().length > MAX_PAGE_TEXT_CHARS;
    const pageWarnings = wasTruncated
      ? [`Text file exceeded ${MAX_PAGE_TEXT_CHARS} characters and was safely capped.`]
      : [];
    tables = linkMultiPageTables(extractTablesFromText(decoded, 1).map((t) => enrichExtractedTable(t)));
    formulas = await extractMathFormulasAdvanced({
      text: decoded,
      pageNumber: 1,
      adapter: options?.mathAdapter,
    });
    const pageStatus = classifyPageStatus({
      text: decoded,
      ocrApplied: false,
      ocrConfidence: null,
      warnings: pageWarnings,
      errors: [],
    });
    const textBlocks = buildBlocksFromStructuredText({
      pageNumber: 1,
      text: decoded,
      tables,
      formulas,
      diagrams: [],
    });
    pages = [
      validateAndCorrectVisualLayout({
        pageNumber: 1,
        text: decoded,
        wordCount: decoded.split(/\s+/).filter(Boolean).length,
        charCount: decoded.replace(/\s+/g, '').length,
        extractionMethod: 'plain_text',
        ocrApplied: false,
        ocrConfidence: null,
        processingStatus: pageStatus.status,
        isIncomplete: pageStatus.isIncomplete,
        wasTruncated,
        diagrams: [],
        tables,
        formulas,
        blocks: textBlocks,
        warnings: pageWarnings,
      }),
    ];
    moduleReports.push(
      { module: 'advanced_tables', status: 'executed', durationMs: Date.now() - txtStart },
      { module: 'math_formulas', status: 'executed', durationMs: 0 }
    );
  }

  // Strip/normalize repeated multi-page running headers/footers before final structure assembly,
  // while preserving authentic per-page header/footer metadata & blocks in reading order.
  const layoutStart = Date.now();
  const headerClean = detectRepeatedHeadersFooters(pages.map((p) => p.text));
  if (headerClean.cleanedPages.length === pages.length && pages.length > 1) {
    pages = pages.map((pg, idx) => {
      const cleanedText = headerClean.cleanedPages[idx];
      const rawLines = pg.text
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const cleanLines = cleanedText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);

      const detectedHeaders: string[] = [];
      const detectedFooters: string[] = [];
      if (rawLines.length >= 4 && cleanLines.length < rawLines.length) {
        // Check leading edge lines removed by detectRepeatedHeadersFooters
        let cleanStart = 0;
        for (let li = 0; li < Math.min(2, rawLines.length); li += 1) {
          if (cleanLines[cleanStart] === rawLines[li]) {
            cleanStart += 1;
          } else {
            detectedHeaders.push(rawLines[li]);
          }
        }
        // Check trailing edge lines removed by detectRepeatedHeadersFooters
        let cleanEnd = cleanLines.length - 1;
        for (let li = rawLines.length - 1; li >= Math.max(2, rawLines.length - 2); li -= 1) {
          if (cleanEnd >= 0 && cleanLines[cleanEnd] === rawLines[li]) {
            cleanEnd -= 1;
          } else {
            detectedFooters.unshift(rawLines[li]);
          }
        }
      }

      const headerSet = new Set(detectedHeaders.map((h) => h.toLowerCase()));
      const footerSet = new Set(detectedFooters.map((f) => f.toLowerCase()));
      let updatedBlocks: ReconstructedBlock[] | undefined = pg.blocks;
      if (pg.blocks && (headerSet.size > 0 || footerSet.size > 0)) {
        updatedBlocks = pg.blocks.map((blk): ReconstructedBlock => {
          const tLower = (blk.text ?? '').trim().toLowerCase();
          if (tLower && headerSet.has(tLower)) {
            return {
              ...blk,
              kind: 'header',
              headingLevel: undefined,
              alignment: 'center',
            };
          }
          if (tLower && footerSet.has(tLower)) {
            const isPageNo =
              blk.kind === 'page_number' ||
              /^(?:[-—]\s*)?(?:page\s*)?\d{1,4}(?:\s*(?:of|\/)\s*\d{1,4})?(?:\s*[-—])?$/i.test(
                tLower
              );
            return {
              ...blk,
              kind: isPageNo ? 'page_number' : 'footer',
              headingLevel: undefined,
              alignment: 'center',
            };
          }
          return blk;
        });
      }

      return validateAndCorrectVisualLayout({
        ...pg,
        text: cleanedText,
        headerLines: detectedHeaders.length > 0 ? detectedHeaders : pg.headerLines,
        footerLines: detectedFooters.length > 0 ? detectedFooters : pg.footerLines,
        blocks: updatedBlocks,
        charCount: cleanedText.replace(/\s+/g, '').length,
        wordCount: cleanedText.split(/\s+/).filter(Boolean).length,
      });
    });
  }

  const formattedText = formatMultiPageStructuredText(
    pages.map((p) => ({ pageNumber: p.pageNumber, text: p.text }))
  );
  const combinedText = sanitizePlainText(formattedText, MAX_DOC_TEXT_CHARS);
  if (formattedText.length > MAX_DOC_TEXT_CHARS) {
    docWarnings.push(`Combined extracted text exceeded ${MAX_DOC_TEXT_CHARS} characters and was capped.`);
  }
  moduleReports.push({
    module: 'layout_reconstruction',
    status: 'executed',
    durationMs: Date.now() - layoutStart,
  });

  if (!cached && combinedText) {
    setCachedExtractionByHash({
      sha256,
      detectedFormat: magicCheck.format,
      pageCount: pages.length,
      extractedText: combinedText,
      cachedAt: new Date().toISOString(),
    });
  }

  const structured = parseStructuredDocument({
    fileName: magicCheck.safeFileName,
    extractedText: combinedText,
    extraHeadings,
    extraTables: tables,
    extraFormulas: formulas,
    detectedHeadersFooters: headerClean.detected,
  });

  // Document-wide Language Detection
  const langStart = Date.now();
  let languageAnalysis: LanguageAnalysisResult | undefined;
  try {
    languageAnalysis = analyzeDocumentLanguages(combinedText);
    docWarnings.push(...languageAnalysis.warnings);
    moduleReports.push({
      module: 'language_detection',
      status: languageAnalysis.unsupportedLanguages.length > 0 ? 'model_unavailable_partial' : 'executed',
      durationMs: Date.now() - langStart,
      detail: `Primary: ${languageAnalysis.primaryLanguage}`,
      missingRequirement:
        languageAnalysis.unsupportedLanguages.length > 0
          ? `Missing traineddata models: ${languageAnalysis.unsupportedLanguages.join(', ')}`
          : undefined,
    });
  } catch (err) {
    moduleReports.push({
      module: 'language_detection',
      status: 'failed',
      durationMs: Date.now() - langStart,
      detail: err instanceof Error ? err.message : 'Language detection failed.',
    });
  }

  // Page Sequence & Document Integrity Audit
  const integStart = Date.now();
  let integrityReport: DocumentIntegrityReport | undefined;
  try {
    integrityReport = inspectDocumentIntegrity({
      pages,
      detectedFormat: magicCheck.format,
    });
    docWarnings.push(...integrityReport.warnings);
    moduleReports.push({
      module: 'document_integrity',
      status: 'executed',
      durationMs: Date.now() - integStart,
      detail: integrityReport.isComplete ? 'Page sequence intact' : integrityReport.warnings.join(' '),
    });
  } catch (err) {
    moduleReports.push({
      module: 'document_integrity',
      status: 'failed',
      durationMs: Date.now() - integStart,
      detail: err instanceof Error ? err.message : 'Integrity audit failed.',
    });
  }

  // 14-Field Academic Metadata Extraction
  const metaStart = Date.now();
  let academicMetadata: ExtractedAcademicMetadata | undefined;
  try {
    academicMetadata = extractAcademicMetadata({
      fileName: magicCheck.safeFileName,
      pages,
      extractedText: combinedText,
    });
    moduleReports.push({
      module: 'academic_metadata',
      status: 'executed',
      durationMs: Date.now() - metaStart,
    });
  } catch (err) {
    moduleReports.push({
      module: 'academic_metadata',
      status: 'failed',
      durationMs: Date.now() - metaStart,
      detail: err instanceof Error ? err.message : 'Academic metadata extraction failed.',
    });
  }

  // 10-Category Academic Document Classifier
  const clsStart = Date.now();
  let classification: DocumentClassificationResult | undefined;
  try {
    classification = classifyAcademicDocument({
      fileName: magicCheck.safeFileName,
      text: combinedText,
      headings: structured.headings,
      tables: structured.tables,
      formulas: structured.formulas,
      diagrams,
      omrResults,
      formResults,
      metadata: academicMetadata,
    });
    moduleReports.push({
      module: 'document_classifier',
      status: 'executed',
      durationMs: Date.now() - clsStart,
      detail: `${classification.primaryLabel} (${Math.round(classification.confidence * 100)}%)`,
    });
  } catch (err) {
    moduleReports.push({
      module: 'document_classifier',
      status: 'failed',
      durationMs: Date.now() - clsStart,
      detail: err instanceof Error ? err.message : 'Document classification failed.',
    });
  }

  // Academic Question, Option, Subquestion & Multi-Page Continuation Parser
  const qpStart = Date.now();
  let academicStructure: AcademicExamStructureReport | undefined;
  try {
    academicStructure = parseAcademicExamStructure({
      pages,
      fileName: magicCheck.safeFileName,
    });
    for (const issue of academicStructure.issues) {
      if (issue.severity === 'warning') {
        docWarnings.push(issue.message);
      }
    }
    moduleReports.push({
      module: 'academic_question_parser',
      status: 'executed',
      durationMs: Date.now() - qpStart,
      detail: `${academicStructure.totalDetectedQuestions} question(s), ${academicStructure.continuedQuestionNumbers.length} cross-page continuation(s)`,
    });
  } catch (err) {
    moduleReports.push({
      module: 'academic_question_parser',
      status: 'failed',
      durationMs: Date.now() - qpStart,
      detail: err instanceof Error ? err.message : 'Academic question structure parse failed.',
    });
  }

  for (const pg of pages) {
    if (pg.warnings.length > 0) docWarnings.push(...pg.warnings);
    if (pg.errors && pg.errors.length > 0) docWarnings.push(...pg.errors);
  }
  const uniqueDocWarnings = Array.from(new Set(docWarnings));
  const totalAlnumChars = (combinedText.match(/[A-Za-z0-9]/g) ?? []).length;

  const extractionQualityStatus = summarizeExtractionQuality({
    pages,
    unprocessedPages,
    docWarnings: uniqueDocWarnings,
    averageOcrConfidence,
    totalAlnumChars,
  });

  const engineList = Array.from(new Set(pages.map((p) => p.ocrEngineUsed).filter(Boolean)));
  const ocrEngineSummary = engineList.length > 0 ? engineList.join(', ') : undefined;

  return {
    fileName: magicCheck.safeFileName,
    mimeType,
    fileSizeBytes: input.size || input.bytes.byteLength,
    detectedFormat: magicCheck.format,
    sha256,
    originalFileRefKey: originalStorageRef.key,
    originalStorageRef,
    optimizedPreviewUrl,
    pageCount: Math.max(1, pages.length),
    extractedText: combinedText,
    pages,
    diagrams,
    tables: linkMultiPageTables(structured.tables),
    formulas: structured.formulas,
    headings: structured.headings,
    summary: structured.summary,
    suggestedTitle: structured.suggestedTitle,
    courseCode: academicMetadata?.courseCode.value || structured.courseCode,
    courseTitle: academicMetadata?.courseTitle.value || structured.courseTitle,
    level: structured.level,
    session: academicMetadata?.academicSession.value || structured.session,
    semester: structured.semester,
    category: classification?.mappedLegacyCategory ?? structured.category,
    qrCodesFound,
    averageOcrConfidence,
    ocrEngineSummary,
    extractionQualityStatus,
    processedPages,
    unprocessedPages,
    extractionWarnings: uniqueDocWarnings,
    securityFlags: magicCheck.securityFlags,
    earlyChecks,
    parentZipName: input.parentZipName,
    processingDurationMs: Date.now() - startedAt,
    academicMetadata,
    classification,
    integrityReport,
    languageAnalysis,
    academicStructure,
    omrResults,
    formResults,
    handwritingAnalysis,
    signatures: signatures.length > 0 ? signatures : undefined,
    stamps: stamps.length > 0 ? stamps : undefined,
    moduleReports,
  };
}
