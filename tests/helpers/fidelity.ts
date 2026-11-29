/**
 * Replica-fidelity metrics. Pure functions, no scanner imports, no I/O.
 *
 * All boxes are { x, y, width, height } in the SAME pixel space. Callers must
 * scale scanner output into the truth page's space before calling (the scanner
 * reports boxes in an upscaled page space; see tests/replicaFidelity.test.ts).
 */
import { computeCerAndWer, normalizeOcrComparisonText } from '../../src/services/intelligence/ocrBenchmark.ts';

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface TextBlockLike {
  id: string;
  text: string;
  bbox: Box;
}

/* ---------------------------------- text ---------------------------------- */

export interface TextAccuracy {
  cer: number;
  wer: number;
  refCharCount: number;
  refWordCount: number;
}

/** Character and word error rate of a hypothesis against a reference. */
export function textAccuracy(ref: string, hyp: string): TextAccuracy {
  const m = computeCerAndWer(ref, hyp);
  return { cer: m.cer, wer: m.wer, refCharCount: m.refCharCount, refWordCount: m.refWordCount };
}

/** 0..1 similarity of two strings: 1 - editDistance / longerLength. Case-insensitive. */
export function textSimilarity(a: string, b: string): number {
  const na = normalizeOcrComparisonText(a);
  const nb = normalizeOcrComparisonText(b);
  if (!na && !nb) return 1;
  if (!na || !nb) return 0;
  const m = computeCerAndWer(na, nb);
  const longer = Math.max(Array.from(na).length, Array.from(nb).length);
  return Math.max(0, 1 - m.charEditDistance / longer);
}

/* ------------------------------ block matching ----------------------------- */

export interface BlockMatch {
  expectedIndex: number;
  actualIndex: number;
  similarity: number;
}

/**
 * One-to-one greedy matching: the most similar (expected, actual) pair is taken
 * first. Pairs below `minSimilarity` are not matched.
 */
export function matchBlocks(
  expected: Array<{ text: string }>,
  actual: Array<{ text: string }>,
  minSimilarity = 0.5
): BlockMatch[] {
  const pairs: BlockMatch[] = [];
  for (let i = 0; i < expected.length; i += 1) {
    for (let j = 0; j < actual.length; j += 1) {
      const similarity = textSimilarity(expected[i].text, actual[j].text);
      if (similarity >= minSimilarity) pairs.push({ expectedIndex: i, actualIndex: j, similarity });
    }
  }
  pairs.sort((p, q) => q.similarity - p.similarity);
  const usedE = new Set<number>();
  const usedA = new Set<number>();
  const out: BlockMatch[] = [];
  for (const p of pairs) {
    if (usedE.has(p.expectedIndex) || usedA.has(p.actualIndex)) continue;
    usedE.add(p.expectedIndex);
    usedA.add(p.actualIndex);
    out.push(p);
  }
  return out.sort((p, q) => p.expectedIndex - q.expectedIndex);
}

/* ----------------------------- position accuracy ---------------------------- */

export interface BlockPositionError {
  expectedCount: number;
  matchedCount: number;
  /** Mean |horizontal offset| of block centres, as % of page width (matched blocks only). */
  meanDxPct: number;
  /** Mean |vertical offset| of block centres, as % of page height (matched blocks only). */
  meanDyPct: number;
  /** Share (0..1) of ALL expected blocks matched and within the tolerance on both axes. */
  withinTolShare: number;
}

export const POSITION_TOLERANCE_PCT = 1.5;

/**
 * Matches each expected block to an actual block by text similarity, then
 * compares box centres. Centres (not left edges) are used so that padding
 * around the ink does not count as misplacement. Unmatched expected blocks
 * count as misses in `withinTolShare` but are excluded from the mean offsets.
 */
export function blockPositionError(
  expectedBlocks: TextBlockLike[],
  actualBlocks: Array<{ text: string; bbox: Box }>,
  pageW: number,
  pageH: number,
  tolerancePct = POSITION_TOLERANCE_PCT
): BlockPositionError {
  const matches = matchBlocks(expectedBlocks, actualBlocks);
  let sumDx = 0;
  let sumDy = 0;
  let within = 0;
  for (const m of matches) {
    const e = expectedBlocks[m.expectedIndex].bbox;
    const a = actualBlocks[m.actualIndex].bbox;
    const dx = (Math.abs(e.x + e.width / 2 - (a.x + a.width / 2)) / pageW) * 100;
    const dy = (Math.abs(e.y + e.height / 2 - (a.y + a.height / 2)) / pageH) * 100;
    sumDx += dx;
    sumDy += dy;
    if (dx <= tolerancePct && dy <= tolerancePct) within += 1;
  }
  const n = matches.length;
  return {
    expectedCount: expectedBlocks.length,
    matchedCount: n,
    meanDxPct: n ? sumDx / n : 0,
    meanDyPct: n ? sumDy / n : 0,
    withinTolShare: expectedBlocks.length ? within / expectedBlocks.length : 1,
  };
}

/* ------------------------------- reading order ------------------------------ */

/**
 * Order score 0..1: longest common subsequence of the two id sequences divided
 * by the number of expected ids. Expected ids missing from `actualOrder` lower
 * the score; extra ids in `actualOrder` are ignored.
 */
export function readingOrderScore(expectedOrder: string[], actualOrder: string[]): number {
  if (expectedOrder.length === 0) return 1;
  const m = expectedOrder.length;
  const n = actualOrder.length;
  if (n === 0) return 0;
  let prev = new Int32Array(n + 1);
  for (let i = 1; i <= m; i += 1) {
    const cur = new Int32Array(n + 1);
    for (let j = 1; j <= n; j += 1) {
      cur[j] = expectedOrder[i - 1] === actualOrder[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
    }
    prev = cur;
  }
  return prev[n] / m;
}

/* ---------------------------------- figures --------------------------------- */

export interface FigureMatch {
  expectedCount: number;
  actualCount: number;
  hits: number;
  precision: number;
  recall: number;
  /** Mean over expected boxes of the IoU with its assigned actual box (0 if none). */
  meanIoU: number;
}

export const FIGURE_HIT_IOU = 0.6;

export function iou(a: Box, b: Box): number {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.height, b.y + b.height);
  const inter = Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
  const union = a.width * a.height + b.width * b.height - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * One-to-one greedy assignment by descending IoU. A hit is IoU >= hitIoU.
 * With nothing expected and nothing found, all three scores are 1.
 */
export function figureMatch(expectedBoxes: Box[], actualBoxes: Box[], hitIoU = FIGURE_HIT_IOU): FigureMatch {
  const pairs: Array<{ e: number; a: number; v: number }> = [];
  for (let e = 0; e < expectedBoxes.length; e += 1) {
    for (let a = 0; a < actualBoxes.length; a += 1) {
      const v = iou(expectedBoxes[e], actualBoxes[a]);
      if (v > 0) pairs.push({ e, a, v });
    }
  }
  pairs.sort((p, q) => q.v - p.v);
  const usedE = new Set<number>();
  const usedA = new Set<number>();
  let hits = 0;
  let iouSum = 0;
  for (const p of pairs) {
    if (usedE.has(p.e) || usedA.has(p.a)) continue;
    usedE.add(p.e);
    usedA.add(p.a);
    iouSum += p.v;
    if (p.v >= hitIoU) hits += 1;
  }
  const ne = expectedBoxes.length;
  const na = actualBoxes.length;
  return {
    expectedCount: ne,
    actualCount: na,
    hits,
    precision: na ? hits / na : ne ? 0 : 1,
    recall: ne ? hits / ne : 1,
    meanIoU: ne ? iouSum / ne : na ? 0 : 1,
  };
}
