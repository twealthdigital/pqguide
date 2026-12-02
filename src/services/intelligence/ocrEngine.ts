/**
 * PQGuide Hybrid OCR Recognition Engine
 *
 * Architecture:
 * - Bounded 2-worker Tesseract.js v7 pool (WASM/Node) with block/line/word bounding boxes,
 *   multi-pass PSM selection, 2-column reading-order reconstruction, and 90/180/270 orientation recovery.
 * - Paired with adaptive imagePreprocessor (4-corner perspective warp, border crop, ±14° deskew,
 *   300-DPI Lanczos upscaling, coarse illumination division, Soft Sauvola shadow cleanup, unsharp deblur).
 * - Optional multimodal Vision OCR fallback (`/api/documents/vision-ocr` or custom runner) triggered
 *   when local OCR confidence is low, text is sparse/noisy, or multiple uncertain spans appear.
 *   Uncertain regions are explicitly flagged for Super Admin review — never invented or silently altered.
 */

import { PSM, createWorker } from 'tesseract.js';
import { sanitizePlainText } from '../../core/security';
import type {
  CoordinateGranularity,
  ExtractedFormula,
  ExtractedTable,
  ReconstructedBlock,
  UncertainSpan,
} from '../../core/types';
import {
  cropGrayscale,
  encodeGrayToPngDataUrl,
  inspectEncodedImageDimensions,
  isOcrInputTooSmall,
  mapOcrBoxToPageSpace,
  preprocessImageForOcr,
  resizeGrayscaleBilinear,
  uint8ToBase64DataUrl,
  type OcrToPageSpaceTransform,
  type PreprocessedImageResult,
  type PreprocessingStrategy,
} from './imagePreprocessor';
import { selectTesseractLanguageParam } from './languageDetector';
import {
  applyConservativeOcrRepairs,
  defaultBrowserSuryaRunner,
  queryServerOcrCapabilities,
  selectOptimalOcrPlan,
  type OcrEngineMode,
  type SuryaNormalizedPageResult,
  type SuryaOcrRunner,
} from './ocrRouter';

export type VisionFallbackMode = 'auto' | 'always' | 'off';
export type { OcrEngineMode, SuryaOcrRunner };

export interface VisionOcrRunnerInput {
  imageBase64: string;
  mimeType: string;
  pageNumber?: number;
  reason?: string;
  /** Ask the provider for structured page reconstruction (blocks, LaTeX, tables) when it supports it. */
  structured?: boolean;
  languages?: string[];
  signal?: AbortSignal;
}

export interface VisionOcrRunnerResult {
  ok: boolean;
  providerAvailable: boolean;
  provider?: string;
  modelUsed?: string;
  text?: string;
  confidenceEstimate?: number;
  uncertainSpans?: UncertainSpan[];
  /** Structured reconstruction in the same normalized shape Surya returns. */
  page?: SuryaNormalizedPageResult;
  errorCode?: string;
  error?: string;
}

export type VisionOcrRunner = (
  input: VisionOcrRunnerInput
) => Promise<VisionOcrRunnerResult>;

export interface OcrExecutionInput {
  imageDataUrl?: string;
  bytes?: Uint8Array;
  mimeType?: string;
  pageNumber?: number;
  signal?: AbortSignal;
  /** Skip imagePreprocessor if caller already passed an enhanced OCR-ready image. */
  skipPreprocessing?: boolean;
  /** Optional incremental progress callback (0..100 for active OCR pass). */
  onOcrProgress?: (pct: number, statusText: string) => void;
  /** Per-pass recognition timeout in milliseconds (default 45_000). */
  timeoutMs?: number;
  /** Multimodal Vision OCR fallback policy (default 'auto'). */
  visionFallback?: VisionFallbackMode;
  /** Optional custom Vision OCR runner (defaults to browser `/api/documents/vision-ocr`). */
  visionOcrRunner?: VisionOcrRunner;
  /** Automatic or explicit OCR engine selection mode (default 'auto'). */
  engineMode?: OcrEngineMode;
  /** Optional custom Surya OCR runner (defaults to browser `/api/documents/surya-ocr`). */
  suryaRunner?: SuryaOcrRunner;
  /** Explicit Tesseract language hint (e.g. 'eng', 'yor', 'eng+yor'). Default `'eng'`. */
  language?: string;
  /** Hint that page has dense 2-col/equation/table academic structure. */
  denseLayoutExpected?: boolean;
  /** Optional precomputed image preprocessing result to avoid running preprocessing twice. */
  preprocessed?: PreprocessedImageResult;
}

export interface OcrWordBox {
  text: string;
  confidence: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  lineY0: number;
  lineY1: number;
  bold?: boolean;
  italic?: boolean;
  pointSize?: number;
}

export interface OcrLineBox {
  text: string;
  confidence: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface OcrExecutionResult {
  text: string;
  confidence: number; // 0..100
  warnings: string[];
  preprocessed?: PreprocessedImageResult;
  orientationCorrectedDeg: 0 | 90 | 180 | 270;
  pageWidth?: number;
  pageHeight?: number;
  pageRotationDeg?: number;
  ocrToPageTransform?: OcrToPageSpaceTransform;
  psmUsed: string;
  passesRun: number;
  ocrEngineUsed:
    | 'surya'
    | 'gemini_vision'
    | 'tesseract'
    | 'vision'
    | 'hybrid_tesseract_vision'
    | 'hybrid_surya_tesseract';
  visionFallbackUsed: boolean;
  visionFallbackError?: string;
  uncertainSpans: UncertainSpan[];
  wordBoxes?: OcrWordBox[];
  lineBoxes?: OcrLineBox[];
  coordinateGranularity?: CoordinateGranularity;
  perspectiveCorrected?: boolean;
  suryaBlocks?: ReconstructedBlock[];
  suryaEquations?: ExtractedFormula[];
  suryaTables?: ExtractedTable[];
  engineRoutingReason?: string;
}

let tesseractRecognizeCallCount = 0;

/** Returns total `worker.recognize` invocations since process start or last reset (used by tests). */
export function getTesseractRecognizeCallCount(): number {
  return tesseractRecognizeCallCount;
}

export function resetTesseractRecognizeCallCount(): void {
  tesseractRecognizeCallCount = 0;
}

type TesseractWorker = Awaited<ReturnType<typeof createWorker>>;

interface PooledWorkerSlot {
  id: number;
  worker: TesseractWorker | null;
  lang: string;
  initPromise: Promise<TesseractWorker> | null;
  initEpoch: number;
  busy: boolean;
  onProgress?: (pct: number, statusText: string) => void;
}

const OCR_POOL_SIZE = 2;
const workerPool: PooledWorkerSlot[] = Array.from({ length: OCR_POOL_SIZE }, (_, idx) => ({
  id: idx,
  worker: null,
  lang: 'eng',
  initPromise: null,
  initEpoch: 0,
  busy: false,
}));
const waiterQueue: Array<{
  resolve: (slot: PooledWorkerSlot) => void;
  reject: (err: unknown) => void;
  cleanup?: () => void;
}> = [];

async function resolveNodeTesseractOptions(lang = 'eng'): Promise<Record<string, unknown>> {
  const isNodeRuntime =
    typeof process !== 'undefined' &&
    typeof process.versions?.node === 'string' &&
    typeof window === 'undefined';
  if (!isNodeRuntime) return {};

  try {
    const dynImport = new Function('specifier', 'return import(specifier)') as (
      specifier: string
    ) => Promise<unknown>;
    const [fsMod, pathMod, osMod, moduleMod] = await Promise.all([
      dynImport('node:fs'),
      dynImport('node:path'),
      dynImport('node:os'),
      dynImport('node:module'),
    ]);
    const fs = fsMod as typeof import('node:fs');
    const path = pathMod as typeof import('node:path');
    const os = osMod as typeof import('node:os');
    const { createRequire } = moduleMod as typeof import('node:module');

    const req = createRequire(
      typeof import.meta?.url === 'string'
        ? import.meta.url
        : path.resolve(process.cwd(), 'package.json')
    );

    const requestedLangs = lang
      .split('+')
      .map((l) => l.trim().toLowerCase())
      .filter(Boolean);
    const cachePath = path.join(os.tmpdir(), 'pqguide-tesseract-cache');
    fs.mkdirSync(cachePath, { recursive: true });

    const findTrainedDataFile = (code: string): string | null => {
      const candidates: string[] = [];
      try {
        const pkgDir = path.dirname(req.resolve(`@tesseract.js-data/${code}/package.json`));
        candidates.push(path.join(pkgDir, '4.0.0_best_int'), path.join(pkgDir, '4.0.0'));
      } catch {
        // Fallback to workspace node_modules
      }
      candidates.push(
        path.resolve(process.cwd(), `node_modules/@tesseract.js-data/${code}/4.0.0_best_int`),
        path.resolve(process.cwd(), `node_modules/@tesseract.js-data/${code}/4.0.0`)
      );
      for (const dir of candidates) {
        const filePath = path.join(dir, `${code}.traineddata.gz`);
        if (fs.existsSync(filePath)) return filePath;
      }
      return null;
    };

    if (requestedLangs.length === 1) {
      const singleFile = findTrainedDataFile(requestedLangs[0]);
      if (singleFile) {
        return {
          langPath: path.dirname(singleFile),
          gzip: true,
          cachePath,
          cacheMethod: 'write',
        };
      }
      return { cachePath };
    }

    // Multi-language (`eng+yor`): atomically stage traineddata files in one shared temp directory
    const combinedDir = path.join(os.tmpdir(), 'pqguide-tessdata-combined');
    fs.mkdirSync(combinedDir, { recursive: true });
    let allFound = true;
    for (const code of requestedLangs) {
      const src = findTrainedDataFile(code);
      if (!src) {
        allFound = false;
        continue;
      }
      const dst = path.join(combinedDir, `${code}.traineddata.gz`);
      if (!fs.existsSync(dst)) {
        const tmpDst = `${dst}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 7)}`;
        try {
          fs.copyFileSync(src, tmpDst);
          if (!fs.existsSync(dst)) {
            fs.renameSync(tmpDst, dst);
          } else {
            fs.unlinkSync(tmpDst);
          }
        } catch {
          try {
            if (fs.existsSync(tmpDst)) fs.unlinkSync(tmpDst);
          } catch {
            // Ignore cleanup failure
          }
          if (!fs.existsSync(dst)) allFound = false;
        }
      }
    }
    if (allFound) {
      return {
        langPath: combinedDir,
        gzip: true,
        cachePath,
        cacheMethod: 'write',
      };
    }
    return { cachePath };
  } catch {
    return {};
  }
}

async function initSlotWorker(
  slot: PooledWorkerSlot,
  lang = 'eng',
  signal?: AbortSignal
): Promise<TesseractWorker> {
  throwIfAborted(signal);
  const targetLang = lang.trim() || 'eng';
  if (slot.worker && slot.lang === targetLang) return slot.worker;
  if ((slot.worker && slot.lang !== targetLang) || (slot.initPromise && slot.lang !== targetLang)) {
    await terminateSlotWorker(slot);
  }
  if (!slot.initPromise || slot.lang !== targetLang) {
    const myEpoch = ++slot.initEpoch;
    slot.lang = targetLang;
    slot.initPromise = resolveNodeTesseractOptions(targetLang)
      .then((nodeOpts) =>
        createWorker(targetLang, undefined, {
          ...nodeOpts,
          errorHandler: (_workerErr: unknown) => {
            // Rejection already propagates through the active job promise; suppress unhandled MessagePort rethrow.
          },
          logger: (msg: { status?: string; progress?: number }) => {
            if (!slot.onProgress) return;
            if (msg.status === 'recognizing text' && typeof msg.progress === 'number') {
              slot.onProgress(
                Math.max(0, Math.min(100, Math.round(msg.progress * 100))),
                `Recognizing characters (${targetLang})`
              );
            } else if (msg.status && typeof msg.progress === 'number') {
              slot.onProgress(
                Math.max(0, Math.min(25, Math.round(msg.progress * 25))),
                msg.status
              );
            }
          },
        })
      )
      .then(async (worker) => {
        if (slot.initEpoch !== myEpoch) {
          await worker.terminate().catch(() => {});
          throw new DOMException('OCR worker initialization cancelled.', 'AbortError');
        }
        await worker.setParameters({
          user_defined_dpi: '300',
          preserve_interword_spaces: '1',
        });
        if (slot.initEpoch !== myEpoch) {
          await worker.terminate().catch(() => {});
          throw new DOMException('OCR worker initialization cancelled.', 'AbortError');
        }
        slot.worker = worker;
        slot.initPromise = null;
        return worker;
      })
      .catch((err) => {
        if (slot.initEpoch === myEpoch) {
          slot.worker = null;
          slot.initPromise = null;
        }
        throw err;
      });
  }

  if (!signal) return slot.initPromise;

  let onAbort: (() => void) | undefined;
  try {
    const abortPromise = new Promise<never>((_, reject) => {
      if (signal.aborted) {
        reject(new DOMException('OCR recognition cancelled.', 'AbortError'));
        return;
      }
      onAbort = () => reject(new DOMException('OCR recognition cancelled.', 'AbortError'));
      signal.addEventListener('abort', onAbort, { once: true });
    });
    return await Promise.race([slot.initPromise, abortPromise]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

async function acquireWorkerSlot(signal?: AbortSignal): Promise<PooledWorkerSlot> {
  throwIfAborted(signal);
  const idle = workerPool.find((s) => !s.busy);
  if (idle) {
    idle.busy = true;
    return idle;
  }
  return new Promise<PooledWorkerSlot>((resolve, reject) => {
    const entry: {
      resolve: (slot: PooledWorkerSlot) => void;
      reject: (err: unknown) => void;
      cleanup?: () => void;
    } = {
      resolve: (slot) => {
        entry.cleanup?.();
        slot.busy = true;
        resolve(slot);
      },
      reject: (err) => {
        entry.cleanup?.();
        reject(err);
      },
    };
    if (signal) {
      const onAbort = () => {
        const idx = waiterQueue.indexOf(entry);
        if (idx >= 0) waiterQueue.splice(idx, 1);
        entry.reject(new DOMException('OCR recognition cancelled while queued.', 'AbortError'));
      };
      if (signal.aborted) {
        reject(new DOMException('OCR recognition cancelled while queued.', 'AbortError'));
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
      entry.cleanup = () => signal.removeEventListener('abort', onAbort);
    }
    waiterQueue.push(entry);
  });
}

function releaseWorkerSlot(slot: PooledWorkerSlot): void {
  slot.onProgress = undefined;
  const next = waiterQueue.shift();
  if (next) {
    next.resolve(slot);
  } else {
    slot.busy = false;
  }
}

async function terminateSlotWorker(slot: PooledWorkerSlot): Promise<void> {
  slot.initEpoch += 1;
  const existing = slot.worker;
  slot.worker = null;
  slot.initPromise = null;
  if (existing) {
    try {
      await existing.terminate();
    } catch {
      // Best-effort cleanup
    }
  }
}

export async function shutdownOcrWorkerPool(): Promise<void> {
  while (waiterQueue.length > 0) {
    const waiter = waiterQueue.shift();
    waiter?.reject(new DOMException('OCR worker pool shut down.', 'AbortError'));
  }
  for (const slot of workerPool) {
    await terminateSlotWorker(slot);
    slot.busy = false;
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException('OCR recognition cancelled.', 'AbortError');
  }
}

/**
 * Counts equation-like lines so concise mathematics is not treated as an empty OCR result.
 * Academic session years, dates and course IDs are excluded from the signal.
 */
function countMathLikeLines(text: string): number {
  return text.split(/\r?\n/).filter((rawLine) => {
    const line = rawLine.trim();
    if (!line) return false;
    if (/[½⅓⅔¼¾⅕⅖⅗⅘⅙⅚⅛⅜⅝⅞⅑⅒]/.test(line)) return true;
    const candidate = line.replace(/\u2044/g, '/')
      .replace(/\b\d{4}\s*\/\s*\d{4}\b/g, ' ')
      .replace(/\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b/g, ' ')
      .replace(/\b[A-Z]{2,8}\s*\/\s*\d{2,6}\b/g, ' ');
    const operands = candidate.match(/[A-Za-z]{1,2}|\d+(?:\.\d+)?/g) ?? [];
    const operators = candidate.match(/[=+\-*/<>^_×÷≤≥≠≈√∑∫]/g) ?? [];
    return operands.length >= 2 && operators.length > 0;
  }).length;
}

/** Scores readable prose and math symbols while rejecting high-confidence punctuation noise. */
export function scoreOcrCandidate(text: string, confidence: number): {
  score: number;
  validWords: number;
  alnumChars: number;
  noiseRatio: number;
} {
  const trimmed = text.trim();
  if (!trimmed) return { score: 0, validWords: 0, alnumChars: 0, noiseRatio: 0 };
  const alnumChars = (trimmed.match(/[A-Za-z0-9]/g) ?? []).length;
  const mathLineCount = countMathLikeLines(trimmed);
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  let validWords = 0;
  for (const raw of tokens) {
    const clean = raw.replace(/^[^A-Za-z0-9]+|[^A-Za-z0-9]+$/g, '');
    if (clean.length >= 2 && /[A-Za-z]{2,}/.test(clean)) {
      if (clean.length === 2 || /[aeiouyAEIOUY]/.test(clean) || /\d/.test(clean)) {
        validWords += 1;
      }
    } else if (/^\d{1,6}$/.test(clean)) {
      validWords += 0.5;
    }
  }
  const noiseChars = (
    trimmed.match(/[^A-Za-z0-9\s.,;:?!()[\]{}\-+*/=<>%$#@&'"°∑∫√≤≥≠≈πµα-ωΑ-Ω∂∇∞±×÷∝∠∈∉→↔½⅓⅔¼¾⅕⅖⅗⅘⅙⅚⅛⅜⅝⅞⅑⅒]/g) ?? []
  ).length;
  const noiseRatio = noiseChars / Math.max(1, trimmed.length);
  const wordDensity = validWords / Math.max(1, tokens.length);

  // Fractions and short equation-only pages often contain fewer than two conventional words.
  if (alnumChars < 8 || validWords < 2) {
    if (mathLineCount > 0) {
      const mathScore =
        confidence * 0.58 +
        Math.min(24, mathLineCount * 10) +
        Math.min(12, Math.log10(alnumChars + 1) * 5) -
        noiseRatio * 35;
      return {
        score: Math.max(0, Math.min(100, Number(mathScore.toFixed(2)))),
        validWords: Math.max(2, Math.floor(validWords)),
        alnumChars,
        noiseRatio: Number(noiseRatio.toFixed(4)),
      };
    }
    return {
      score: Math.min(12, Math.round(alnumChars * 0.5)),
      validWords: Math.floor(validWords),
      alnumChars,
      noiseRatio,
    };
  }

  const lengthBonus = Math.min(35, Math.log10(alnumChars + 1) * 10);
  const cleanDictionaryLikeWords = tokens.filter((raw) => {
    const c = raw.replace(/^[^A-Za-z]+|[^A-Za-z]+$/g, '');
    return (
      /^[A-Za-z]{3,}$/.test(c) &&
      /[aeiouyAEIOUY]/.test(c) &&
      !/[A-Z]{2}\d|\d[A-Z]{2}/.test(raw)
    );
  }).length;
  const qualityScore =
    confidence * 0.7 +
    wordDensity * 20 +
    Math.min(20, cleanDictionaryLikeWords * 0.5) +
    lengthBonus * 0.6 -
    noiseRatio * 45 +
    Math.min(18, mathLineCount * 6);

  return {
    score: Math.max(0, Math.min(120, Number(qualityScore.toFixed(2)))),
    validWords: Math.floor(validWords),
    alnumChars,
    noiseRatio: Number(noiseRatio.toFixed(4)),
  };
}


export interface WordVoteAlternative {
  wordBoxes: OcrWordBox[];
  lineBoxes: OcrLineBox[];
}

/**
 * Votes between Tesseract passes at spatially matched word positions.
 * Geometry and line order always come from the primary pass; only a word with a
 * clearly higher recognition confidence can replace its text.
 */
export function mergeWordLevelOcrCandidates(
  primaryText: string,
  primaryLines: OcrLineBox[],
  primaryWords: OcrWordBox[],
  alternatives: WordVoteAlternative[]
): { text: string; lineBoxes: OcrLineBox[]; wordBoxes: OcrWordBox[]; replacements: number } {
  const lineBoxes = primaryLines.map((line) => ({ ...line }));
  const wordBoxes = primaryWords.map((word) => ({ ...word }));
  let text = primaryText;
  let replacements = 0;
  if (alternatives.length === 0 || lineBoxes.length === 0 || wordBoxes.length === 0) {
    return { text, lineBoxes, wordBoxes, replacements };
  }

  for (let li = 0; li < lineBoxes.length; li += 1) {
    const line = lineBoxes[li];
    const lineHeight = Math.max(8, line.y1 - line.y0);
    const centerY = (line.y0 + line.y1) / 2;
    const primaryIndices = wordBoxes
      .map((word, index) => ({ word, index }))
      .filter(({ word }) =>
        Math.abs((word.lineY0 + word.lineY1) / 2 - centerY) <= Math.max(7, lineHeight * 0.55)
      )
      .sort((a, b) => a.word.x0 - b.word.x0);
    const tokens = line.text.trim().split(/\s+/).filter(Boolean);
    // Never rebuild a line if the primary OCR text and its geometry disagree.
    if (tokens.length === 0 || tokens.length !== primaryIndices.length) continue;

    let changed = false;
    for (let wi = 0; wi < primaryIndices.length; wi += 1) {
      const primary = wordBoxes[primaryIndices[wi].index];
      let selected = primary;
      let selectedScore = primary.confidence;
      const primaryCx = (primary.x0 + primary.x1) / 2;
      const primaryCy = (primary.y0 + primary.y1) / 2;
      const primaryWidth = Math.max(1, primary.x1 - primary.x0);

      for (const alternative of alternatives) {
        const matchingLine = alternative.lineBoxes
          .map((candidate) => ({
            candidate,
            dy: Math.abs((candidate.y0 + candidate.y1) / 2 - centerY),
          }))
          .sort((a, b) => a.dy - b.dy)[0];
        if (!matchingLine || matchingLine.dy > Math.max(12, lineHeight * 0.55)) continue;
        const candidates = alternative.wordBoxes.filter((word) =>
          Math.abs((word.lineY0 + word.lineY1) / 2 - centerY) <= Math.max(8, lineHeight * 0.6)
        );
        let closest: OcrWordBox | undefined;
        let closestDistance = Infinity;
        for (const candidate of candidates) {
          const candidateCx = (candidate.x0 + candidate.x1) / 2;
          const candidateCy = (candidate.y0 + candidate.y1) / 2;
          const maxDx = Math.max(10, Math.max(primaryWidth, candidate.x1 - candidate.x0) * 0.75);
          const maxDy = Math.max(7, lineHeight * 0.4);
          const dx = Math.abs(candidateCx - primaryCx);
          const dy = Math.abs(candidateCy - primaryCy);
          if (dx > maxDx || dy > maxDy) continue;
          const distance = dx / maxDx + dy / maxDy;
          if (distance < closestDistance) {
            closestDistance = distance;
            closest = candidate;
          }
        }
        if (closest && closest.text.trim() && closest.confidence >= selectedScore + 5) {
          selected = closest;
          selectedScore = closest.confidence;
        }
      }

      if (selected !== primary && selected.text.trim() !== primary.text.trim()) {
        wordBoxes[primaryIndices[wi].index] = {
          ...primary,
          text: selected.text,
          confidence: selected.confidence,
        };
        tokens[wi] = selected.text;
        replacements += 1;
        changed = true;
      }
    }

    if (changed) {
      const replacement = tokens.join(' ');
      const at = text.indexOf(line.text);
      if (at >= 0) text = text.slice(0, at) + replacement + text.slice(at + line.text.length);
      lineBoxes[li] = { ...line, text: replacement };
    }
  }

  return { text, lineBoxes, wordBoxes, replacements };
}

function cleanOcrOutputText(raw: string): string {
  const { text: repaired } = applyConservativeOcrRepairs(raw);
  const normalized = repaired
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trimEnd())
    // Drop pure noise lines containing only stray single punctuation marks
    .filter((line) => {
      const t = line.trim();
      if (!t) return true;
      if (t.length === 1 && !/[A-Za-z0-9]/.test(t)) return false;
      if (/^[|—_=~`^.,;:'"\\/-]{2,8}$/.test(t)) return false;
      return true;
    })
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return sanitizePlainText(normalized, 60_000);
}

interface TesseractLineNode {
  text?: string;
  confidence?: number;
  bbox?: { x0: number; y0: number; x1: number; y1: number };
  words?: Array<{
    text?: string;
    confidence?: number;
    bbox?: { x0: number; y0: number; x1: number; y1: number };
    is_bold?: boolean;
    is_italic?: boolean;
    pointsize?: number;
    font_name?: string;
  }>;
}

interface TesseractBlockNode {
  bbox?: { x0: number; y0: number; x1: number; y1: number };
  paragraphs?: Array<{
    lines?: TesseractLineNode[];
  }>;
}

interface BboxWordNode {
  text: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

interface TableCellSpan {
  text: string;
  x0: number;
  x1: number;
}

function cleanBorderArtifact(text: string): string {
  return text
    .replace(/^[\s|│┃┌┐└┘├┤┬┴┼_—\-]+(?=[A-Za-z0-9(∑∫√])/, '')
    .replace(/(?<=[A-Za-z0-9).%°])[\s|│┃┌┐└┘├┤┬┴┼_—\-]+$/, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function isPureBorderToken(tok: string): boolean {
  return /^[|│┃┌┐└┘├┤┬┴┼+\-_=~]{1,8}$/.test(tok.trim());
}

/**
 * Inspects Tesseract hierarchical blocks/lines/words to:
 * 1) Reconstruct Y-aligned 2+ column tables (including simple/borderless or cross-block tables)
 *    as clean Markdown pipe tables right at their original vertical reading position.
 * 2) Reorder genuine 2-column image layouts left-column-first without scrambling wide headers/tables.
 * 3) Collect low-confidence uncertain word/line spans with coordinates for Super Admin review.
 */
function analyzeBlocksAndOrder(
  blocks: TesseractBlockNode[] | null | undefined,
  fallbackText: string
): {
  orderedText: string;
  uncertainSpans: UncertainSpan[];
  wordBoxes: OcrWordBox[];
  lineBoxes: OcrLineBox[];
} {
  if (!Array.isArray(blocks) || blocks.length === 0) {
    return { orderedText: fallbackText, uncertainSpans: [], wordBoxes: [], lineBoxes: [] };
  }

  const lines: TesseractLineNode[] = [];
  const allWords: BboxWordNode[] = [];
  const wordBoxes: OcrWordBox[] = [];
  const lineBoxes: OcrLineBox[] = [];
  let maxX = 0;

  for (const blk of blocks) {
    if (blk.bbox?.x1 && blk.bbox.x1 > maxX) maxX = blk.bbox.x1;
    for (const para of blk.paragraphs ?? []) {
      for (const ln of para.lines ?? []) {
        const cleanLn = applyConservativeOcrRepairs((ln.text ?? '').trim()).text;
        const lnHeight = ln.bbox ? Math.max(8, ln.bbox.y1 - ln.bbox.y0) : 16;
        const rawLineWords = (ln.words ?? []).filter((w) => (w.text ?? '').trim() && w.bbox);

        // Trim isolated far-left/far-right pure symbol noise (such as emblem/rule bleed adjacent to headings)
        let keptWords = rawLineWords.slice();
        while (
          keptWords.length >= 2 &&
          !/[A-Za-z0-9]/.test(keptWords[0].text ?? '') &&
          (keptWords[1].bbox!.x0 - keptWords[0].bbox!.x1 > Math.max(16, lnHeight * 0.75))
        ) {
          keptWords = keptWords.slice(1);
        }
        while (
          keptWords.length >= 2 &&
          !/[A-Za-z0-9]/.test(keptWords[keptWords.length - 1].text ?? '') &&
          (keptWords[keptWords.length - 1].bbox!.x0 - keptWords[keptWords.length - 2].bbox!.x1 > Math.max(16, lnHeight * 0.75))
        ) {
          keptWords = keptWords.slice(0, -1);
        }

        const effectiveCleanLn =
          keptWords.length > 0 && keptWords.length < rawLineWords.length
            ? applyConservativeOcrRepairs(keptWords.map((w) => (w.text ?? '').trim()).join(' ')).text
            : cleanLn;

        const trimmedBbox =
          keptWords.length > 0 && keptWords.length < rawLineWords.length
            ? {
                x0: Math.min(...keptWords.map((w) => w.bbox!.x0)),
                y0: Math.min(...keptWords.map((w) => w.bbox!.y0)),
                x1: Math.max(...keptWords.map((w) => w.bbox!.x1)),
                y1: Math.max(...keptWords.map((w) => w.bbox!.y1)),
              }
            : ln.bbox;

        const effectiveLn: TesseractLineNode =
          keptWords.length < rawLineWords.length
            ? {
                ...ln,
                text: effectiveCleanLn,
                bbox: trimmedBbox,
                words: keptWords,
              }
            : ln;

        if (effectiveCleanLn) {
          lines.push(effectiveLn);
          if (trimmedBbox?.x1 && trimmedBbox.x1 > maxX) maxX = trimmedBbox.x1;
          if (trimmedBbox) {
            lineBoxes.push({
              text: effectiveCleanLn,
              confidence: Number.isFinite(ln.confidence) ? Math.round(ln.confidence!) : 85,
              x0: trimmedBbox.x0,
              y0: trimmedBbox.y0,
              x1: trimmedBbox.x1,
              y1: trimmedBbox.y1,
            });
          }
        }
        const lineY0 = trimmedBbox?.y0 ?? ln.bbox?.y0 ?? 0;
        const lineY1 = trimmedBbox?.y1 ?? ln.bbox?.y1 ?? 0;
        for (const w of keptWords) {
          const wt = (w.text ?? '').trim();
          if (!wt || !w.bbox) continue;
          const { x0, y0, x1, y1 } = w.bbox;
          if (x1 > x0 && y1 > y0) {
            allWords.push({ text: wt, x0, y0, x1, y1 });
            wordBoxes.push({
              text: wt,
              confidence: Number.isFinite(w.confidence) ? Math.round(w.confidence!) : 85,
              x0,
              y0,
              x1,
              y1,
              lineY0,
              lineY1,
              bold: typeof w.is_bold === 'boolean' ? w.is_bold : undefined,
              italic: typeof w.is_italic === 'boolean' ? w.is_italic : undefined,
              pointSize: typeof w.pointsize === 'number' && w.pointsize > 0 ? w.pointsize : undefined,
            });
            if (x1 > maxX) maxX = x1;
          }
        }
      }
    }
  }

  const uncertainSpans: UncertainSpan[] = [];
  const seenSpanKeys = new Set<string>();

  for (const ln of lines) {
    const lnText = (ln.text ?? '').trim();
    const lnConf = Number.isFinite(ln.confidence) ? Math.round(ln.confidence!) : 100;
    const words = ln.words ?? [];

    for (const w of words) {
      const wt = (w.text ?? '').trim();
      const wc = Number.isFinite(w.confidence) ? Math.round(w.confidence!) : 100;
      if (wt.length >= 2 && /[A-Za-z0-9]/.test(wt) && wc < 58 && uncertainSpans.length < 18) {
        const key = `${wt.toLowerCase()}@${Math.round((w.bbox?.y0 ?? 0) / 15)}`;
        if (!seenSpanKeys.has(key)) {
          seenSpanKeys.add(key);
          uncertainSpans.push({
            text: wt.slice(0, 80),
            confidence: wc,
            reason: `Low character confidence (${wc}%)`,
            bbox: w.bbox,
          });
        }
      }
    }

    if (
      lnText.length >= 4 &&
      lnConf < 55 &&
      uncertainSpans.length < 22 &&
      !seenSpanKeys.has(lnText.toLowerCase().slice(0, 32))
    ) {
      seenSpanKeys.add(lnText.toLowerCase().slice(0, 32));
      uncertainSpans.push({
        text: lnText.slice(0, 120),
        confidence: lnConf,
        reason: `Low line recognition confidence (${lnConf}%)`,
        bbox: ln.bbox,
      });
    }
  }

  // Reorder 2-column prose/MCQ bands (splitting horizontally-merged baselines at the central gutter)
  // while leaving bordered/multi-column tables outside 2-column bands intact.
  let orderedText = fallbackText;
  const twoColRanges: Array<{ minY: number; maxY: number }> = [];

  if (lines.length >= 4 && maxX > 300) {
    const lineHeights = lines
      .map((l) => (l.bbox ? Math.max(8, l.bbox.y1 - l.bbox.y0) : 16))
      .sort((a, b) => a - b);
    const medianH = lineHeights[Math.floor(lineHeights.length * 0.5)] || 16;
    const midX = maxX * 0.5;
    const gutter = Math.max(14, maxX * 0.03);
    const splitGapMin = Math.max(24, medianH * 1.45);
    const qOrMcqRe = /^((?:Q(?:uestion)?\s*)?\d+[.)]|\([a-z0-9]{1,3}\)|[A-D][.)])\s+[A-Za-z0-9]/i;

    const splitLineAtCenterGutter = (ln: TesseractLineNode): TesseractLineNode[] => {
      const words = (ln.words ?? [])
        .filter((w) => (w.text ?? '').trim() && w.bbox)
        .sort((a, b) => a.bbox!.x0 - b.bbox!.x0);
      if (words.length < 2 || !ln.bbox) return [ln];
      if (ln.bbox.x1 - ln.bbox.x0 < maxX * 0.45) return [ln];

      let bestIdx = -1;
      let bestGap = 0;
      for (let wi = 0; wi < words.length - 1; wi += 1) {
        const leftEnd = words[wi].bbox!.x1;
        const rightStart = words[wi + 1].bbox!.x0;
        const gap = rightStart - leftEnd;
        const splitMid = (leftEnd + rightStart) * 0.5;
        if (
          gap >= splitGapMin &&
          splitMid >= maxX * 0.34 &&
          splitMid <= maxX * 0.66 &&
          gap > bestGap
        ) {
          bestGap = gap;
          bestIdx = wi;
        }
      }
      if (bestIdx < 0) return [ln];

      const leftWords = words.slice(0, bestIdx + 1);
      const rightWords = words.slice(bestIdx + 1);
      const leftText = cleanBorderArtifact(leftWords.map((w) => (w.text ?? '').trim()).join(' '));
      const rightText = cleanBorderArtifact(rightWords.map((w) => (w.text ?? '').trim()).join(' '));
      if (!leftText || !rightText) return [ln];

      // Check internal horizontal cell gaps so 3+ column non-MCQ tables are not split into 2 columns
      const cellGap = Math.max(18, medianH * 1.15);
      const countSideCells = (ws: typeof words): number => {
        let cells = 1;
        for (let k = 0; k < ws.length - 1; k += 1) {
          if (ws[k + 1].bbox!.x0 - ws[k].bbox!.x1 > cellGap) cells += 1;
        }
        return cells;
      };
      const leftCells = countSideCells(leftWords);
      const rightCells = countSideCells(rightWords);
      const isMcqSidePair = /^[A-D][.)]\s/i.test(leftText) && /^[A-D][.)]\s/i.test(rightText);
      const isQuestionPair = qOrMcqRe.test(leftText) || qOrMcqRe.test(rightText);
      if (leftCells + rightCells >= 3 && !isMcqSidePair && !isQuestionPair && bestGap < medianH * 3.0) {
        return [ln];
      }

      const buildHalf = (ws: typeof words, text: string): TesseractLineNode => ({
        text,
        confidence: ln.confidence,
        bbox: {
          x0: Math.min(...ws.map((w) => w.bbox!.x0)),
          y0: Math.min(...ws.map((w) => w.bbox!.y0)),
          x1: Math.max(...ws.map((w) => w.bbox!.x1)),
          y1: Math.max(...ws.map((w) => w.bbox!.y1)),
        },
        words: ws,
      });

      return [buildHalf(leftWords, leftText), buildHalf(rightWords, rightText)];
    };

    const expandedLines = lines
      .flatMap(splitLineAtCenterGutter)
      .sort((a, b) => (a.bbox?.y0 ?? 0) - (b.bbox?.y0 ?? 0) || (a.bbox?.x0 ?? 0) - (b.bbox?.x0 ?? 0));

    type BandLineSide = 'full' | 'left' | 'right';
    const tagged = expandedLines.map((ln) => {
      const x0 = ln.bbox?.x0 ?? 0;
      const x1 = ln.bbox?.x1 ?? maxX;
      const w = x1 - x0;
      let side: BandLineSide = 'full';
      if (x1 <= midX + gutter * 0.5 && w < maxX * 0.56) {
        side = 'left';
      } else if (x0 >= midX - gutter * 0.5 && w < maxX * 0.56) {
        side = 'right';
      }
      return { ln, side };
    });

    interface Segment {
      kind: 'full' | 'band';
      items: Array<{ ln: TesseractLineNode; side: BandLineSide }>;
    }
    const segments: Segment[] = [];
    for (const item of tagged) {
      if (item.side === 'full') {
        segments.push({ kind: 'full', items: [item] });
      } else {
        const prev = segments[segments.length - 1];
        if (prev && prev.kind === 'band') {
          prev.items.push(item);
        } else {
          segments.push({ kind: 'band', items: [item] });
        }
      }
    }

    const sortByY = (arr: TesseractLineNode[]) =>
      arr
        .slice()
        .sort((a, b) => (a.bbox?.y0 ?? 0) - (b.bbox?.y0 ?? 0))
        .map((l) => (l.text ?? '').trim())
        .filter(Boolean)
        .join('\n');

    const rebuiltParts: string[] = [];
    let anyTwoColBand = false;

    for (const seg of segments) {
      if (seg.kind === 'full') {
        const t = cleanBorderArtifact((seg.items[0].ln.text ?? '').trim());
        if (t) rebuiltParts.push(t);
        continue;
      }

      const leftItems = seg.items.filter((i) => i.side === 'left').map((i) => i.ln);
      const rightItems = seg.items.filter((i) => i.side === 'right').map((i) => i.ln);
      const avgLeft =
        leftItems.reduce((s, l) => s + (l.text ?? '').trim().split(/\s+/).length, 0) /
        Math.max(1, leftItems.length);
      const avgRight =
        rightItems.reduce((s, l) => s + (l.text ?? '').trim().split(/\s+/).length, 0) /
        Math.max(1, rightItems.length);
      const proseQLeft = leftItems.filter(
        (l) => qOrMcqRe.test((l.text ?? '').trim()) || (l.text ?? '').trim().split(/\s+/).length >= 4
      ).length;
      const proseQRight = rightItems.filter(
        (l) => qOrMcqRe.test((l.text ?? '').trim()) || (l.text ?? '').trim().split(/\s+/).length >= 4
      ).length;

      const colOverlapY =
        leftItems.length > 0 && rightItems.length > 0
          ? Math.min(Math.max(...leftItems.map((l) => l.bbox?.y1 ?? 0)), Math.max(...rightItems.map((l) => l.bbox?.y1 ?? 0))) -
            Math.max(Math.min(...leftItems.map((l) => l.bbox?.y0 ?? Infinity)), Math.min(...rightItems.map((l) => l.bbox?.y0 ?? Infinity)))
          : -Infinity;

      const isBandTwoCol =
        leftItems.length >= 2 &&
        rightItems.length >= 2 &&
        colOverlapY >= -medianH * 1.5 &&
        ((avgLeft >= 3.0 && avgRight >= 3.0) || (proseQLeft >= 2 && proseQRight >= 2));

      if (isBandTwoCol) {
        anyTwoColBand = true;
        twoColRanges.push({
          minY: Math.min(...seg.items.map((i) => i.ln.bbox?.y0 ?? Infinity)),
          maxY: Math.max(...seg.items.map((i) => i.ln.bbox?.y1 ?? 0)),
        });
        const lText = sortByY(leftItems);
        const rText = sortByY(rightItems);
        if (lText) rebuiltParts.push(lText);
        if (rText) rebuiltParts.push(rText);
      } else {
        const bandText = sortByY(seg.items.map((i) => i.ln));
        if (bandText) rebuiltParts.push(bandText);
      }
    }

    if (anyTwoColBand) {
      const rebuilt = rebuiltParts.filter(Boolean).join('\n\n');
      const rebuiltNonWs = rebuilt.replace(/\s+/g, '').length;
      const fallbackNonWs = fallbackText.replace(/\s+/g, '').length;
      if (rebuiltNonWs > fallbackNonWs * 0.72) {
        orderedText = rebuilt;
      }
    }
  }

  // Coordinate-based table reconstruction across non-2-column word bboxes
  const wordsForTables =
    twoColRanges.length > 0
      ? allWords.filter((w) => {
          const wy = (w.y0 + w.y1) * 0.5;
          return !twoColRanges.some((r) => wy >= r.minY - 6 && wy <= r.maxY + 6);
        })
      : allWords;

  if (twoColRanges.length === 0 && wordsForTables.length >= 4) {
    const heights = wordsForTables.map((w) => w.y1 - w.y0).sort((a, b) => a - b);
    const medianH = Math.max(10, heights[Math.floor(heights.length * 0.5)] || 18);
    const rowTol = Math.max(7, medianH * 0.55);

    const wordsByY = wordsForTables
      .slice()
      .sort((a, b) => (a.y0 + a.y1) * 0.5 - (b.y0 + b.y1) * 0.5 || a.x0 - b.x0);

    interface RowGroup {
      midY: number;
      words: BboxWordNode[];
      cells: TableCellSpan[];
      rawLine: string;
    }

    const rowGroups: RowGroup[] = [];
    for (const w of wordsByY) {
      const wy = (w.y0 + w.y1) * 0.5;
      const cur = rowGroups[rowGroups.length - 1];
      if (!cur || Math.abs(wy - cur.midY) > rowTol) {
        rowGroups.push({ midY: wy, words: [w], cells: [], rawLine: '' });
      } else {
        cur.words.push(w);
        cur.midY = cur.words.reduce((s, item) => s + (item.y0 + item.y1) * 0.5, 0) / cur.words.length;
      }
    }

    const cellGapMin = Math.max(18, medianH * 1.15);
    for (const rg of rowGroups) {
      rg.words.sort((a, b) => a.x0 - b.x0);
      const cells: TableCellSpan[] = [];
      let curText: string[] = [];
      let curX0 = 0;
      let curX1 = 0;
      let prevEnd = -Infinity;

      for (const w of rg.words) {
        if (isPureBorderToken(w.text)) {
          if (curText.length > 0) {
            const cleaned = cleanBorderArtifact(curText.join(' '));
            if (cleaned) cells.push({ text: cleaned, x0: curX0, x1: curX1 });
            curText = [];
          }
          prevEnd = -Infinity;
          continue;
        }
        const cleanedWord = cleanBorderArtifact(w.text);
        if (!cleanedWord) continue;

        if (curText.length === 0) {
          curText = [cleanedWord];
          curX0 = w.x0;
          curX1 = w.x1;
        } else if (w.x0 - prevEnd > cellGapMin) {
          const cleaned = cleanBorderArtifact(curText.join(' '));
          if (cleaned) cells.push({ text: cleaned, x0: curX0, x1: curX1 });
          curText = [cleanedWord];
          curX0 = w.x0;
          curX1 = w.x1;
        } else {
          curText.push(cleanedWord);
          curX1 = Math.max(curX1, w.x1);
        }
        prevEnd = w.x1;
      }
      if (curText.length > 0) {
        const cleaned = cleanBorderArtifact(curText.join(' '));
        if (cleaned) cells.push({ text: cleaned, x0: curX0, x1: curX1 });
      }
      rg.cells = cells;
      rg.rawLine = cells.map((c) => c.text).join(' ');
    }

    const isEligibleTableRow = (rg: RowGroup): boolean => {
      if (rg.cells.length < 2 || rg.cells.length > 8) return false;
      const avgWords =
        rg.cells.reduce((s, c) => s + c.text.split(/\s+/).filter(Boolean).length, 0) /
        rg.cells.length;
      if (avgWords > 6.5) return false;
      if (rg.rawLine.length > 165) return false;
      if (
        rg.cells.length === 2 &&
        (/^((?:Q(?:uestion)?\s*)?\d+[.)]|Question\s+\d+[:.)]?)\s+[A-Za-z]/i.test(rg.cells[0].text) ||
          /^((?:Q(?:uestion)?\s*)?\d+[.)]|Question\s+\d+[:.)]?)\s+[A-Za-z]/i.test(rg.cells[1].text))
      ) {
        return false;
      }
      // Avoid merging numbered MCQ option rows like "A. Alpha   B. Beta" unless >2 aligned rows exist
      const looksLikeMcqPair =
        rg.cells.length === 2 &&
        /^[A-D][.)]\s/.test(rg.cells[0].text) &&
        /^[A-D][.)]\s/.test(rg.cells[1].text);
      if (looksLikeMcqPair) return false;
      return true;
    };

    const outputSegments: string[] = [];
    let r = 0;
    let rebuiltTableCount = 0;
    let prevMidY: number | null = null;
    const pushSegment = (text: string, firstMidY: number, lastMidY: number) => {
      if (prevMidY !== null && firstMidY - prevMidY > medianH * 1.9 && outputSegments.length > 0) {
        outputSegments.push('');
      }
      outputSegments.push(text);
      prevMidY = lastMidY;
    };

    while (r < rowGroups.length) {
      if (!isEligibleTableRow(rowGroups[r])) {
        if (rowGroups[r].rawLine) {
          pushSegment(rowGroups[r].rawLine, rowGroups[r].midY, rowGroups[r].midY);
        }
        r += 1;
        continue;
      }

      // Collect contiguous candidate table rows whose vertical spacing stays regular
      let end = r + 1;
      while (end < rowGroups.length && isEligibleTableRow(rowGroups[end])) {
        const vGap = rowGroups[end].midY - rowGroups[end - 1].midY;
        if (vGap > medianH * 4.5) break;
        end += 1;
      }

      const run = rowGroups.slice(r, end);
      if (run.length >= 2) {
        // Build shared column X-bands across the contiguous rows
        const bands: Array<{ minX: number; maxX: number; center: number }> = [];
        const allRunCells = run.flatMap((rg) => rg.cells).sort((a, b) => a.x0 - b.x0);
        for (const cell of allRunCells) {
          const matched = bands.find(
            (b) => cell.x0 <= b.maxX + medianH * 0.7 && cell.x1 >= b.minX - medianH * 0.7
          );
          if (matched) {
            matched.minX = Math.min(matched.minX, cell.x0);
            matched.maxX = Math.max(matched.maxX, cell.x1);
            matched.center = (matched.minX + matched.maxX) * 0.5;
          } else {
            bands.push({ minX: cell.x0, maxX: cell.x1, center: (cell.x0 + cell.x1) * 0.5 });
          }
        }
        bands.sort((a, b) => a.center - b.center);

        const avgCellWordsAll =
          allRunCells.reduce((s, c) => s + c.text.split(/\s+/).filter(Boolean).length, 0) /
          Math.max(1, allRunCells.length);

        const validTable =
          bands.length >= 2 &&
          bands.length <= 8 &&
          (bands.length >= 3 || avgCellWordsAll <= 4.2);

        if (validTable) {
          const gridRows: string[][] = run.map((rg) => {
            const slots = Array.from({ length: bands.length }, () => '');
            for (const cell of rg.cells) {
              let bestBand = 0;
              let bestDist = Infinity;
              const cellCenter = (cell.x0 + cell.x1) * 0.5;
              for (let bi = 0; bi < bands.length; bi += 1) {
                const overlap = Math.min(cell.x1, bands[bi].maxX) - Math.max(cell.x0, bands[bi].minX);
                const dist = overlap > 0 ? -overlap : Math.abs(cellCenter - bands[bi].center);
                if (dist < bestDist) {
                  bestDist = dist;
                  bestBand = bi;
                }
              }
              slots[bestBand] = slots[bestBand] ? `${slots[bestBand]} ${cell.text}` : cell.text;
            }
            return slots;
          });

          const headerLine = `| ${gridRows[0].map((c) => c || ' ').join(' | ')} |`;
          const sepLine = `| ${bands.map(() => '---').join(' | ')} |`;
          const bodyLines = gridRows.slice(1).map((row) => `| ${row.map((c) => c || ' ').join(' | ')} |`);
          pushSegment(
            [headerLine, sepLine, ...bodyLines].join('\n'),
            run[0].midY,
            run[run.length - 1].midY
          );
          rebuiltTableCount += 1;
          r = end;
          continue;
        }
      }

      for (let k = r; k < end; k += 1) {
        if (rowGroups[k].rawLine) {
          pushSegment(rowGroups[k].rawLine, rowGroups[k].midY, rowGroups[k].midY);
        }
      }
      r = end;
    }

    if (rebuiltTableCount > 0 && outputSegments.length > 0) {
      orderedText = outputSegments.join('\n');
    }
  }

  return { orderedText, uncertainSpans, wordBoxes, lineBoxes };
}

async function runPooledRecognition(params: {
  source: Buffer | string;
  psm: PSM;
  lang?: string;
  signal?: AbortSignal;
  timeoutMs: number;
  onProgress?: (pct: number, statusText: string) => void;
  charWhitelist?: string;
}): Promise<{
  text: string;
  confidence: number;
  uncertainSpans: UncertainSpan[];
  wordBoxes: OcrWordBox[];
  lineBoxes: OcrLineBox[];
}> {
  throwIfAborted(params.signal);
  const srcDims = inspectEncodedImageDimensions(params.source);
  if (srcDims && isOcrInputTooSmall(srcDims.width, srcDims.height)) {
    return { text: '', confidence: 0, uncertainSpans: [], wordBoxes: [], lineBoxes: [] };
  }
  const slot = await acquireWorkerSlot(params.signal);
  try {
    throwIfAborted(params.signal);
    const worker = await initSlotWorker(slot, params.lang || 'eng', params.signal);
    throwIfAborted(params.signal);
    await worker.setParameters({
      tessedit_pageseg_mode: params.psm,
      user_defined_dpi: '300',
      preserve_interword_spaces: '1',
      // Empty string resets any prior region-specific whitelist on the pooled worker.
      tessedit_char_whitelist: params.charWhitelist ?? '',
    });

    slot.onProgress = params.onProgress;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(
            new Error(
              `OCR recognition timed out after ${Math.round(params.timeoutMs / 1000)}s.`
            )
          );
        }, params.timeoutMs);
      });
      const abortPromise = params.signal
        ? new Promise<never>((_, reject) => {
            if (params.signal?.aborted) {
              reject(new DOMException('OCR recognition cancelled.', 'AbortError'));
              return;
            }
            onAbort = () => reject(new DOMException('OCR recognition cancelled.', 'AbortError'));
            params.signal?.addEventListener('abort', onAbort, { once: true });
          })
        : null;

      tesseractRecognizeCallCount += 1;
      const racers: Array<Promise<Awaited<ReturnType<TesseractWorker['recognize']>>>> = [
        worker.recognize(params.source, undefined, { text: true, blocks: true }),
        timeoutPromise,
      ];
      if (abortPromise) racers.push(abortPromise);

      const res = await Promise.race(racers);
      const rawText = res.data?.text ?? '';
      const rawConf = Number.isFinite(res.data?.confidence)
        ? Math.max(0, Math.min(100, Math.round(res.data.confidence)))
        : 0;
      const { orderedText, uncertainSpans, wordBoxes, lineBoxes } = analyzeBlocksAndOrder(
        res.data?.blocks as unknown as TesseractBlockNode[] | null | undefined,
        rawText
      );
      const cleaned = cleanOcrOutputText(orderedText);
      const metrics = scoreOcrCandidate(cleaned, rawConf);
      const effectiveConf = metrics.alnumChars < 6 ? 0 : rawConf;
      return { text: cleaned, confidence: effectiveConf, uncertainSpans, wordBoxes, lineBoxes };
    } catch (err) {
      // Terminate worker on ALL failures including AbortError and timeout so non-cancellable WASM recognize() never leaks into subsequent scans
      await terminateSlotWorker(slot);
      if (err instanceof Error || (err as { name?: string })?.name === 'AbortError') {
        throw err;
      }
      throw new Error(typeof err === 'string' && err.trim() ? err : 'OCR recognition failed.');
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) params.signal?.removeEventListener('abort', onAbort);
    }
  } finally {
    releaseWorkerSlot(slot);
  }
}

function toWorkerSource(
  preprocessed?: PreprocessedImageResult,
  rawDataUrl?: string
): Buffer | string {
  if (preprocessed?.ocrBytes && typeof Buffer !== 'undefined') {
    return Buffer.from(preprocessed.ocrBytes);
  }
  return preprocessed?.ocrDataUrl ?? rawDataUrl ?? '';
}

/**
 * OCR engines routinely drop superscripts and subscripts (x^2 comes back as "x2"), which
 * silently changes the maths. This cannot be fixed reliably, so lines that look like they
 * lost one are flagged for a human. The text itself is never altered. The 50 here is a
 * placeholder for "unverified", not a measured confidence.
 */
export function detectMathUncertainty(text: string): UncertainSpan[] {
  const spans: UncertainSpan[] = [];
  for (const rawLine of text.split('\n')) {
    if (spans.length >= 8) break;
    const line = rawLine.trim();
    // Maths-looking line: has an operator/equation and a lowercase variable glued to a digit.
    if (!/[=+\-*/<>]|\bintegral\b|\bdifferentiate\b|\bsolve\b/i.test(line)) continue;
    const m = line.match(/(?:^|[\s(+\-*/=])([a-z]\d{1,2})(?=$|[\s).,;+\-*/=])/);
    if (m) {
      spans.push({
        text: m[1],
        confidence: 50,
        reason: 'Possible lost superscript/subscript (for example x\u00B2 read as x2). Check against the original.',
      });
    }
  }
  return spans;
}

/** A Vision model's self-reported confidence is capped here; it is never treated as measured accuracy. */
const VISION_CONFIDENCE_CEILING = 70;

async function defaultBrowserVisionOcrRunner(
  input: VisionOcrRunnerInput
): Promise<VisionOcrRunnerResult> {
  if (typeof window === 'undefined' || typeof fetch !== 'function') {
    return {
      ok: false,
      providerAvailable: false,
      error: 'No Vision OCR runner configured in non-browser context.',
    };
  }
  try {
    const res = await fetch('/api/documents/vision-ocr', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: input.signal,
      body: JSON.stringify({
        imageBase64: input.imageBase64,
        mimeType: input.mimeType,
        pageNumber: input.pageNumber,
        reason: input.reason,
        structured: input.structured === true,
        languages: input.languages,
      }),
    });
    let payload: VisionOcrRunnerResult;
    try {
      payload = (await res.json()) as VisionOcrRunnerResult;
    } catch {
      return {
        ok: false,
        providerAvailable: true,
        error: `Vision OCR returned an unreadable response (HTTP ${res.status}).`,
      };
    }
    if (!res.ok && payload.ok !== false) {
      return { ok: false, providerAvailable: true, error: `Vision OCR failed (HTTP ${res.status}).` };
    }
    return payload;
  } catch (err) {
    if ((err as { name?: string })?.name === 'AbortError') throw err;
    return {
      ok: false,
      providerAvailable: false,
      error: err instanceof Error ? err.message : 'Vision OCR request failed.',
    };
  }
}

export async function recognizeWithTesseractPool(
  input: OcrExecutionInput
): Promise<OcrExecutionResult> {
  throwIfAborted(input.signal);
  const timeoutMs = input.timeoutMs ?? 45_000;
  const warnings: string[] = [];

  if (!input.bytes && !input.imageDataUrl) {
    throw new Error('No image buffer or data URL provided to OCR engine.');
  }

  let basePrep: PreprocessedImageResult | undefined = input.preprocessed;
  let primarySource: Buffer | string;

  if (basePrep) {
    primarySource = !basePrep.isPageSpaceOnly
      ? toWorkerSource(basePrep)
      : input.bytes && typeof Buffer !== 'undefined'
        ? Buffer.from(input.bytes)
        : input.imageDataUrl!;
  } else if (!input.skipPreprocessing) {
    try {
      const mayUseVision = (input.visionFallback ?? 'auto') !== 'off' && input.engineMode !== 'tesseract';
      basePrep = await preprocessImageForOcr({
        bytes: input.bytes,
        imageDataUrl: input.imageDataUrl,
        mimeType: input.mimeType,
        fastPageSpaceOnly: mayUseVision,
      });
      primarySource = !basePrep.isPageSpaceOnly
        ? toWorkerSource(basePrep)
        : input.bytes && typeof Buffer !== 'undefined'
          ? Buffer.from(input.bytes)
          : input.imageDataUrl!;
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') throw err;
      primarySource =
        input.bytes && typeof Buffer !== 'undefined'
          ? Buffer.from(input.bytes)
          : input.imageDataUrl!;
      warnings.push('Adaptive preprocessing skipped; using raw image input.');
    }
  } else {
    primarySource =
      input.bytes && typeof Buffer !== 'undefined'
        ? Buffer.from(input.bytes)
        : input.imageDataUrl!;
  }

  // Guard: skip tiny crops (< 8 px in either width or height) before calling Tesseract or any OCR engine
  const rawW = basePrep ? (basePrep.rectifiedWidth ?? basePrep.originalWidth) : undefined;
  const rawH = basePrep ? (basePrep.rectifiedHeight ?? basePrep.originalHeight) : undefined;
  const sourceDims = inspectEncodedImageDimensions(primarySource);
  if (
    (rawW !== undefined && rawH !== undefined && isOcrInputTooSmall(rawW, rawH)) ||
    (basePrep && isOcrInputTooSmall(basePrep.width, basePrep.height)) ||
    (sourceDims && isOcrInputTooSmall(sourceDims.width, sourceDims.height))
  ) {
    warnings.push('Skipped OCR for tiny image/crop smaller than 8x8 px.');
    return {
      text: '',
      confidence: 0,
      warnings,
      preprocessed: basePrep,
      orientationCorrectedDeg: 0,
      pageWidth: basePrep?.pageSpaceWidth ?? rawW ?? sourceDims?.width,
      pageHeight: basePrep?.pageSpaceHeight ?? rawH ?? sourceDims?.height,
      pageRotationDeg: basePrep?.totalRotationDeg ?? 0,
      ocrToPageTransform: basePrep?.ocrToPageTransform,
      psmUsed: 'SKIPPED_TINY_CROP',
      passesRun: 0,
      ocrEngineUsed: 'tesseract',
      visionFallbackUsed: false,
      uncertainSpans: [],
      wordBoxes: [],
      lineBoxes: [],
      coordinateGranularity: 'none',
      perspectiveCorrected: basePrep?.perspectiveCorrected,
    };
  }

  if (basePrep?.isLikelyBlank) {
    warnings.push('Page appears blank or lacks readable foreground text.');
    return {
      text: '',
      confidence: 0,
      warnings,
      preprocessed: basePrep,
      orientationCorrectedDeg: 0,
      pageWidth: basePrep.pageSpaceWidth ?? basePrep.width,
      pageHeight: basePrep.pageSpaceHeight ?? basePrep.height,
      pageRotationDeg: basePrep.totalRotationDeg ?? 0,
      ocrToPageTransform: basePrep.ocrToPageTransform,
      psmUsed: 'PSM.AUTO',
      passesRun: 0,
      ocrEngineUsed: 'tesseract',
      visionFallbackUsed: false,
      uncertainSpans: [],
      wordBoxes: [],
      lineBoxes: [],
      coordinateGranularity: 'none',
      perspectiveCorrected: basePrep.perspectiveCorrected,
    };
  }

  throwIfAborted(input.signal);
  const capabilities = input.suryaRunner ? null : await queryServerOcrCapabilities();
  const routingPlan = selectOptimalOcrPlan({
    engineMode: input.engineMode ?? 'auto',
    capabilities,
    hasCustomSuryaRunner: Boolean(input.suryaRunner),
    quality: basePrep?.qualityMetrics,
    languageHintText: input.language,
    denseLayoutExpected: input.denseLayoutExpected,
    allowVisionFallback: (input.visionFallback ?? 'auto') !== 'off',
  });
  const activeTessLang = input.language?.trim() || routingPlan.tesseractLang || 'eng';

  // Tier 1 (Advanced Layout + Math + Table Engine): Try Surya OCR when configured/selected
  let suryaBlocks: ReconstructedBlock[] | undefined;
  let suryaEquations: ExtractedFormula[] | undefined;
  let suryaTables: ExtractedTable[] | undefined;

  const mapOcrWordBoxes = (
    words: OcrWordBox[] | undefined,
    tx: OcrToPageSpaceTransform | undefined
  ): OcrWordBox[] | undefined => {
    if (!words || !tx) return words;
    return words.map((w) => {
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
  };

  const mapOcrLineBoxes = (
    lines: OcrLineBox[] | undefined,
    tx: OcrToPageSpaceTransform | undefined
  ): OcrLineBox[] | undefined => {
    if (!lines || !tx) return lines;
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
  };

  const mapUncertainSpans = (
    spans: UncertainSpan[],
    tx: OcrToPageSpaceTransform | undefined
  ): UncertainSpan[] => {
    if (!tx) return spans;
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
  };

  const mapSuryaBlocksToPage = (
    blocks: ReconstructedBlock[] | undefined,
    tx: OcrToPageSpaceTransform | undefined
  ): ReconstructedBlock[] | undefined => {
    if (!blocks || !tx) return blocks;
    return blocks.map((blk) => ({
      ...blk,
      bbox: blk.bbox ? mapOcrBoxToPageSpace(blk.bbox, tx) : undefined,
      cropBbox: blk.cropBbox ? mapOcrBoxToPageSpace(blk.cropBbox, tx) : undefined,
      spans: blk.spans?.map((sp) => ({
        ...sp,
        bbox: sp.bbox ? mapOcrBoxToPageSpace(sp.bbox, tx) : undefined,
      })),
      table: blk.table
        ? { ...blk.table, bbox: blk.table.bbox ? mapOcrBoxToPageSpace(blk.table.bbox, tx) : undefined }
        : undefined,
      diagram: blk.diagram
        ? { ...blk.diagram, bbox: blk.diagram.bbox ? mapOcrBoxToPageSpace(blk.diagram.bbox, tx) : undefined }
        : undefined,
    }));
  };

  // Tier 0 (Gemini Vision, primary): visual understanding + document reconstruction.
  // Runs first when a structured Vision provider is verified available (or a custom runner is
  // forced with visionFallback='always'). Failures are surfaced as warnings, never swallowed.
  let prefetchedVision: VisionOcrRunnerResult | undefined;
  let tier0VisionError: string | undefined;
  {
    const visionPolicy = input.visionFallback ?? 'auto';
    const structuredVisionReady = input.visionOcrRunner
      ? visionPolicy === 'always'
      : Boolean(capabilities?.vision?.available && capabilities.vision.structured);
    const tier0UsedPageSpace = Boolean(basePrep?.originalPreviewDataUrl);
    const tier0Image =
      basePrep?.originalPreviewDataUrl ??
      basePrep?.ocrDataUrl ??
      input.imageDataUrl ??
      (input.bytes ? uint8ToBase64DataUrl(input.bytes, input.mimeType || 'image/png') : '');
    if (
      visionPolicy !== 'off' &&
      input.engineMode !== 'tesseract' &&
      structuredVisionReady &&
      tier0Image &&
      !input.signal?.aborted
    ) {
      const tier0Mime = tier0Image.startsWith('data:image/jpeg')
        ? 'image/jpeg'
        : tier0Image.startsWith('data:image/webp')
          ? 'image/webp'
          : 'image/png';
      input.onOcrProgress?.(15, 'Reading page layout, maths and tables with Gemini Vision');
      const tier0Runner = input.visionOcrRunner ?? defaultBrowserVisionOcrRunner;
      try {
        prefetchedVision = await tier0Runner({
          imageBase64: tier0Image,
          mimeType: tier0Mime,
          pageNumber: input.pageNumber,
          reason: visionPolicy === 'always' ? 'explicit_vision_mode' : 'primary_structured_vision',
          structured: true,
          languages: input.language?.includes('yor') ? ['en', 'yo'] : ['en'],
          signal: input.signal,
        });
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError') throw err;
        prefetchedVision = {
          ok: false,
          providerAvailable: true,
          error: err instanceof Error ? err.message : 'Vision OCR request failed.',
        };
      }
      const vPage = prefetchedVision.page;
      if (prefetchedVision.ok && vPage && vPage.text.trim().length > 0) {
        const tx = basePrep?.ocrToPageTransform;
        // When tier0Image was basePrep.originalPreviewDataUrl, Gemini's pixel boxes are already in canonical page space.
        const visionTx = tier0UsedPageSpace ? undefined : tx;
        const cleaned = cleanOcrOutputText(vPage.text);
        const reported = typeof vPage.confidence === 'number' ? vPage.confidence : 60;
        const conf = Math.max(0, Math.min(VISION_CONFIDENCE_CEILING, reported));
        const uncertain = (vPage.uncertainSpans ?? []).slice();
        for (const sp of detectMathUncertainty(cleaned)) {
          if (!uncertain.some((u) => u.text === sp.text)) uncertain.push(sp);
        }
        const modelLabel = prefetchedVision.modelUsed || prefetchedVision.provider || 'gemini';
        warnings.push(...(vPage.warnings ?? []));
        warnings.push(
          `Page structure, maths and tables were reconstructed by Gemini Vision (${modelLabel}). It is not independently verified; check it against the original.`
        );
        return {
          text: cleaned,
          confidence: conf,
          warnings,
          preprocessed: basePrep,
          orientationCorrectedDeg: 0,
          pageWidth: basePrep?.pageSpaceWidth ?? basePrep?.width,
          pageHeight: basePrep?.pageSpaceHeight ?? basePrep?.height,
          pageRotationDeg: basePrep?.totalRotationDeg ?? 0,
          ocrToPageTransform: tx,
          psmUsed: 'GEMINI_VISION_STRUCTURED',
          passesRun: 1,
          ocrEngineUsed: 'gemini_vision',
          visionFallbackUsed: false,
          uncertainSpans: mapUncertainSpans(uncertain, visionTx),
          wordBoxes: [],
          lineBoxes: [],
          coordinateGranularity: vPage.blocks.some((b) => b.bbox) ? 'block' : 'none',
          perspectiveCorrected: basePrep?.perspectiveCorrected,
          suryaBlocks: mapSuryaBlocksToPage(vPage.blocks, visionTx),
          suryaEquations: visionTx
            ? vPage.equations?.map((f) => ({
                ...f,
                bbox: f.bbox ? mapOcrBoxToPageSpace(f.bbox, visionTx) : undefined,
              }))
            : vPage.equations,
          suryaTables: visionTx
            ? vPage.tables?.map((t) => ({
                ...t,
                bbox: t.bbox ? mapOcrBoxToPageSpace(t.bbox, visionTx) : undefined,
              }))
            : vPage.tables,
          engineRoutingReason: 'Gemini Vision structured reconstruction (primary).',
        };
      }
      if (!prefetchedVision.ok || !vPage) {
        // Not structured or failed. Never silent: record why, then continue with local engines.
        if (prefetchedVision.error) {
          tier0VisionError = prefetchedVision.error;
          warnings.push(
            `Gemini Vision could not read this page (${prefetchedVision.error}); using local OCR instead.`
          );
        }
      }
    }
  }

  // Upgrade lightweight page-space prep into full upscaled/thresholded OCR prep before local Surya/Tesseract runs.
  if (!input.skipPreprocessing && basePrep?.isPageSpaceOnly && (input.bytes || input.imageDataUrl)) {
    try {
      basePrep = await preprocessImageForOcr({
        bytes: input.bytes,
        imageDataUrl: input.imageDataUrl,
        mimeType: input.mimeType,
      });
      primarySource = toWorkerSource(basePrep);
    } catch (err) {
      if ((err as { name?: string })?.name === 'AbortError') throw err;
    }
  }

  if (routingPlan.trySuryaFirst) {
    const suryaImageDataUrl =
      basePrep?.ocrDataUrl ??
      input.imageDataUrl ??
      (input.bytes ? uint8ToBase64DataUrl(input.bytes, input.mimeType || 'image/png') : '');
    const suryaMime = suryaImageDataUrl.startsWith('data:image/jpeg')
      ? 'image/jpeg'
      : suryaImageDataUrl.startsWith('data:image/webp')
        ? 'image/webp'
        : 'image/png';
    if (suryaImageDataUrl) {
      input.onOcrProgress?.(20, 'Running Surya layout & equation recognition');
      const suryaRunner = input.suryaRunner ?? defaultBrowserSuryaRunner;
      try {
        const sRes = await suryaRunner({
          imageBase64: suryaImageDataUrl,
          mimeType: suryaMime,
          pageNumber: input.pageNumber,
          languages: activeTessLang.includes('yor') ? ['en', 'yo'] : ['en'],
          signal: input.signal,
        });
        const suryaPage = sRes.page ?? sRes.pages?.[0];
        if (sRes.ok && suryaPage && suryaPage.text.trim().length > 0) {
          const cleanedSurya = cleanOcrOutputText(suryaPage.text);
          const suryaScore = scoreOcrCandidate(cleanedSurya, suryaPage.confidence);
          if (suryaPage.confidence >= 55 && suryaScore.alnumChars >= 8) {
            const tx = basePrep?.ocrToPageTransform;
            suryaBlocks = mapSuryaBlocksToPage(suryaPage.blocks, tx);
            suryaEquations = tx
              ? suryaPage.equations?.map((f) => ({
                  ...f,
                  bbox: f.bbox ? mapOcrBoxToPageSpace(f.bbox, tx) : undefined,
                }))
              : suryaPage.equations;
            suryaTables = tx
              ? suryaPage.tables?.map((t) => ({
                  ...t,
                  bbox: t.bbox ? mapOcrBoxToPageSpace(t.bbox, tx) : undefined,
                }))
              : suryaPage.tables;
            const uncertain = (suryaPage.uncertainSpans ?? []).slice();
            for (const sp of detectMathUncertainty(cleanedSurya)) {
              if (!uncertain.some((u) => u.text === sp.text)) uncertain.push(sp);
            }
            if (suryaPage.warnings.length > 0) warnings.push(...suryaPage.warnings);

            // If hybrid mode requested or Surya confidence is modest (< 74%), cross-verify with Tesseract
            const needTesseractCrossCheck =
              input.engineMode === 'hybrid' || suryaPage.confidence < 74;

            if (!needTesseractCrossCheck) {
              return {
                text: cleanedSurya,
                confidence: suryaPage.confidence,
                warnings,
                preprocessed: basePrep,
                orientationCorrectedDeg: 0,
                pageWidth: basePrep?.pageSpaceWidth ?? basePrep?.width,
                pageHeight: basePrep?.pageSpaceHeight ?? basePrep?.height,
                pageRotationDeg: basePrep?.totalRotationDeg ?? 0,
                ocrToPageTransform: tx,
                psmUsed: 'SURYA_LAYOUT_OCR',
                passesRun: 1,
                ocrEngineUsed: 'surya',
                visionFallbackUsed: false,
                uncertainSpans: mapUncertainSpans(uncertain, tx),
                wordBoxes: mapOcrWordBoxes(suryaPage.wordBoxes, tx),
                lineBoxes: mapOcrLineBoxes(suryaPage.lineBoxes, tx),
                coordinateGranularity:
                  suryaPage.coordinateGranularity ??
                  (suryaPage.wordBoxes.length > 0
                    ? 'word'
                    : suryaPage.lineBoxes.length > 0
                      ? 'line'
                      : suryaPage.blocks.some((b) => b.bbox)
                        ? 'block'
                        : 'none'),
                perspectiveCorrected: basePrep?.perspectiveCorrected,
                suryaBlocks,
                suryaEquations,
                suryaTables,
                engineRoutingReason: routingPlan.reason,
              };
            }

            // Hybrid Surya + Tesseract cross-check
            const tessCross = await runPooledRecognition({
              source: primarySource,
              psm: PSM.AUTO,
              lang: activeTessLang,
              signal: input.signal,
              timeoutMs,
            });
            const tessScore = scoreOcrCandidate(tessCross.text, tessCross.confidence);
            const preferSurya = suryaScore.score >= tessScore.score - 4;
            const activeWords = mapOcrWordBoxes(
              preferSurya ? suryaPage.wordBoxes : tessCross.wordBoxes,
              tx
            );
            const activeLines = mapOcrLineBoxes(
              preferSurya ? suryaPage.lineBoxes : tessCross.lineBoxes,
              tx
            );
            return {
              text: preferSurya ? cleanedSurya : tessCross.text,
              confidence: Math.round((suryaPage.confidence + tessCross.confidence) / 2),
              warnings,
              preprocessed: basePrep,
              orientationCorrectedDeg: 0,
              pageWidth: basePrep?.pageSpaceWidth ?? basePrep?.width,
              pageHeight: basePrep?.pageSpaceHeight ?? basePrep?.height,
              pageRotationDeg: basePrep?.totalRotationDeg ?? 0,
              ocrToPageTransform: tx,
              psmUsed: preferSurya ? 'SURYA+TESSERACT_HYBRID' : 'TESSERACT+SURYA_HYBRID',
              passesRun: 2,
              ocrEngineUsed: 'hybrid_surya_tesseract',
              visionFallbackUsed: false,
              uncertainSpans: mapUncertainSpans(uncertain, tx),
              wordBoxes: activeWords,
              lineBoxes: activeLines,
              coordinateGranularity:
                preferSurya && suryaPage.coordinateGranularity
                  ? suryaPage.coordinateGranularity
                  : (activeWords?.length ?? 0) > 0
                    ? 'word'
                    : (activeLines?.length ?? 0) > 0
                      ? 'line'
                      : 'none',
              perspectiveCorrected: basePrep?.perspectiveCorrected,
              suryaBlocks,
              suryaEquations,
              suryaTables,
              engineRoutingReason: `${routingPlan.reason} Cross-checked with Tesseract.`,
            };
          }
        } else if (sRes.providerAvailable && sRes.error) {
          warnings.push(`Surya OCR unavailable for this page (${sRes.error}); falling back to Tesseract pool.`);
        } else if (!sRes.ok && (input.engineMode === 'surya' || input.engineMode === 'hybrid')) {
          warnings.push(
            sRes.error
              ? `Surya OCR service unavailable (${sRes.error}); falling back to local Tesseract pool.`
              : 'Surya OCR service unavailable; falling back to local Tesseract pool.'
          );
        }
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError') throw err;
        warnings.push('Surya OCR request failed; falling back to local Tesseract pool.');
      }
    }
  }

  let passesRun = 1;
  let best = await runPooledRecognition({
    source: primarySource,
    psm: PSM.AUTO,
    lang: activeTessLang,
    signal: input.signal,
    timeoutMs,
    onProgress: input.onOcrProgress,
  });
  let bestScore = scoreOcrCandidate(best.text, best.confidence);
  let bestPsm = `PSM.AUTO(${activeTessLang})`;
  let bestOrientation: 0 | 90 | 180 | 270 = 0;
  let activeRecognitionLang = activeTessLang;
  const wordVoteAlternatives: WordVoteAlternative[] = [];
  let wordVoteReplacementCount = 0;

  // Use the dedicated Yoruba model when the initial English pass finds reliable Yoruba orthography.
  if (activeTessLang === 'eng') {
    const autoLang = selectTesseractLanguageParam(best.text);
    if (autoLang === 'yor' && !input.signal?.aborted) {
      try {
        passesRun += 1;
        const yorRes = await runPooledRecognition({
          source: primarySource,
          psm: PSM.AUTO,
          lang: 'yor',
          signal: input.signal,
          timeoutMs,
        });
        const hasYorubaEvidence = selectTesseractLanguageParam(yorRes.text) === 'yor';
        const retainsReadableText =
          yorRes.text.trim().length >= Math.min(8, best.text.trim().length * 0.4);
        if (hasYorubaEvidence && retainsReadableText) {
          best = yorRes;
          bestScore = scoreOcrCandidate(yorRes.text, yorRes.confidence);
          bestPsm = 'PSM.AUTO(yor)';
          activeRecognitionLang = 'yor';
        }
      } catch {
        // Keep base English read if the Yoruba-specific pass errors
      }
    }
  }

  // Pass 2: Try PSM.SINGLE_BLOCK when Pass 1 confidence or density is low
  const needsSecondPass =
    (bestScore.validWords < 22 && countMathLikeLines(best.text) === 0) ||
    best.confidence < 58 ||
    bestScore.score < 56;

  if (needsSecondPass && !input.signal?.aborted) {
    passesRun += 1;
    const pass2 = await runPooledRecognition({
      source: primarySource,
      psm: PSM.SINGLE_BLOCK,
      lang: activeRecognitionLang,
      signal: input.signal,
      timeoutMs,
    });
    const pass2Score = scoreOcrCandidate(pass2.text, pass2.confidence);
    if (pass2.wordBoxes.length > 0 && pass2.lineBoxes.length > 0) {
      wordVoteAlternatives.push({ wordBoxes: pass2.wordBoxes, lineBoxes: pass2.lineBoxes });
    }
    if (pass2Score.score > bestScore.score + 2) {
      wordVoteAlternatives.push({ wordBoxes: best.wordBoxes, lineBoxes: best.lineBoxes });
      best = pass2;
      bestScore = pass2Score;
      bestPsm = `PSM.SINGLE_BLOCK(${activeRecognitionLang})`;
    }
  }

  // Pass 3: confidence-selected local preprocessing candidates. Existing output is retained unless a contender scores higher.
  const prepQuality = basePrep?.qualityMetrics;
  const shouldExplorePreprocessing =
    !input.skipPreprocessing &&
    Boolean(basePrep) &&
    !input.signal?.aborted &&
    (
      (bestScore.validWords < 16 && countMathLikeLines(best.text) === 0) ||
      (bestScore.validWords < 45 && bestScore.score < 48) ||
      bestScore.score < 76 ||
      Boolean(prepQuality?.isUnevenLighting || prepQuality?.hasStrongShadows ||
        prepQuality?.isBlurry || prepQuality?.isLowResolution ||
        prepQuality?.isFadedPrinting || prepQuality?.hasFoldLinesOrCreases)
    );
  if (shouldExplorePreprocessing && basePrep) {
    const candidates: PreprocessingStrategy[] = [];
    if (prepQuality?.isUnevenLighting || prepQuality?.hasStrongShadows || prepQuality?.hasFoldLinesOrCreases) {
      candidates.push('adaptive_wolf');
    }
    if (prepQuality?.isFadedPrinting || (prepQuality?.contrastSpread ?? 255) < 95) {
      candidates.push('adaptive_otsu');
    }
    candidates.push(
      basePrep.strategy === 'soft_sauvola_enhanced' ? 'clean_digital' : 'soft_sauvola_enhanced'
    );
    for (const candidateStrategy of Array.from(new Set(candidates))) {
      if (input.signal?.aborted) break;
      try {
        const candidatePrep = await preprocessImageForOcr({
          bytes: input.bytes,
          imageDataUrl: input.imageDataUrl,
          mimeType: input.mimeType,
          strategyOverride: candidateStrategy,
        });
        if (isOcrInputTooSmall(candidatePrep.width, candidatePrep.height)) continue;
        passesRun += 1;
        const candidate = await runPooledRecognition({
          source: toWorkerSource(candidatePrep),
          psm: PSM.AUTO,
          lang: activeRecognitionLang,
          signal: input.signal,
          timeoutMs,
        });
        const candidateScore = scoreOcrCandidate(candidate.text, candidate.confidence);
        if (candidate.wordBoxes.length > 0 && candidate.lineBoxes.length > 0) {
          wordVoteAlternatives.push({ wordBoxes: candidate.wordBoxes, lineBoxes: candidate.lineBoxes });
        }
        if (candidateScore.score > bestScore.score + 2) {
          wordVoteAlternatives.push({ wordBoxes: best.wordBoxes, lineBoxes: best.lineBoxes });
          best = candidate;
          bestScore = candidateScore;
          basePrep = candidatePrep;
          bestPsm = `PSM.AUTO(${candidateStrategy})`;
        }
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError') throw err;
        // Keep earlier candidate if one local preprocessing strategy errors.
      }
    }
  }

  // Merge aligned word candidates before orientation recovery; all candidates share page coordinates.
  if (wordVoteAlternatives.length > 0 && best.wordBoxes.length > 0 && best.lineBoxes.length > 0) {
    const voted = mergeWordLevelOcrCandidates(
      best.text, best.lineBoxes, best.wordBoxes, wordVoteAlternatives
    );
    best.text = voted.text;
    best.lineBoxes = voted.lineBoxes;
    best.wordBoxes = voted.wordBoxes;
    wordVoteReplacementCount = voted.replacements;
    if (wordVoteReplacementCount > 0) {
      bestScore = scoreOcrCandidate(best.text, best.confidence);
    }
  }

  // Pass 4: Orientation recovery (180 / 90 / 270 deg) when OCR confidence/legibility indicates rotated page
  if (
    !input.skipPreprocessing &&
    ((bestScore.validWords < 10 && countMathLikeLines(best.text) === 0) ||
      bestScore.score < 42 ||
      (best.confidence > 0 && best.confidence < 52) ||
      (best.confidence > 0 && best.confidence < 64 && bestScore.validWords < 28)) &&
    !input.signal?.aborted
  ) {
    for (const turns of [2, 3, 1] as const) {
      if (input.signal?.aborted) break;
      try {
        const rotPrep = await preprocessImageForOcr({
          bytes: input.bytes,
          imageDataUrl: input.imageDataUrl,
          mimeType: input.mimeType,
          quarterTurns: turns,
        });
        if (isOcrInputTooSmall(rotPrep.width, rotPrep.height)) continue;
        passesRun += 1;
        const rotRes = await runPooledRecognition({
          source: toWorkerSource(rotPrep),
          psm: PSM.AUTO,
          lang: activeRecognitionLang,
          signal: input.signal,
          timeoutMs,
        });
        const rotScore = scoreOcrCandidate(rotRes.text, rotRes.confidence);
        if (
          rotScore.score > bestScore.score + 10 ||
          (rotScore.validWords >= bestScore.validWords + 4 && rotScore.score > bestScore.score + 5)
        ) {
          best = rotRes;
          bestScore = rotScore;
          basePrep = rotPrep;
          bestOrientation = (turns * 90) as 90 | 180 | 270;
          bestPsm = `PSM.AUTO(rot${bestOrientation})`;
          if (rotScore.validWords >= 18 && rotRes.confidence >= 68) break;
        }
      } catch {
        // Continue testing remaining orientations
      }
    }
  }

  // Pass 5: Zoom and re-read only the lowest-confidence OCR lines with local Tesseract SINGLE_LINE.
  // Crop coordinates remain in OCR space and are mapped back to the same page frame before merge.
  let refinedLineCount = 0;
  if (!input.skipPreprocessing && basePrep?.ocrGray && best.lineBoxes.length > 0 && !input.signal?.aborted) {
    const pageW = basePrep.width;
    const pageH = basePrep.height;
    const targets = [...best.lineBoxes]
      .filter((line) =>
        line.confidence > 0 && line.confidence < 58 &&
        line.x1 - line.x0 >= 8 && line.y1 - line.y0 >= 8
      )
      .sort((a, b) => a.confidence - b.confidence)
      .slice(0, 3);

    for (const line of targets) {
      if (input.signal?.aborted) break;
      const lineHeight = Math.max(8, line.y1 - line.y0);
      const padX = Math.max(8, Math.round(lineHeight * 0.7));
      const padY = Math.max(4, Math.round(lineHeight * 0.35));
      const left = Math.max(0, Math.floor(line.x0 - padX));
      const top = Math.max(0, Math.floor(line.y0 - padY));
      const right = Math.min(pageW, Math.ceil(line.x1 + padX));
      const bottom = Math.min(pageH, Math.ceil(line.y1 + padY));
      const cropW = right - left;
      const cropH = bottom - top;
      // The 8px guard is checked before crop encoding and again by runPooledRecognition.
      if (isOcrInputTooSmall(cropW, cropH)) continue;
      const crop = cropGrayscale(basePrep.ocrGray, pageW, pageH, {
        left, top, width: cropW, height: cropH,
      });
      const scale = Math.min(3, Math.max(1.5, 42 / Math.max(8, crop.height)));
      const zoom = resizeGrayscaleBilinear(
        crop.gray, crop.width, crop.height,
        Math.max(8, Math.round(crop.width * scale)),
        Math.max(8, Math.round(crop.height * scale))
      );
      if (isOcrInputTooSmall(zoom.width, zoom.height)) continue;
      try {
        const encoded = await encodeGrayToPngDataUrl(zoom.gray, zoom.width, zoom.height);
        const numericOnly = /^[\s\d.,:;/%()+\-=×÷<>^_]+$/u.test(line.text);
        const retry = await runPooledRecognition({
          source: encoded.dataUrl,
          psm: PSM.SINGLE_LINE,
          lang: activeRecognitionLang,
          signal: input.signal,
          timeoutMs,
          charWhitelist: numericOnly ? '0123456789.,:;/%()+-=<>^_×÷' : undefined,
        });
        const candidateText = retry.text.trim();
        if (!candidateText) continue;
        const oldScore = scoreOcrCandidate(line.text, line.confidence);
        const retryScore = scoreOcrCandidate(candidateText, retry.confidence);
        if (retryScore.score <= oldScore.score + 2 && retry.confidence < line.confidence + 8) continue;

        const textAt = best.text.indexOf(line.text);
        if (textAt >= 0) {
          best.text = best.text.slice(0, textAt) + candidateText + best.text.slice(textAt + line.text.length);
        }
        const targetIndex = best.lineBoxes.indexOf(line);
        if (targetIndex >= 0) {
          best.lineBoxes[targetIndex] = { ...line, text: candidateText, confidence: retry.confidence };
        }
        const nearLine = (word: OcrWordBox) =>
          word.lineY1 >= line.y0 - padY && word.lineY0 <= line.y1 + padY &&
          word.x1 >= line.x0 - padX && word.x0 <= line.x1 + padX;
        const retainedWords = best.wordBoxes.filter((word) => !nearLine(word));
        const scaledWords = retry.wordBoxes.map((word) => ({
          ...word,
          x0: left + word.x0 / scale,
          y0: top + word.y0 / scale,
          x1: left + word.x1 / scale,
          y1: top + word.y1 / scale,
          lineY0: top + word.lineY0 / scale,
          lineY1: top + word.lineY1 / scale,
        }));
        best.wordBoxes = [...retainedWords, ...scaledWords];
        refinedLineCount += 1;
      } catch (err) {
        if ((err as { name?: string })?.name === 'AbortError') throw err;
        // Leave the original line and all of its geometry intact if the retry fails.
      }
    }
    if (refinedLineCount > 0) {
      bestScore = scoreOcrCandidate(best.text, best.confidence);
      warnings.push(`Locally re-read ${refinedLineCount} low-confidence line(s) at higher resolution.`);
    }
  }

  // Pass 6: Optional Hybrid Vision OCR Fallback for difficult / low-confidence / uncertain pages
  let ocrEngineUsed: OcrExecutionResult['ocrEngineUsed'] = 'tesseract';
  let visionFallbackUsed = false;
  let visionFallbackError: string | undefined = tier0VisionError;
  let uncertainSpans = best.uncertainSpans.slice();

  const visionMode = input.visionFallback ?? 'auto';
  const lowConfidence = best.confidence > 0 && best.confidence < 68;
  const sparseRecovery = bestScore.validWords < 12 && countMathLikeLines(best.text) === 0;
  const highNoise = bestScore.noiseRatio > 0.14;
  const multiUncertain = uncertainSpans.length >= 3;

  // The server already verified (via a real image request) that Vision cannot process images:
  // do not burn a doomed request per page, and say so instead of staying silent.
  const visionKnownDown = Boolean(
    !input.visionOcrRunner && capabilities?.vision && !capabilities.vision.available
  );
  if (visionKnownDown && visionMode === 'always') {
    const why = capabilities?.vision?.error ?? 'provider not available';
    visionFallbackError = visionFallbackError ?? why;
    warnings.push(`Gemini Vision is not available (${why}); this page was read with local OCR only.`);
  }

  const shouldTryVision =
    !input.signal?.aborted &&
    visionMode !== 'off' &&
    !visionKnownDown &&
    (visionMode === 'always' || lowConfidence || sparseRecovery || highNoise || multiUncertain);

  if (shouldTryVision) {
    const fallbackReason =
      visionMode === 'always'
        ? 'explicit_vision_mode'
        : sparseRecovery
          ? 'sparse_local_ocr'
          : highNoise
            ? 'high_symbol_noise'
            : multiUncertain
              ? 'multiple_uncertain_spans'
              : `low_confidence_${best.confidence}`;

    const visionImageDataUrl =
      basePrep?.originalPreviewDataUrl ??
      basePrep?.ocrDataUrl ??
      input.imageDataUrl ??
      (input.bytes ? uint8ToBase64DataUrl(input.bytes, input.mimeType || 'image/png') : '');
    const visionMime = visionImageDataUrl.startsWith('data:image/jpeg')
      ? 'image/jpeg'
      : visionImageDataUrl.startsWith('data:image/webp')
        ? 'image/webp'
        : 'image/png';

    const runner = input.visionOcrRunner ?? defaultBrowserVisionOcrRunner;
    if (visionImageDataUrl) {
      // Reuse the Tier 0 result when Gemini was already asked, to avoid a duplicate paid call.
      const vRes =
        prefetchedVision ??
        (await runner({
          imageBase64: visionImageDataUrl,
          mimeType: visionMime,
          pageNumber: input.pageNumber,
          reason: fallbackReason,
          signal: input.signal,
        }));

      if (vRes.ok && vRes.text && vRes.text.trim().length > 0) {
        const cleanedVision = cleanOcrOutputText(vRes.text);
        const reportedConf =
          typeof vRes.confidenceEstimate === 'number' ? vRes.confidenceEstimate : best.confidence;
        const visionConf = Math.max(0, Math.min(VISION_CONFIDENCE_CEILING, reportedConf));
        const visionScore = scoreOcrCandidate(cleanedVision, visionConf);
        visionFallbackUsed = true;

        if (visionMode === 'always' || visionScore.score >= bestScore.score - 2) {
          best = {
            text: cleanedVision,
            confidence: visionConf,
            uncertainSpans: vRes.uncertainSpans ?? [],
            wordBoxes: best.wordBoxes,
            lineBoxes: best.lineBoxes,
          };
          bestScore = visionScore;
          uncertainSpans = vRes.uncertainSpans ?? [];
          ocrEngineUsed = bestScore.alnumChars > 0 ? 'hybrid_tesseract_vision' : 'vision';
          warnings.push(
            `Text for this page was read by Vision OCR (${vRes.modelUsed || vRes.provider || 'vision'}). It is not independently verified; check it against the original.`
          );
        }
      } else if (vRes.providerAvailable && vRes.error) {
        visionFallbackError = vRes.error;
        if (!tier0VisionError) {
          warnings.push(`Vision OCR fallback could not improve this page: ${vRes.error}`);
        }
      } else if (visionMode === 'always' && vRes.error) {
        visionFallbackError = vRes.error;
      }
    }
  }

  {
    const known = new Set(uncertainSpans.map((u) => u.text));
    for (const span of detectMathUncertainty(best.text)) {
      if (!known.has(span.text)) uncertainSpans.push(span);
    }
  }

  if (best.confidence > 0 && best.confidence < 65) {
    warnings.push(
      `Low OCR confidence (${best.confidence}%). Image may be blurry, creased, or skewed.`
    );
  }
  if (bestScore.alnumChars < 15) {
    warnings.push('OCR extracted minimal readable text from this page.');
  }
  if (wordVoteReplacementCount > 0) {
    warnings.push(`Confidence voting selected ${wordVoteReplacementCount} higher-confidence word(s) across local Tesseract passes.`);
  }
  if (uncertainSpans.length > 0) {
    warnings.push(
      `${uncertainSpans.length} uncertain word/line span(s) flagged for reviewer verification.`
    );
  }
  if (basePrep?.qualityMetrics.isBlurry) {
    warnings.push('Low sharpness / blur detected in source image.');
  }
  if (basePrep?.qualityMetrics.isLowResolution) {
    warnings.push(
      `Low source resolution (${basePrep.originalWidth}x${basePrep.originalHeight}); upscaled for OCR.`
    );
  }

  const finalTx = basePrep?.ocrToPageTransform;
  const pageWordBoxes = mapOcrWordBoxes(best.wordBoxes, finalTx);
  const pageLineBoxes = mapOcrLineBoxes(best.lineBoxes, finalTx);
  const pageUncertainSpans = mapUncertainSpans(uncertainSpans, finalTx);

  return {
    text: best.text,
    confidence: best.confidence,
    warnings,
    preprocessed: basePrep,
    orientationCorrectedDeg: bestOrientation,
    pageWidth: basePrep?.pageSpaceWidth ?? basePrep?.width,
    pageHeight: basePrep?.pageSpaceHeight ?? basePrep?.height,
    pageRotationDeg: basePrep?.totalRotationDeg ?? bestOrientation,
    ocrToPageTransform: finalTx,
    psmUsed: bestPsm,
    passesRun,
    ocrEngineUsed,
    visionFallbackUsed,
    visionFallbackError,
    uncertainSpans: pageUncertainSpans,
    wordBoxes: pageWordBoxes,
    lineBoxes: pageLineBoxes,
    coordinateGranularity:
      (pageWordBoxes?.length ?? 0) > 0
        ? 'word'
        : (pageLineBoxes?.length ?? 0) > 0
          ? 'line'
          : 'none',
    perspectiveCorrected: basePrep?.perspectiveCorrected,
    suryaBlocks,
    suryaEquations,
    suryaTables,
    engineRoutingReason: routingPlan.reason,
  };
}
