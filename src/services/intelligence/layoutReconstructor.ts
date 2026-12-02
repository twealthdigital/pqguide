import { sanitizePlainText, sanitizeSingleLine } from '../../core/security';
import type {
  CoordinateGranularity,
  ExtractedDiagramAsset,
  ExtractedFormula,
  ExtractedPageContent,
  ExtractedTable,
  PageShapeElement,
  ReconstructedBlock,
  ReconstructedTextSpan,
  UncertainSpan,
} from '../../core/types';
import { enrichExtractedTable } from './advancedTableExtractor';
import { convertRawEquationToLatex, injectInlineLatexIntoText } from './mathFormulaEngine';
import type { OcrLineBox, OcrWordBox } from './ocrEngine';
import { extractTablesFromText } from './structuredParser';

export interface PdfPlacedTokenInput {
  str: string;
  x: number;
  y: number;
  w: number;
  h: number;
  bold?: boolean;
  italic?: boolean;
  fontFamilyHint?: string;
  color?: string;
}

export interface ReconstructPageBlocksInput {
  pageNumber: number;
  text: string;
  tables: ExtractedTable[];
  formulas: ExtractedFormula[];
  diagrams: ExtractedDiagramAsset[];
  lineBoxes?: OcrLineBox[];
  wordBoxes?: OcrWordBox[];
  pdfPlacedTokens?: PdfPlacedTokenInput[];
  pdfPageWidth?: number;
  pdfPageHeight?: number;
  pageWidth?: number;
  pageHeight?: number;
  headerLines?: string[];
  footerLines?: string[];
  uncertainSpans?: UncertainSpan[];
  shapes?: PageShapeElement[];
  coordinateGranularity?: CoordinateGranularity;
}

interface SpatialTextLine {
  text: string;
  topY: number;
  bottomY: number;
  x0: number;
  x1: number;
  avgH: number;
  confidence?: number;
  cells?: Array<{ text: string; x0: number; x1: number }>;
  columnBand: 'full' | 'left' | 'right';
  bandOrder?: number;
  fontSizeConfidence: 'measured' | 'estimated';
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  fontFamilyHint?: string;
  textColor?: string;
  spans?: ReconstructedTextSpan[];
}

function isInlineFigure(d: ExtractedDiagramAsset): boolean {
  return !d.id.startsWith('scan-sheet') && !d.id.startsWith('pdf-diag-');
}

function isLogoAssetKind(kind?: ExtractedDiagramAsset['kind']): boolean {
  return kind === 'logo' || kind === 'seal' || kind === 'icon';
}

function normalizeCmp(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function pointInsideBbox(
  cx: number,
  cy: number,
  bbox: { x: number; y: number; width: number; height: number },
  pad = 6
): boolean {
  return (
    cx >= bbox.x - pad &&
    cx <= bbox.x + bbox.width + pad &&
    cy >= bbox.y - pad &&
    cy <= bbox.y + bbox.height + pad
  );
}

function bboxOverlapRatio(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number }
): number {
  const ix0 = Math.max(a.x, b.x);
  const iy0 = Math.max(a.y, b.y);
  const ix1 = Math.min(a.x + a.width, b.x + b.width);
  const iy1 = Math.min(a.y + a.height, b.y + b.height);
  if (ix1 <= ix0 || iy1 <= iy0) return 0;
  const inter = (ix1 - ix0) * (iy1 - iy0);
  const minArea = Math.max(1, Math.min(a.width * a.height, b.width * b.height));
  return inter / minArea;
}

function detectHeadingLevel(
  line: string,
  avgH?: number,
  medianH?: number,
  isCentered?: boolean
): 1 | 2 | 3 | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 105) return null;
  if (/^---\s*Page\s+\d+/i.test(trimmed)) return null;

  const mdMatch = trimmed.match(/^(#{1,3})\s+(.+)$/);
  if (mdMatch) {
    return mdMatch[1].length === 1 ? 1 : mdMatch[1].length === 2 ? 2 : 3;
  }

  // Question / subquestion stems are never headings
  if (
    /^((?:Q(?:uestion)?\s*)?\d+[.)])\s+/i.test(trimmed) ||
    /^(\([a-z0-9]{1,4}\)|[A-Ea-e][.)])\s+/.test(trimmed)
  ) {
    return null;
  }

  if (/^(?:UNIVERSITY|COLLEGE|POLYTECHNIC|INSTITUTE|EXAMINATION)\b/i.test(trimmed) && trimmed.length <= 85) {
    return 1;
  }
  if (
    /^(?:SECTION|PART|CHAPTER|MODULE|UNIT)\s+[A-Z0-9IVX]+\b/i.test(trimmed) &&
    (trimmed === trimmed.toUpperCase() || !/[.?!]$/.test(trimmed))
  ) {
    return 2;
  }
  if (/^(?:FIRST|SECOND|THIRD)\s+SEMESTER\b/i.test(trimmed) || /^(?:FACULTY|DEPARTMENT)\s+OF\b/i.test(trimmed)) {
    return 2;
  }
  if (
    /^(?:INSTRUCTIONS?|NOTE|TIME ALLOWED|DATE|DURATION)\s*:/i.test(trimmed) &&
    trimmed.length <= 95 &&
    !/[.?!]\s+[A-Za-z]/.test(trimmed)
  ) {
    return 3;
  }

  if (avgH && medianH && medianH > 0) {
    if (avgH >= medianH * 1.32 && trimmed.length <= 85 && !/[.?!]$/.test(trimmed)) {
      return 1;
    }
    if (avgH >= medianH * 1.15 && trimmed.length <= 85 && !/[.?!]$/.test(trimmed)) {
      return 2;
    }
  }

  if (
    trimmed.length >= 4 &&
    trimmed.length <= 75 &&
    trimmed === trimmed.toUpperCase() &&
    /[A-Z]{3,}/.test(trimmed) &&
    !/[=.]$/.test(trimmed) &&
    !/\|/.test(trimmed)
  ) {
    return isCentered ? 1 : 2;
  }

  return null;
}

function isStandaloneEquationLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 140) return false;
  if (/^\$\$[\s\S]+\$\$$/.test(trimmed)) return true;
  if (/^\$[^$\n]+\$$/.test(trimmed)) return true;
  if (/^\[\[.+,.+\]\]$/.test(trimmed)) return true;
  if (
    /^(?:Q(?:uestion)?\s*\d+[.)]|\([a-z0-9]+\)|[A-Ea-e][.)])/i.test(trimmed) ||
    /^(?:table|figure|fig\.?|section|part|question)\b/i.test(trimmed)
  ) {
    return false;
  }
  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length > 9) return false;
  const hasMathOp = /[=<>≤≥≠≈∑∫√∂∇]/.test(trimmed) || /\b(?:sqrt|sin|cos|tan|log|ln|lim)\s*\(/i.test(trimmed);
  if (!hasMathOp) return false;
  // Reject prose labels like "Course Code: CSC 201" or "Time: 2 hours"
  if (/^[A-Za-z\s]+:\s*/.test(trimmed)) return false;
  // Require mostly compact symbolic tokens rather than long English words
  const longAlphaWords = words.filter((w) => /^[A-Za-z]{5,}$/.test(w) && !/^(?:where|given|hence|prove|solve|sqrt|limit|theta|alpha|gamma|delta|omega)$/i.test(w));
  return longAlphaWords.length <= 2;
}

function matchExistingTable(
  candidateHeaders: string[],
  candidateRowCount: number,
  pool: ExtractedTable[],
  usedIds: Set<string>
): ExtractedTable | undefined {
  const normCandidate = candidateHeaders.map(normalizeCmp).join('|');
  for (const tbl of pool) {
    if (usedIds.has(tbl.id)) continue;
    const normTbl = tbl.headers.map(normalizeCmp).join('|');
    if (normTbl === normCandidate && Math.abs(tbl.rows.length - candidateRowCount) <= 1) {
      usedIds.add(tbl.id);
      return tbl;
    }
  }
  return undefined;
}

function parsePipeOrTabRow(rawLine: string): { kind: 'pipe' | 'tab' | null; cells: string[] } {
  const trimmed = rawLine.trim();
  if (!trimmed) return { kind: null, cells: [] };
  if (/^[+|┌┐└┘├┤┬┴┼─═\-_=.\s]+$/.test(trimmed) && /[-─═_|+]/.test(trimmed)) {
    return { kind: null, cells: [] };
  }
  const normalizedPipes = trimmed.replace(/[│┃]/g, '|');
  if (normalizedPipes.includes('|')) {
    const rawCells = normalizedPipes
      .replace(/^\|/, '')
      .replace(/\|$/, '')
      .split('|')
      .map((c) => c.trim());
    if (
      (normalizedPipes.startsWith('|') && normalizedPipes.includes('|', 1) && rawCells.length >= 2) ||
      rawCells.length >= 3
    ) {
      return { kind: 'pipe', cells: rawCells };
    }
  }
  if (trimmed.includes('\t')) {
    const tabCells = trimmed.split('\t').map((c) => c.trim());
    if (tabCells.length >= 2) {
      return { kind: 'tab', cells: tabCells };
    }
  }
  return { kind: null, cells: [] };
}

function isDividerCells(cells: string[]): boolean {
  return cells.length > 0 && cells.every((c) => /^:?-{2,}:?$/.test(c.trim()));
}

function buildLinesFromPdfTokens(
  tokens: PdfPlacedTokenInput[],
  pageWidth: number,
  pageHeight: number
): { lines: SpatialTextLine[]; isTwoColumn: boolean } {
  if (tokens.length === 0) return { lines: [], isTwoColumn: false };

  const midX = pageWidth * 0.5;
  const gutterHalf = Math.max(12, pageWidth * 0.035);
  const qPrefixRe = /^((?:Q(?:uestion)?\s*)?\d+[.)]|\([a-z0-9]{1,3}\)|[A-D][.)])\s+[A-Za-z0-9]/i;

  const sortedTokens = tokens.slice().sort((a, b) => {
    if (Math.abs(a.y - b.y) > 4.2) return b.y - a.y;
    return a.x - b.x;
  });
  const baseRows: PdfPlacedTokenInput[][] = [];
  for (const tok of sortedTokens) {
    const cur = baseRows[baseRows.length - 1];
    if (!cur || Math.abs(cur[0].y - tok.y) > 4.2) {
      baseRows.push([tok]);
    } else {
      cur.push(tok);
    }
  }

  type PdfRowTag = {
    y: number;
    side: 'full' | 'left' | 'right' | 'split';
    fullTokens: PdfPlacedTokenInput[];
    leftTokens: PdfPlacedTokenInput[];
    rightTokens: PdfPlacedTokenInput[];
  };

  const taggedRows: PdfRowTag[] = [];
  for (const row of baseRows) {
    row.sort((a, b) => a.x - b.x);
    const avgH = row.reduce((s, t) => s + t.h, 0) / Math.max(1, row.length) || 10;
    const cellGapThresh = Math.max(11, avgH * 1.15);
    const hasCrossing = row.some(
      (t) => t.x < midX - gutterHalf && t.x + t.w > midX + gutterHalf && t.w > gutterHalf * 2.2
    );

    let cellCount = 1;
    let prevEnd = row[0].x + row[0].w;
    for (let i = 1; i < row.length; i += 1) {
      if (row[i].x - prevEnd > cellGapThresh) cellCount += 1;
      prevEnd = Math.max(prevEnd, row[i].x + row[i].w);
    }

    const leftPart: PdfPlacedTokenInput[] = [];
    const rightPart: PdfPlacedTokenInput[] = [];
    const bridgePart: PdfPlacedTokenInput[] = [];
    for (const t of row) {
      const endX = t.x + t.w;
      if (t.x < midX - gutterHalf && endX > midX + gutterHalf) {
        bridgePart.push(t);
      } else if (endX <= midX + gutterHalf * 0.5) {
        leftPart.push(t);
      } else if (t.x >= midX - gutterHalf * 0.5) {
        rightPart.push(t);
      } else {
        bridgePart.push(t);
      }
    }

    const leftText = leftPart.map((t) => t.str.trim()).join(' ').trim();
    const rightText = rightPart.map((t) => t.str.trim()).join(' ').trim();
    const isMcqPair = /^[A-D][.)]\s/i.test(leftText) && /^[A-D][.)]\s/i.test(rightText);
    const isQPair = qPrefixRe.test(leftText) || qPrefixRe.test(rightText);
    const isMultiColTableRow = cellCount >= 3 && !isMcqPair && !isQPair;

    if (hasCrossing || bridgePart.length > 0 || isMultiColTableRow) {
      taggedRows.push({
        y: row[0].y,
        side: 'full',
        fullTokens: row,
        leftTokens: [],
        rightTokens: [],
      });
    } else if (leftPart.length > 0 && rightPart.length > 0) {
      taggedRows.push({
        y: row[0].y,
        side: 'split',
        fullTokens: row,
        leftTokens: leftPart,
        rightTokens: rightPart,
      });
    } else if (leftPart.length > 0) {
      taggedRows.push({
        y: row[0].y,
        side: 'left',
        fullTokens: row,
        leftTokens: leftPart,
        rightTokens: [],
      });
    } else {
      taggedRows.push({
        y: row[0].y,
        side: 'right',
        fullTokens: row,
        leftTokens: [],
        rightTokens: rightPart,
      });
    }
  }

  const assembleStream = (
    streamTokens: PdfPlacedTokenInput[],
    columnBand: 'full' | 'left' | 'right',
    bandOrder = 0
  ): SpatialTextLine[] => {
    if (streamTokens.length === 0) return [];
    const sorted = streamTokens.slice().sort((a, b) => {
      if (Math.abs(a.y - b.y) > 4.2) return b.y - a.y;
      return a.x - b.x;
    });

    const rawLines: PdfPlacedTokenInput[][] = [];
    for (const tok of sorted) {
      const cur = rawLines[rawLines.length - 1];
      if (!cur || Math.abs(cur[0].y - tok.y) > 4.2) {
        rawLines.push([tok]);
      } else {
        cur.push(tok);
      }
    }

    const out: SpatialTextLine[] = [];
    for (const line of rawLines) {
      line.sort((a, b) => a.x - b.x);
      const avgH = line.reduce((s, t) => s + t.h, 0) / line.length || 10;
      const baseBottomY = pageHeight - line[0].y;
      const topY = Math.max(0, baseBottomY - avgH);
      const x0 = line[0].x;
      const x1 = Math.max(...line.map((t) => t.x + t.w));

      const cells: Array<{ text: string; x0: number; x1: number }> = [];
      let curCellText = '';
      let cellX0 = line[0].x;
      let cellX1 = line[0].x + line[0].w;
      let assembled = '';
      let prevEndX: number | null = null;
      const cellGapThresh = Math.max(11, avgH * 1.15);

      const spans: ReconstructedTextSpan[] = [];
      let boldWeight = 0;
      let italicWeight = 0;
      let totalWeight = 0;
      const fontHintCounts = new Map<string, number>();
      const colorCounts = new Map<string, number>();

      for (const tok of line) {
        const cleanedTok = tok.str.trim();
        if (!cleanedTok) continue;
        const wLen = cleanedTok.length;
        totalWeight += wLen;
        if (tok.bold) boldWeight += wLen;
        if (tok.italic) italicWeight += wLen;
        if (tok.fontFamilyHint) {
          fontHintCounts.set(tok.fontFamilyHint, (fontHintCounts.get(tok.fontFamilyHint) ?? 0) + wLen);
        }
        if (tok.color) {
          colorCounts.set(tok.color, (colorCounts.get(tok.color) ?? 0) + wLen);
        }

        const tokSpan: ReconstructedTextSpan = {
          text: tok.str.trimEnd(),
          bold: tok.bold || undefined,
          italic: tok.italic || undefined,
          fontSize: Number(tok.h.toFixed(1)),
          fontSizeConfidence: 'measured',
          fontFamilyHint: tok.fontFamilyHint,
          color: tok.color,
          bbox: {
            x: tok.x,
            y: Math.max(0, pageHeight - tok.y - tok.h),
            width: tok.w,
            height: tok.h,
          },
        };
        const prevSpan = spans[spans.length - 1];
        if (
          prevSpan &&
          Boolean(prevSpan.bold) === Boolean(tokSpan.bold) &&
          Boolean(prevSpan.italic) === Boolean(tokSpan.italic) &&
          prevSpan.color === tokSpan.color &&
          Math.abs((prevSpan.fontSize ?? avgH) - (tokSpan.fontSize ?? avgH)) <= 1.2
        ) {
          prevSpan.text = `${prevSpan.text} ${cleanedTok}`;
          if (prevSpan.bbox && tokSpan.bbox) {
            const x0s = Math.min(prevSpan.bbox.x, tokSpan.bbox.x);
            const y0s = Math.min(prevSpan.bbox.y, tokSpan.bbox.y);
            const x1s = Math.max(prevSpan.bbox.x + prevSpan.bbox.width, tokSpan.bbox.x + tokSpan.bbox.width);
            const y1s = Math.max(prevSpan.bbox.y + prevSpan.bbox.height, tokSpan.bbox.y + tokSpan.bbox.height);
            prevSpan.bbox = { x: x0s, y: y0s, width: x1s - x0s, height: y1s - y0s };
          }
        } else {
          spans.push(tokSpan);
        }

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
        const dominantFont = Array.from(fontHintCounts.entries()).sort((a, b) => b[1] - a[1])[0]?.[0];
        const dominantColor = Array.from(colorCounts.entries()).sort((a, b) => b[1] - a[1])[0]?.[0];
        out.push({
          text: assembled.trimEnd(),
          topY,
          bottomY: baseBottomY,
          x0,
          x1,
          avgH,
          cells,
          columnBand,
          bandOrder,
          fontSizeConfidence: 'measured',
          bold: totalWeight > 0 && boldWeight / totalWeight >= 0.55 ? true : undefined,
          italic: totalWeight > 0 && italicWeight / totalWeight >= 0.55 ? true : undefined,
          fontFamilyHint: dominantFont,
          textColor: dominantColor,
          spans: spans.length > 0 ? spans : undefined,
        });
      }
    }
    return out;
  };

  interface PdfRowRun {
    kind: 'full' | 'band';
    rows: PdfRowTag[];
  }
  const runs: PdfRowRun[] = [];
  for (const r of taggedRows) {
    const k = r.side === 'full' ? 'full' : 'band';
    const prev = runs[runs.length - 1];
    if (prev && prev.kind === k) {
      prev.rows.push(r);
    } else {
      runs.push({ kind: k, rows: [r] });
    }
  }

  let isTwoColumn = false;
  let bandSeq = 0;
  const outLines: SpatialTextLine[] = [];

  for (const run of runs) {
    if (run.kind === 'full') {
      outLines.push(...assembleStream(run.rows.flatMap((r) => r.fullTokens), 'full', bandSeq++));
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
      isTwoColumn = true;
      outLines.push(...assembleStream(leftRows.flatMap((r) => r.leftTokens), 'left', bandSeq++));
      outLines.push(...assembleStream(rightRows.flatMap((r) => r.rightTokens), 'right', bandSeq++));
    } else {
      outLines.push(...assembleStream(run.rows.flatMap((r) => r.fullTokens), 'full', bandSeq++));
    }
  }

  return { lines: outLines, isTwoColumn };
}

function buildLinesFromOcrBoxes(
  lineBoxes: OcrLineBox[],
  wordBoxes: OcrWordBox[] | undefined,
  pageWidth: number
): { lines: SpatialTextLine[]; isTwoColumn: boolean } {
  if (lineBoxes.length === 0) return { lines: [], isTwoColumn: false };

  const heights = lineBoxes.map((l) => Math.max(8, l.y1 - l.y0)).sort((a, b) => a - b);
  const medianH = heights[Math.floor(heights.length * 0.5)] || 16;
  const maxX = Math.max(pageWidth || 0, ...lineBoxes.map((l) => l.x1), 1);

  const midX = maxX * 0.5;
  const gutter = Math.max(14, maxX * 0.03);
  const splitGapMin = Math.max(24, medianH * 1.45);
  const qOrMcqRe = /^((?:Q(?:uestion)?\s*)?\d+[.)]|\([a-z0-9]{1,3}\)|[A-D][.)])\s+[A-Za-z0-9]/i;

  const splitOcrLineAtCenterGutter = (ln: OcrLineBox): OcrLineBox[] => {
    if (!wordBoxes || wordBoxes.length === 0) return [ln];
    if (ln.x1 - ln.x0 < maxX * 0.45) return [ln];
    const midY = (ln.y0 + ln.y1) * 0.5;
    const words = wordBoxes
      .filter((w) => {
        const wMidY = (w.y0 + w.y1) * 0.5;
        return Math.abs(wMidY - midY) <= Math.max(8, medianH * 0.6) && w.x1 >= ln.x0 - 6 && w.x0 <= ln.x1 + 6;
      })
      .sort((a, b) => a.x0 - b.x0);
    if (words.length < 2) return [ln];

    let bestIdx = -1;
    let bestGap = 0;
    for (let wi = 0; wi < words.length - 1; wi += 1) {
      const gap = words[wi + 1].x0 - words[wi].x1;
      const splitMid = (words[wi].x1 + words[wi + 1].x0) * 0.5;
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

    const leftWs = words.slice(0, bestIdx + 1);
    const rightWs = words.slice(bestIdx + 1);
    const leftText = leftWs.map((w) => w.text.trim()).filter(Boolean).join(' ');
    const rightText = rightWs.map((w) => w.text.trim()).filter(Boolean).join(' ');
    if (!leftText || !rightText) return [ln];

    const cellGap = Math.max(18, medianH * 1.15);
    const countCells = (ws: OcrWordBox[]): number => {
      let c = 1;
      for (let k = 0; k < ws.length - 1; k += 1) {
        if (ws[k + 1].x0 - ws[k].x1 > cellGap) c += 1;
      }
      return c;
    };
    const isMcqPair = /^[A-D][.)]\s/i.test(leftText) && /^[A-D][.)]\s/i.test(rightText);
    const isQPair = qOrMcqRe.test(leftText) || qOrMcqRe.test(rightText);
    if (countCells(leftWs) + countCells(rightWs) >= 3 && !isMcqPair && !isQPair && bestGap < medianH * 3.0) {
      return [ln];
    }

    const toBox = (ws: OcrWordBox[], text: string): OcrLineBox => ({
      text,
      confidence: ln.confidence,
      x0: Math.min(...ws.map((w) => w.x0)),
      y0: Math.min(...ws.map((w) => w.y0)),
      x1: Math.max(...ws.map((w) => w.x1)),
      y1: Math.max(...ws.map((w) => w.y1)),
    });
    return [toBox(leftWs, leftText), toBox(rightWs, rightText)];
  };

  const expandedLines = lineBoxes
    .flatMap(splitOcrLineAtCenterGutter)
    .sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);

  type OcrSide = 'full' | 'left' | 'right';
  const tagged = expandedLines.map((ln) => {
    let side: OcrSide = 'full';
    if (ln.x1 <= midX + gutter * 0.5 && ln.x1 - ln.x0 < maxX * 0.56) {
      side = 'left';
    } else if (ln.x0 >= midX - gutter * 0.5 && ln.x1 - ln.x0 < maxX * 0.56) {
      side = 'right';
    }
    return { ln, side };
  });

  const toSpatialLine = (
    ln: OcrLineBox,
    columnBand: 'full' | 'left' | 'right',
    bandOrder = 0
  ): SpatialTextLine => {
    const midY = (ln.y0 + ln.y1) * 0.5;
    const lineWords = (wordBoxes ?? [])
      .filter((w) => {
        const wMidY = (w.y0 + w.y1) * 0.5;
        return Math.abs(wMidY - midY) <= Math.max(8, medianH * 0.6) && w.x1 >= ln.x0 - 6 && w.x0 <= ln.x1 + 6;
      })
      .sort((a, b) => a.x0 - b.x0);

    const cells: Array<{ text: string; x0: number; x1: number }> = [];
    if (lineWords.length > 0) {
      let curWords: string[] = [];
      let cx0 = lineWords[0].x0;
      let cx1 = lineWords[0].x1;
      let prevEnd = -Infinity;
      const gapThresh = Math.max(18, medianH * 1.15);
      for (const w of lineWords) {
        if (/^[|│┃┌┐└┘├┤┬┴┼+\-_=~]{1,8}$/.test(w.text.trim())) continue;
        if (curWords.length > 0 && w.x0 - prevEnd > gapThresh) {
          cells.push({ text: curWords.join(' '), x0: cx0, x1: cx1 });
          curWords = [w.text];
          cx0 = w.x0;
          cx1 = w.x1;
        } else {
          curWords.push(w.text);
          cx1 = Math.max(cx1, w.x1);
        }
        prevEnd = w.x1;
      }
      if (curWords.length > 0) {
        cells.push({ text: curWords.join(' '), x0: cx0, x1: cx1 });
      }
    }

    const lineAvgH = Math.max(8, ln.y1 - ln.y0);
    const spans: ReconstructedTextSpan[] = [];
    let boldChars = 0;
    let italicChars = 0;
    let totalChars = 0;

    if (lineWords.length > 0) {
      for (const w of lineWords) {
        const wLen = w.text.trim().length;
        totalChars += wLen;
        if (w.bold) boldChars += wLen;
        if (w.italic) italicChars += wLen;
        const wSpan: ReconstructedTextSpan = {
          text: w.text,
          bold: w.bold || undefined,
          italic: w.italic || undefined,
          fontSize: w.pointSize ?? Number(lineAvgH.toFixed(1)),
          fontSizeConfidence: 'estimated',
          confidence: w.confidence,
          bbox: { x: w.x0, y: w.y0, width: w.x1 - w.x0, height: w.y1 - w.y0 },
        };
        const prev = spans[spans.length - 1];
        if (
          prev &&
          Boolean(prev.bold) === Boolean(wSpan.bold) &&
          Boolean(prev.italic) === Boolean(wSpan.italic)
        ) {
          prev.text = `${prev.text} ${w.text}`;
          if (prev.bbox && wSpan.bbox) {
            const x0s = Math.min(prev.bbox.x, wSpan.bbox.x);
            const y0s = Math.min(prev.bbox.y, wSpan.bbox.y);
            const x1s = Math.max(prev.bbox.x + prev.bbox.width, wSpan.bbox.x + wSpan.bbox.width);
            const y1s = Math.max(prev.bbox.y + prev.bbox.height, wSpan.bbox.y + wSpan.bbox.height);
            prev.bbox = { x: x0s, y: y0s, width: x1s - x0s, height: y1s - y0s };
          }
        } else {
          spans.push(wSpan);
        }
      }
    } else {
      spans.push({
        text: ln.text,
        fontSize: Number(lineAvgH.toFixed(1)),
        fontSizeConfidence: 'estimated',
        confidence: ln.confidence,
        bbox: { x: ln.x0, y: ln.y0, width: ln.x1 - ln.x0, height: ln.y1 - ln.y0 },
      });
    }

    return {
      text: ln.text,
      topY: ln.y0,
      bottomY: ln.y1,
      x0: ln.x0,
      x1: ln.x1,
      avgH: lineAvgH,
      confidence: ln.confidence,
      cells: cells.length > 0 ? cells : undefined,
      columnBand,
      bandOrder,
      fontSizeConfidence: 'estimated',
      bold: totalChars > 0 && boldChars / totalChars >= 0.55 ? true : undefined,
      italic: totalChars > 0 && italicChars / totalChars >= 0.55 ? true : undefined,
      spans,
    };
  };

  interface OcrSeg {
    kind: 'full' | 'band';
    items: Array<{ ln: OcrLineBox; side: OcrSide }>;
  }
  const segments: OcrSeg[] = [];
  for (const item of tagged) {
    const k = item.side === 'full' ? 'full' : 'band';
    const prev = segments[segments.length - 1];
    if (prev && prev.kind === k) {
      prev.items.push(item);
    } else {
      segments.push({ kind: k, items: [item] });
    }
  }

  let isTwoColumn = false;
  let bandSeq = 0;
  const outLines: SpatialTextLine[] = [];

  for (const seg of segments) {
    if (seg.kind === 'full') {
      const b = bandSeq++;
      for (const it of seg.items) {
        outLines.push(toSpatialLine(it.ln, 'full', b));
      }
      continue;
    }

    const leftRaw = seg.items.filter((i) => i.side === 'left').map((i) => i.ln);
    const rightRaw = seg.items.filter((i) => i.side === 'right').map((i) => i.ln);
    const colMinY = Math.max(
      leftRaw.length > 0 ? Math.min(...leftRaw.map((l) => l.y0)) : Infinity,
      rightRaw.length > 0 ? Math.min(...rightRaw.map((l) => l.y0)) : Infinity
    );
    const colMaxY = Math.min(
      leftRaw.length > 0 ? Math.max(...leftRaw.map((l) => l.y1)) : -Infinity,
      rightRaw.length > 0 ? Math.max(...rightRaw.map((l) => l.y1)) : -Infinity
    );
    const avgLeftW =
      leftRaw.reduce((s, l) => s + l.text.trim().split(/\s+/).length, 0) / Math.max(1, leftRaw.length);
    const avgRightW =
      rightRaw.reduce((s, l) => s + l.text.trim().split(/\s+/).length, 0) / Math.max(1, rightRaw.length);
    const leftQCount = leftRaw.filter((l) => qOrMcqRe.test(l.text.trim()) || l.text.trim().split(/\s+/).length >= 4).length;
    const rightQCount = rightRaw.filter((l) => qOrMcqRe.test(l.text.trim()) || l.text.trim().split(/\s+/).length >= 4).length;

    const bandIsTwoCol =
      maxX > 300 &&
      leftRaw.length >= 2 &&
      rightRaw.length >= 2 &&
      colMaxY >= colMinY - medianH * 1.5 &&
      ((avgLeftW >= 3.0 && avgRightW >= 3.0) || (leftQCount >= 2 && rightQCount >= 2));

    if (bandIsTwoCol) {
      isTwoColumn = true;
      const leftRank = bandSeq++;
      const rightRank = bandSeq++;
      for (const l of leftRaw.slice().sort((a, b) => a.y0 - b.y0)) {
        outLines.push(toSpatialLine(l, 'left', leftRank));
      }
      for (const l of rightRaw.slice().sort((a, b) => a.y0 - b.y0)) {
        outLines.push(toSpatialLine(l, 'right', rightRank));
      }
    } else {
      const b = bandSeq++;
      for (const it of seg.items.slice().sort((a, b2) => a.ln.y0 - b2.ln.y0 || a.ln.x0 - b2.ln.x0)) {
        outLines.push(toSpatialLine(it.ln, 'full', b));
      }
    }
  }

  return { lines: outLines, isTwoColumn };
}

/**
 * Reconstructs an ordered array of ReconstructedBlock items for a single page,
 * preserving exact reading order and keeping headings, paragraphs, questions,
 * inline tables, mathematical formulas, diagrams with captions, headers/footers,
 * indentation, and alignment in place.
 */
export function reconstructPageBlocks(
  input: ReconstructPageBlocksInput
): ReconstructedBlock[] {
  const {
    pageNumber,
    text,
    tables,
    formulas,
    diagrams,
    lineBoxes,
    wordBoxes,
    pdfPlacedTokens,
    pdfPageWidth,
    pdfPageHeight,
    pageWidth,
    pageHeight,
    headerLines = [],
    footerLines = [],
    uncertainSpans = [],
    shapes = [],
    coordinateGranularity: providedGranularity,
  } = input;

  const inlineDiagrams = diagrams.filter(isInlineFigure);
  const hasPdfTokens = Boolean(pdfPlacedTokens && pdfPlacedTokens.length > 0 && pdfPageHeight);
  const hasOcrLines = Boolean(lineBoxes && lineBoxes.length > 0);
  const granularity: CoordinateGranularity =
    providedGranularity ??
    (hasPdfTokens
      ? 'word'
      : wordBoxes && wordBoxes.length > 0
        ? 'word'
        : hasOcrLines
          ? 'line'
          : 'none');

  if (!hasPdfTokens && !hasOcrLines) {
    return buildBlocksFromStructuredText({
      pageNumber,
      text,
      tables,
      formulas,
      diagrams: inlineDiagrams,
      headerLines,
      footerLines,
      uncertainSpans,
    });
  }

  const effectiveWidth =
    (hasPdfTokens ? pdfPageWidth : pageWidth) ||
    Math.max(
      ...(lineBoxes ?? []).map((l) => l.x1),
      ...(pdfPlacedTokens ?? []).map((t) => t.x + t.w),
      612
    );
  const effectiveHeight =
    (hasPdfTokens ? pdfPageHeight : pageHeight) ||
    Math.max(
      ...(lineBoxes ?? []).map((l) => l.y1),
      pdfPageHeight ?? 792
    );

  const spatialSource = hasPdfTokens
    ? buildLinesFromPdfTokens(pdfPlacedTokens!, effectiveWidth, pdfPageHeight!)
    : buildLinesFromOcrBoxes(lineBoxes!, wordBoxes, effectiveWidth);

  const spatialLines = spatialSource.lines;
  if (spatialLines.length === 0) {
    return buildBlocksFromStructuredText({
      pageNumber,
      text,
      tables,
      formulas,
      diagrams: inlineDiagrams,
      headerLines,
      footerLines,
      uncertainSpans,
    });
  }

  // Detect horizontal underlines directly under line baselines from extracted shapes
  if (shapes.length > 0) {
    const hShapes = shapes.filter((s) => s.kind === 'hline' || s.kind === 'double_rule');
    for (const ln of spatialLines) {
      const lineW = Math.max(1, ln.x1 - ln.x0);
      const isUnderlined = hShapes.some((s) => {
        if (s.bbox.y < ln.bottomY - 3 || s.bbox.y > ln.bottomY + Math.max(8, ln.avgH * 0.5)) {
          return false;
        }
        const ovX = Math.min(ln.x1, s.bbox.x + s.bbox.width) - Math.max(ln.x0, s.bbox.x);
        return ovX / lineW >= 0.55;
      });
      if (isUnderlined) {
        ln.underline = true;
        if (ln.spans) {
          ln.spans = ln.spans.map((sp) => ({ ...sp, underline: true }));
        }
      }
    }
  }

  const heights = spatialLines.map((l) => l.avgH).sort((a, b) => a - b);
  const medianH = Math.max(8, heights[Math.floor(heights.length * 0.5)] || 12);
  const colCount = spatialSource.isTwoColumn ? 2 : 1;

  // Estimate left body margin for relative indentation
  const leftMargins = spatialLines
    .filter((l) => l.columnBand !== 'right')
    .map((l) => l.x0)
    .sort((a, b) => a - b);
  const baseLeftX = leftMargins[Math.min(leftMargins.length - 1, Math.floor(leftMargins.length * 0.12))] ?? 0;

  // Identify positioned visual assets (visual tables with bbox, non-table inline diagrams with bbox, 2D stacked fractions with bbox)
  const visualTables = tables.filter((t) => Boolean(t.bbox));
  const filteredInlineDiagrams = inlineDiagrams.filter((d) => {
    if (!d.bbox) return true;
    return !visualTables.some((vt) => vt.bbox && bboxOverlapRatio(d.bbox!, vt.bbox) >= 0.4);
  });
  const positionedDiagrams = filteredInlineDiagrams.filter((d) => Boolean(d.bbox));
  const stacked2DFormulas = formulas.filter(
    (f) => f.sourceMethod === '2d_layout_ocr' && f.displayMode && Boolean(f.bbox)
  );

  // Filter out spatial lines that are already captured inside visual tables, diagram interiors/captions, or 2D stacked fractions
  const headerNorms = new Set(headerLines.map(normalizeCmp).filter(Boolean));
  const footerNorms = new Set(footerLines.map(normalizeCmp).filter(Boolean));
  const absorbedCaptionNorms = new Set(
    positionedDiagrams
      .map((d) => d.caption)
      .filter((c) => /^(?:figure|fig\.?|diagram|chart|graph|illustration)\b/i.test(c))
      .map(normalizeCmp)
  );
  const absorbedTableCaptionNorms = new Set(
    visualTables
      .map((t) => t.caption ?? '')
      .filter(Boolean)
      .map(normalizeCmp)
  );

  const isPrintedPageNumberText = (s: string): boolean =>
    /^(?:[-—]\s*)?(?:page\s*)?\d{1,4}(?:\s*(?:of|\/)\s*\d{1,4})?(?:\s*[-—])?$/i.test(s.trim());

  const filteredLines = spatialLines.filter((ln) => {
    const norm = normalizeCmp(ln.text);
    if (!norm) return false;
    if ((headerNorms.has(norm) || footerNorms.has(norm)) && !isPrintedPageNumberText(ln.text)) {
      return false;
    }
    if (absorbedCaptionNorms.has(norm) || absorbedTableCaptionNorms.has(norm)) return false;

    const midX = (ln.x0 + ln.x1) * 0.5;
    const midY = (ln.topY + ln.bottomY) * 0.5;

    // Suppress scattered OCR lines inside visual bordered table boxes
    for (const vt of visualTables) {
      if (vt.bbox && pointInsideBbox(midX, midY, vt.bbox, 6)) {
        return false;
      }
    }

    // Suppress short interior vertex/axis labels inside diagram bboxes (keep long prose outside)
    for (const diag of positionedDiagrams) {
      if (diag.bbox && pointInsideBbox(midX, midY, diag.bbox, 4)) {
        const wordCount = ln.text.trim().split(/\s+/).length;
        if (wordCount <= 5 || (diag.extractedLabels ?? []).some((lbl) => normalizeCmp(ln.text).includes(normalizeCmp(lbl)))) {
          return false;
        }
      }
    }

    // Suppress fragmented numerator/denominator lines already reconstructed into a 2D stacked fraction block
    for (const sf of stacked2DFormulas) {
      if (sf.bbox && pointInsideBbox(midX, midY, sf.bbox, 4)) {
        return false;
      }
    }

    return true;
  });

  // Build ordered page tokens (lines + positioned tables/diagrams/2D formulas) sorted into reading stream
  type StreamEvent =
    | { kind: 'line'; topY: number; columnBand: 'full' | 'left' | 'right'; line: SpatialTextLine }
    | { kind: 'table'; topY: number; columnBand: 'full' | 'left' | 'right'; table: ExtractedTable }
    | { kind: 'diagram'; topY: number; columnBand: 'full' | 'left' | 'right'; diagram: ExtractedDiagramAsset }
    | { kind: 'formula'; topY: number; columnBand: 'full' | 'left' | 'right'; formula: ExtractedFormula };

  const resolveColumnBand = (x: number, w: number): 'full' | 'left' | 'right' => {
    if (!spatialSource.isTwoColumn) return 'full';
    const mid = effectiveWidth * 0.5;
    if (x + w <= mid + 18) return 'left';
    if (x >= mid - 18) return 'right';
    return 'full';
  };

  const events: StreamEvent[] = filteredLines.map((ln) => ({
    kind: 'line',
    topY: ln.topY,
    columnBand: ln.columnBand,
    line: ln,
  }));

  const usedTableIds = new Set<string>();
  for (const vt of visualTables) {
    if (!vt.bbox) continue;
    usedTableIds.add(vt.id);
    events.push({
      kind: 'table',
      topY: vt.bbox.y,
      columnBand: resolveColumnBand(vt.bbox.x, vt.bbox.width),
      table: vt,
    });
  }

  const placedDiagramIds = new Set<string>();
  for (const diag of positionedDiagrams) {
    if (!diag.bbox) continue;
    placedDiagramIds.add(diag.id);
    events.push({
      kind: 'diagram',
      topY: diag.bbox.y,
      columnBand: resolveColumnBand(diag.bbox.x, diag.bbox.width),
      diagram: diag,
    });
  }

  for (const sf of stacked2DFormulas) {
    if (!sf.bbox) continue;
    events.push({
      kind: 'formula',
      topY: sf.bbox.y,
      columnBand: resolveColumnBand(sf.bbox.x, sf.bbox.width),
      formula: sf,
    });
  }

  // Sort events respecting banded 2-column reading order or single-column Y order
  if (spatialSource.isTwoColumn) {
    const bandZones: Array<{
      minY: number;
      maxY: number;
      leftRank: number;
      rightRank: number;
    }> = [];
    const seenRanks = new Map<number, { minY: number; maxY: number; side: 'left' | 'right' }>();
    for (const ln of spatialLines) {
      if (ln.columnBand === 'full' || ln.bandOrder === undefined) continue;
      const cur = seenRanks.get(ln.bandOrder);
      if (cur) {
        cur.minY = Math.min(cur.minY, ln.topY);
        cur.maxY = Math.max(cur.maxY, ln.bottomY);
      } else {
        seenRanks.set(ln.bandOrder, { minY: ln.topY, maxY: ln.bottomY, side: ln.columnBand });
      }
    }
    const leftEntries = Array.from(seenRanks.entries())
      .filter(([, v]) => v.side === 'left')
      .sort((a, b) => a[0] - b[0]);
    for (const [lRank, lRange] of leftEntries) {
      const rEntry = seenRanks.get(lRank + 1);
      if (rEntry && rEntry.side === 'right') {
        bandZones.push({
          minY: Math.min(lRange.minY, rEntry.minY),
          maxY: Math.max(lRange.maxY, rEntry.maxY),
          leftRank: lRank,
          rightRank: lRank + 1,
        });
      }
    }

    const resolveRank = (ev: StreamEvent): number => {
      if (ev.kind === 'line' && ev.line.bandOrder !== undefined) {
        return ev.line.bandOrder;
      }
      if (bandZones.length === 0) return 0;
      for (const z of bandZones) {
        if (ev.topY < z.minY - 8) return z.leftRank - 0.5;
        if (ev.topY <= z.maxY + 8) {
          if (ev.columnBand === 'left') return z.leftRank;
          if (ev.columnBand === 'right') return z.rightRank;
          return z.leftRank - 0.2;
        }
      }
      return bandZones[bandZones.length - 1].rightRank + 0.5;
    };

    events.sort((a, b) => resolveRank(a) - resolveRank(b) || a.topY - b.topY);
  } else {
    events.sort((a, b) => a.topY - b.topY);
  }

  const blocks: ReconstructedBlock[] = [];
  let seq = 1;
  const nextId = (prefix: string) => `p${pageNumber}-${prefix}-${seq++}`;

  // Running headers at top of page
  for (const h of headerLines) {
    const clean = sanitizeSingleLine(h, 140);
    if (clean) {
      blocks.push({
        id: nextId('hdr'),
        kind: 'header',
        pageNumber,
        text: clean,
        alignment: 'center',
      });
    }
  }

  const isEligibleInlineTableCandidate = (ln: SpatialTextLine): boolean => {
    const parsedPT = parsePipeOrTabRow(ln.text);
    if (parsedPT.kind === 'pipe') return true;
    const cells =
      parsedPT.kind === 'tab'
        ? parsedPT.cells.map((t, ci) => ({ text: t, x0: ci * 100, x1: ci * 100 + 80 }))
        : ln.cells ?? [];
    if (cells.length < 2 || cells.length > 8) return false;
    if (ln.text.length > 165) return false;
    const avgWords =
      cells.reduce((s, c) => s + c.text.split(/\s+/).filter(Boolean).length, 0) / cells.length;
    if (avgWords > 6.5) return false;
    if (
      cells.length === 2 &&
      (/^((?:Q(?:uestion)?\s*)?\d+[.)])\s+[A-Za-z]/i.test(cells[0].text) ||
        /^((?:Q(?:uestion)?\s*)?\d+[.)])\s+[A-Za-z]/i.test(cells[1].text))
    ) {
      return false;
    }
    if (
      cells.length === 2 &&
      /^[A-D][.)]\s/i.test(cells[0].text) &&
      /^[A-D][.)]\s/i.test(cells[1].text)
    ) {
      return false;
    }
    if (/^(?:course\s*(?:code|title)|time\s*allowed|date|session|semester|instructions?)\s*:/i.test(cells[0].text)) {
      return false;
    }
    return true;
  };

  let idx = 0;
  while (idx < events.length) {
    const ev = events[idx];

    if (ev.kind === 'table') {
      blocks.push({
        id: nextId('tbl'),
        kind: 'table',
        pageNumber,
        table: ev.table,
        bbox: ev.table.bbox,
        columnCount: ev.columnBand === 'full' ? 1 : colCount,
        columnIndex: ev.columnBand === 'right' ? 1 : 0,
        coordinateGranularity: ev.table.bbox ? granularity : 'none',
        fidelityStatus: ev.table.uncertainStructure ? 'estimated' : hasPdfTokens ? 'exact' : 'reconstructed',
      });
      idx += 1;
      continue;
    }

    if (ev.kind === 'diagram') {
      const isLogo = isLogoAssetKind(ev.diagram.kind);
      blocks.push({
        id: nextId(isLogo ? 'logo' : 'fig'),
        kind: isLogo ? 'logo' : 'diagram',
        pageNumber,
        diagram: ev.diagram,
        text: ev.diagram.caption,
        bbox: ev.diagram.bbox,
        cropBbox: ev.diagram.bbox,
        originalCropDataUrl: ev.diagram.originalCropDataUrl ?? ev.diagram.dataUrl,
        columnCount: ev.columnBand === 'full' ? 1 : colCount,
        columnIndex: ev.columnBand === 'right' ? 1 : 0,
        coordinateGranularity: ev.diagram.bbox ? 'block' : 'none',
        fidelityStatus: 'exact',
      });
      idx += 1;
      continue;
    }

    if (ev.kind === 'formula') {
      blocks.push({
        id: nextId('math'),
        kind: 'formula',
        pageNumber,
        latex: ev.formula.latex,
        text: ev.formula.rawText,
        displayMode: ev.formula.displayMode,
        uncertain: ev.formula.uncertain,
        uncertainReason: ev.formula.uncertaintyReason,
        bbox: ev.formula.bbox,
        columnCount: ev.columnBand === 'full' ? 1 : colCount,
        columnIndex: ev.columnBand === 'right' ? 1 : 0,
        coordinateGranularity: ev.formula.bbox ? granularity : 'none',
        fidelityStatus: ev.formula.uncertain ? 'uncertain_crop' : hasPdfTokens ? 'exact' : 'reconstructed',
      });
      idx += 1;
      continue;
    }

    const ln = ev.line;
    const trimmed = ln.text.trim();
    const lineCenter = (ln.x0 + ln.x1) * 0.5;
    const lineWidth = ln.x1 - ln.x0;
    const isCentered =
      lineWidth < effectiveWidth * 0.72 &&
      Math.abs(lineCenter - effectiveWidth * 0.5) <= effectiveWidth * 0.085;
    const indentPx = Math.max(0, ln.x0 - baseLeftX);
    const indentLevel = indentPx >= medianH * 3 ? 2 : indentPx >= medianH * 1.25 ? 1 : 0;

    // Skip box rule lines
    if (/^[+|┌┐└┘├┤┬┴┼─═\-_=.\s]+$/.test(trimmed) && /[-─═_|+]/.test(trimmed)) {
      idx += 1;
      continue;
    }

    // 1) Coordinate / pipe / tab inline tables
    if (isEligibleInlineTableCandidate(ln)) {
      let end = idx + 1;
      const runLines: SpatialTextLine[] = [ln];
      while (end < events.length && events[end].kind === 'line') {
        const nextEv = events[end] as Extract<StreamEvent, { kind: 'line' }>;
        if (nextEv.columnBand !== ev.columnBand) break;
        const nLine = nextEv.line;
        if (/^[+|┌┐└┘├┤┬┴┼─═\-_=.\s]+$/.test(nLine.text.trim())) {
          end += 1;
          continue;
        }
        if (!isEligibleInlineTableCandidate(nLine)) break;
        if (nLine.topY - runLines[runLines.length - 1].bottomY > medianH * 4.5) break;
        runLines.push(nLine);
        end += 1;
      }

      if (runLines.length >= 2) {
        const pipeFirst = parsePipeOrTabRow(runLines[0].text);
        let headers: string[] = [];
        let rows: string[][] = [];

        if (pipeFirst.kind) {
          const parsedRows = runLines
            .map((rl) => parsePipeOrTabRow(rl.text).cells)
            .filter((cells) => cells.length >= 2 && !isDividerCells(cells));
          if (parsedRows.length >= 2) {
            const colCount = Math.max(...parsedRows.map((r) => r.length));
            headers = Array.from({ length: colCount }, (_, ci) => parsedRows[0][ci] ?? '');
            rows = parsedRows.slice(1).map((r) => Array.from({ length: colCount }, (_, ci) => r[ci] ?? ''));
          }
        } else {
          const runCells = runLines.flatMap((rl) => rl.cells ?? []).sort((a, b) => a.x0 - b.x0);
          const bands: Array<{ minX: number; maxX: number; center: number }> = [];
          for (const cell of runCells) {
            const match = bands.find(
              (b) => cell.x0 <= b.maxX + medianH * 0.75 && cell.x1 >= b.minX - medianH * 0.75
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
            const grid = runLines.map((rl) => {
              const slots = Array.from({ length: bands.length }, () => '');
              for (const cell of rl.cells ?? []) {
                let bestIdx = 0;
                let bestDist = Infinity;
                const cMid = (cell.x0 + cell.x1) * 0.5;
                for (let bi = 0; bi < bands.length; bi += 1) {
                  const overlap = Math.min(cell.x1, bands[bi].maxX) - Math.max(cell.x0, bands[bi].minX);
                  const d = overlap > 0 ? -overlap : Math.abs(cMid - bands[bi].center);
                  if (d < bestDist) {
                    bestDist = d;
                    bestIdx = bi;
                  }
                }
                slots[bestIdx] = slots[bestIdx] ? `${slots[bestIdx]} ${cell.text}` : cell.text;
              }
              return slots;
            });
            headers = grid[0].map((c, ci) => c || `Col ${ci + 1}`);
            rows = grid.slice(1);
          }
        }

        if (headers.length >= 2 && rows.length >= 1) {
          let caption: string | undefined;
          const prevBlk = blocks[blocks.length - 1];
          if (
            prevBlk &&
            (prevBlk.kind === 'paragraph' || prevBlk.kind === 'heading' || prevBlk.kind === 'subheading') &&
            prevBlk.text &&
            /^(?:table|tab\.?)\s*\d*\s*[:.\-\s]/i.test(prevBlk.text)
          ) {
            caption = prevBlk.text;
            blocks.pop();
          }

          const matched = matchExistingTable(headers, rows.length, tables, usedTableIds);
          const tableObj =
            matched ??
            enrichExtractedTable(
              {
                id: `p${pageNumber}-inline-tbl-${seq}`,
                pageNumber,
                caption,
                headers,
                rows,
              },
              { borderStyle: pipeFirst.kind === 'pipe' ? 'bordered' : 'borderless' }
            );
          if (caption && !tableObj.caption) tableObj.caption = caption;

          blocks.push({
            id: nextId('tbl'),
            kind: 'table',
            pageNumber,
            table: tableObj,
            bbox: {
              x: Math.min(...runLines.map((rl) => rl.x0)),
              y: runLines[0].topY,
              width:
                Math.max(...runLines.map((rl) => rl.x1)) -
                Math.min(...runLines.map((rl) => rl.x0)),
              height: runLines[runLines.length - 1].bottomY - runLines[0].topY,
            },
          });
          idx = end;
          continue;
        }
      }
    }

    // Helper to build visual geometry + style metadata across a group of constituent lines
    const buildLineGroupMeta = (groupLines: SpatialTextLine[], uncertainFlag: boolean) => {
      const gx0 = Math.min(...groupLines.map((l) => l.x0));
      const gy0 = Math.min(...groupLines.map((l) => l.topY));
      const gx1 = Math.max(...groupLines.map((l) => l.x1));
      const gy1 = Math.max(...groupLines.map((l) => l.bottomY));
      const meanH = groupLines.reduce((s, l) => s + l.avgH, 0) / Math.max(1, groupLines.length);
      let lineSpacingSum = 0;
      let lineSpacingCount = 0;
      for (let li = 1; li < groupLines.length; li += 1) {
        lineSpacingSum += Math.max(0, groupLines[li].topY - groupLines[li - 1].bottomY);
        lineSpacingCount += 1;
      }
      const lineSpacingPx = lineSpacingCount > 0 ? Math.round((lineSpacingSum / lineSpacingCount) * 10) / 10 : undefined;
      const mergedSpans: ReconstructedTextSpan[] = [];
      for (const gl of groupLines) {
        if (gl.spans) mergedSpans.push(...gl.spans);
      }
      return {
        bbox: {
          x: Math.round(gx0 * 10) / 10,
          y: Math.round(gy0 * 10) / 10,
          width: Math.round(Math.max(1, gx1 - gx0) * 10) / 10,
          height: Math.round(Math.max(1, gy1 - gy0) * 10) / 10,
        },
        indentPx: Math.round(Math.max(0, groupLines[0].x0 - baseLeftX)),
        lineSpacingPx,
        fontSizeEstimate: Math.round(meanH * 10) / 10,
        fontSizeConfidence: groupLines[0].fontSizeConfidence,
        fontFamilyHint: groupLines.find((l) => l.fontFamilyHint)?.fontFamilyHint,
        bold: groupLines.every((l) => l.bold) || (groupLines.filter((l) => l.bold).length > groupLines.length / 2) ? true : undefined,
        italic: groupLines.filter((l) => l.italic).length > groupLines.length / 2 ? true : undefined,
        underline: groupLines.some((l) => l.underline) ? true : undefined,
        textColor: groupLines.find((l) => l.textColor)?.textColor,
        columnIndex: ev.columnBand === 'right' ? 1 : 0,
        columnCount: ev.columnBand === 'full' ? 1 : colCount,
        spans: mergedSpans.length > 0 ? mergedSpans : undefined,
        coordinateGranularity: granularity,
        fidelityStatus: (uncertainFlag
          ? 'uncertain_crop'
          : hasPdfTokens
            ? 'exact'
            : 'reconstructed') as 'uncertain_crop' | 'exact' | 'reconstructed',
      };
    };

    // 1b) Printed page numbers in top/bottom 10% margins
    if (
      (ln.topY <= effectiveHeight * 0.10 || ln.bottomY >= effectiveHeight * 0.90) &&
      /^(?:[-—]\s*)?(?:page\s*)?\d{1,4}(?:\s*(?:of|\/)\s*\d{1,4})?(?:\s*[-—])?$/i.test(trimmed)
    ) {
      const meta = buildLineGroupMeta([ln], false);
      blocks.push({
        id: nextId('pgno'),
        kind: 'page_number',
        pageNumber,
        text: trimmed,
        alignment: isCentered ? 'center' : ln.x0 >= effectiveWidth * 0.65 ? 'right' : 'left',
        ...meta,
      });
      idx += 1;
      continue;
    }

    // 2) Headings & subheadings
    const headingLvl = detectHeadingLevel(trimmed, ln.avgH, medianH, isCentered);
    if (headingLvl !== null) {
      const meta = buildLineGroupMeta([ln], false);
      blocks.push({
        id: nextId('hdg'),
        kind: headingLvl === 3 ? 'subheading' : 'heading',
        headingLevel: headingLvl,
        pageNumber,
        text: trimmed.replace(/^#{1,3}\s+/, ''),
        alignment: isCentered ? 'center' : 'left',
        ...meta,
        bold: meta.bold ?? true,
      });
      idx += 1;
      continue;
    }

    // 3) Standalone display equations
    if (isStandaloneEquationLine(trimmed)) {
      const stripped = trimmed.replace(/^\$\$?|\$\$?$/g, '').trim();
      const latex = convertRawEquationToLatex(stripped);
      const matchedFormula = formulas.find(
        (f) =>
          normalizeCmp(f.rawText) === normalizeCmp(stripped) ||
          f.latex.replace(/\s+/g, '') === latex.replace(/\s+/g, '')
      );
      const meta = buildLineGroupMeta([ln], Boolean(matchedFormula?.uncertain));
      blocks.push({
        id: nextId('math'),
        kind: 'formula',
        pageNumber,
        latex: matchedFormula?.latex ?? latex,
        text: stripped,
        displayMode: true,
        alignment: isCentered ? 'center' : 'left',
        uncertain: matchedFormula?.uncertain,
        uncertainReason: matchedFormula?.uncertaintyReason,
        ...meta,
      });
      idx += 1;
      continue;
    }

    // 4) Numbered questions ("1. ...", "Q1. ...", "Question 1: ...")
    const qMatch = trimmed.match(/^((?:Q(?:uestion)?\s*)?\d+[.)]|Question\s+(?:One|Two|Three|Four|Five|Six|Seven|Eight|Nine|Ten|\d+)[:.)]?)\s+(.+)$/i);
    if (qMatch) {
      const bodyParts = [qMatch[2]];
      const groupLines: SpatialTextLine[] = [ln];
      let qEnd = idx + 1;
      while (qEnd < events.length && events[qEnd].kind === 'line') {
        const nextEv = events[qEnd] as Extract<StreamEvent, { kind: 'line' }>;
        if (nextEv.columnBand !== ev.columnBand) break;
        const nLn = nextEv.line;
        const nTrim = nLn.text.trim();
        const gap = nLn.topY - (events[qEnd - 1] as Extract<StreamEvent, { kind: 'line' }>).line.bottomY;
        if (!nTrim || gap > medianH * 1.45) break;
        if (isEligibleInlineTableCandidate(nLn)) break;
        if (detectHeadingLevel(nTrim, nLn.avgH, medianH, false) !== null) break;
        if (isStandaloneEquationLine(nTrim)) break;
        if (/^((?:Q(?:uestion)?\s*)?\d+[.)]|Question\s+\d+[:.)]?)\s+/i.test(nTrim)) break;
        if (/^(\([a-z0-9]{1,4}\)|[A-Ea-e][.)])\s+/.test(nTrim)) break;
        bodyParts.push(nTrim);
        groupLines.push(nLn);
        qEnd += 1;
      }

      const rawQ = bodyParts.join(' ');
      const matchingUncertain = findMatchingUncertain(rawQ, uncertainSpans, ln.confidence);
      const meta = buildLineGroupMeta(groupLines, Boolean(matchingUncertain));
      blocks.push({
        id: nextId('q'),
        kind: 'question',
        pageNumber,
        label: qMatch[1],
        text: injectInlineLatexIntoText(rawQ),
        indentLevel,
        uncertain: Boolean(matchingUncertain),
        uncertainReason: matchingUncertain,
        ...meta,
      });
      idx = qEnd;
      continue;
    }

    // 5) Sub-questions & options ("(a) ...", "a) ...", "A. ...", "(ii) ...")
    const subMatch = trimmed.match(/^(\([a-z0-9]{1,4}\)|[A-Ea-e][.)]|[ivxlcdm]{1,4}[.)])\s+(.+)$/);
    if (subMatch) {
      const bodyParts = [subMatch[2]];
      const groupLines: SpatialTextLine[] = [ln];
      let sEnd = idx + 1;
      while (sEnd < events.length && events[sEnd].kind === 'line') {
        const nextEv = events[sEnd] as Extract<StreamEvent, { kind: 'line' }>;
        if (nextEv.columnBand !== ev.columnBand) break;
        const nLn = nextEv.line;
        const nTrim = nLn.text.trim();
        const gap = nLn.topY - (events[sEnd - 1] as Extract<StreamEvent, { kind: 'line' }>).line.bottomY;
        if (!nTrim || gap > medianH * 1.4) break;
        if (isEligibleInlineTableCandidate(nLn)) break;
        if (detectHeadingLevel(nTrim, nLn.avgH, medianH, false) !== null) break;
        if (isStandaloneEquationLine(nTrim)) break;
        if (/^((?:Q(?:uestion)?\s*)?\d+[.)]|Question\s+\d+[:.)]?)\s+/i.test(nTrim)) break;
        if (/^(\([a-z0-9]{1,4}\)|[A-Ea-e][.)]|[ivxlcdm]{1,4}[.)])\s+/.test(nTrim)) break;
        bodyParts.push(nTrim);
        groupLines.push(nLn);
        sEnd += 1;
      }

      const rawSub = bodyParts.join(' ');
      const matchingUncertain = findMatchingUncertain(rawSub, uncertainSpans, ln.confidence);
      const meta = buildLineGroupMeta(groupLines, Boolean(matchingUncertain));
      blocks.push({
        id: nextId('subq'),
        kind: 'subquestion',
        pageNumber,
        label: subMatch[1],
        text: injectInlineLatexIntoText(rawSub),
        indentLevel: Math.max(1, indentLevel),
        uncertain: Boolean(matchingUncertain),
        uncertainReason: matchingUncertain,
        ...meta,
      });
      idx = sEnd;
      continue;
    }

    // 6) Paragraph lines grouped by continuous vertical spacing & matching column/indent
    const paraParts = [trimmed];
    const groupLines: SpatialTextLine[] = [ln];
    let pEnd = idx + 1;
    let minConf = ln.confidence ?? 100;
    while (pEnd < events.length && events[pEnd].kind === 'line') {
      const nextEv = events[pEnd] as Extract<StreamEvent, { kind: 'line' }>;
      if (nextEv.columnBand !== ev.columnBand) break;
      const nLn = nextEv.line;
      const nTrim = nLn.text.trim();
      const gap = nLn.topY - (events[pEnd - 1] as Extract<StreamEvent, { kind: 'line' }>).line.bottomY;
      if (!nTrim || gap > medianH * 1.55) break;
      if (isEligibleInlineTableCandidate(nLn)) break;
      if (detectHeadingLevel(nTrim, nLn.avgH, medianH, false) !== null) break;
      if (isStandaloneEquationLine(nTrim)) break;
      if (/^((?:Q(?:uestion)?\s*)?\d+[.)]|Question\s+\d+[:.)]?)\s+/i.test(nTrim)) break;
      if (/^(\([a-z0-9]{1,4}\)|[A-Ea-e][.)])\s+/.test(nTrim)) break;
      paraParts.push(nTrim);
      groupLines.push(nLn);
      if (typeof nLn.confidence === 'number' && nLn.confidence < minConf) {
        minConf = nLn.confidence;
      }
      pEnd += 1;
    }

    const joinedPara = paraParts.join(' ');
    const matchingUncertain = findMatchingUncertain(joinedPara, uncertainSpans, minConf);
    const meta = buildLineGroupMeta(groupLines, Boolean(matchingUncertain));
    blocks.push({
      id: nextId('p'),
      kind: 'paragraph',
      pageNumber,
      text: injectInlineLatexIntoText(joinedPara),
      alignment: isCentered && paraParts.length === 1 ? 'center' : 'left',
      indentLevel,
      uncertain: Boolean(matchingUncertain),
      uncertainReason: matchingUncertain,
      ...meta,
    });
    idx = pEnd;
  }

  // Attach any inline diagrams/logos that lacked spatial bbox (or weren't placed above)
  for (const diag of filteredInlineDiagrams) {
    if (placedDiagramIds.has(diag.id)) continue;
    placedDiagramIds.add(diag.id);
    const isLogo = isLogoAssetKind(diag.kind);
    const figNumMatch = diag.caption.match(/\b(?:figure|fig\.?|diagram)\s*(\d+)/i);
    const figNeedle = figNumMatch ? new RegExp(`\\b(?:figure|fig\\.?|diagram)\\s*${figNumMatch[1]}\\b`, 'i') : null;
    const insertIdx = figNeedle
      ? blocks.findIndex((b) => b.text && figNeedle.test(b.text))
      : -1;
    const figBlock: ReconstructedBlock = {
      id: nextId(isLogo ? 'logo' : 'fig'),
      kind: isLogo ? 'logo' : 'diagram',
      pageNumber,
      diagram: diag,
      text: diag.caption,
      bbox: diag.bbox,
      cropBbox: diag.bbox,
      originalCropDataUrl: diag.originalCropDataUrl ?? diag.dataUrl,
      coordinateGranularity: diag.bbox ? 'block' : 'none',
      fidelityStatus: 'exact',
    };
    if (isLogo) {
      blocks.unshift(figBlock);
    } else if (insertIdx >= 0) {
      blocks.splice(insertIdx + 1, 0, figBlock);
    } else {
      blocks.push(figBlock);
    }
  }

  // Running footers at bottom of page (preserve page_number kind without duplicating positional page numbers)
  const existingPageNumbers = new Set(
    blocks.filter((b) => b.kind === 'page_number').map((b) => normalizeCmp(b.text ?? ''))
  );
  for (const f of footerLines) {
    const clean = sanitizeSingleLine(f, 140);
    if (!clean) continue;
    const normClean = normalizeCmp(clean);
    if (existingPageNumbers.has(normClean)) continue;
    blocks.push({
      id: nextId(isPrintedPageNumberText(clean) ? 'pgno' : 'ftr'),
      kind: isPrintedPageNumberText(clean) ? 'page_number' : 'footer',
      pageNumber,
      text: clean,
      alignment: 'center',
      coordinateGranularity: granularity,
    });
  }

  // Handle genuinely empty/unreadable scans honestly
  if (blocks.length === 0 && uncertainSpans.length > 0) {
    const uBbox = uncertainSpans[0].bbox
      ? {
          x: uncertainSpans[0].bbox.x0,
          y: uncertainSpans[0].bbox.y0,
          width: Math.max(1, uncertainSpans[0].bbox.x1 - uncertainSpans[0].bbox.x0),
          height: Math.max(1, uncertainSpans[0].bbox.y1 - uncertainSpans[0].bbox.y0),
        }
      : undefined;
    blocks.push({
      id: nextId('unc'),
      kind: 'uncertain',
      pageNumber,
      text: uncertainSpans[0].text,
      uncertain: true,
      uncertainReason: uncertainSpans[0].reason,
      bbox: uBbox,
      cropBbox: uBbox,
      fidelityStatus: 'uncertain_crop',
      coordinateGranularity: uBbox ? granularity : 'none',
    });
  }

  // Compute sequential readingOrder and paragraphSpacingPx between adjacent blocks in the same column
  let prevBottomByCol = new Map<number, number>();
  for (let bi = 0; bi < blocks.length; bi += 1) {
    const blk = blocks[bi];
    blk.readingOrder = bi + 1;
    if (blk.bbox) {
      const colKey = blk.columnIndex ?? 0;
      const prevBottom = prevBottomByCol.get(colKey);
      if (prevBottom !== undefined && blk.bbox.y > prevBottom) {
        blk.paragraphSpacingPx = Math.round((blk.bbox.y - prevBottom) * 10) / 10;
      }
      prevBottomByCol.set(colKey, blk.bbox.y + blk.bbox.height);
    }
  }

  return blocks;
}

/**
 * Enriches Surya layout blocks with locally extracted visual assets (cropped diagrams, logos,
 * bordered/merged tables, formulas), column inference, readingOrder, and uncertainty crops
 * instead of replacing them blindly.
 */
export function enrichSuryaBlocksWithExtractedAssets(params: {
  pageNumber: number;
  suryaBlocks: ReconstructedBlock[];
  tables: ExtractedTable[];
  diagrams: ExtractedDiagramAsset[];
  formulas: ExtractedFormula[];
  uncertainSpans?: UncertainSpan[];
  pageWidth?: number;
  coordinateGranularity?: CoordinateGranularity;
}): ReconstructedBlock[] {
  const {
    pageNumber,
    suryaBlocks,
    tables,
    diagrams,
    uncertainSpans = [],
    pageWidth = 1000,
    coordinateGranularity = 'line',
  } = params;

  const out: ReconstructedBlock[] = suryaBlocks.map((blk) => {
    const uncReason =
      blk.uncertainReason ??
      (blk.text ? findMatchingUncertain(blk.text, uncertainSpans) : undefined);
    const isUncertain = Boolean(blk.uncertain || uncReason);
    const colMid = pageWidth * 0.5;
    let colCount = blk.columnCount ?? 1;
    let colIdx = blk.columnIndex ?? 0;
    if (blk.bbox && blk.bbox.width < pageWidth * 0.54) {
      if (blk.bbox.x + blk.bbox.width <= colMid + 20) {
        colCount = 2;
        colIdx = 0;
      } else if (blk.bbox.x >= colMid - 20) {
        colCount = 2;
        colIdx = 1;
      }
    }
    return {
      ...blk,
      pageNumber,
      columnCount: colCount,
      columnIndex: colIdx,
      coordinateGranularity: blk.coordinateGranularity ?? (blk.bbox ? coordinateGranularity : 'none'),
      fontSizeConfidence: blk.fontSizeConfidence ?? (blk.fontSizeEstimate ? 'estimated' : undefined),
      uncertain: isUncertain || undefined,
      uncertainReason: uncReason,
      fidelityStatus: blk.fidelityStatus ?? (isUncertain ? 'uncertain_crop' : 'reconstructed'),
    };
  });

  // Merge missing cropped diagrams/logos that aren't already represented by a Surya diagram block
  const inlineDiagrams = diagrams.filter(isInlineFigure);
  for (const diag of inlineDiagrams) {
    const existingBlock = out.find(
      (b) =>
        (b.kind === 'diagram' || b.kind === 'logo') &&
        b.bbox &&
        diag.bbox &&
        bboxOverlapRatio(b.bbox, diag.bbox) >= 0.35
    );
    if (existingBlock) {
      const hasCrop = Boolean(
        existingBlock.diagram?.dataUrl ||
          existingBlock.diagram?.originalCropDataUrl ||
          existingBlock.originalCropDataUrl
      );
      const diagCrop = diag.originalCropDataUrl ?? diag.dataUrl;
      if (!hasCrop && diagCrop) {
        existingBlock.originalCropDataUrl = diagCrop;
        existingBlock.cropBbox = existingBlock.cropBbox ?? diag.bbox ?? existingBlock.bbox;
        existingBlock.fidelityStatus = 'exact';
        existingBlock.diagram = {
          ...(existingBlock.diagram ?? diag),
          dataUrl: diag.dataUrl ?? diagCrop,
          originalCropDataUrl: diagCrop,
          storageRef: existingBlock.diagram?.storageRef ?? diag.storageRef,
          mimeType: existingBlock.diagram?.mimeType ?? diag.mimeType ?? 'image/png',
          vectorScene: existingBlock.diagram?.vectorScene ?? diag.vectorScene,
          width: existingBlock.diagram?.width ?? diag.width,
          height: existingBlock.diagram?.height ?? diag.height,
        };
      }
      continue;
    }

    // Replace text-only caption block if Surya rendered the diagram as caption text only
    const overlappingPlaceholderIdx = out.findIndex(
      (b) =>
        b.kind === 'diagram' &&
        !b.diagram &&
        b.bbox &&
        diag.bbox &&
        bboxOverlapRatio(b.bbox, diag.bbox) >= 0.3
    );
    const isLogo = isLogoAssetKind(diag.kind);
    const diagBlk: ReconstructedBlock = {
      id: `p${pageNumber}-${isLogo ? 'logo' : 'fig'}-${diag.id}`,
      kind: isLogo ? 'logo' : 'diagram',
      pageNumber,
      diagram: diag,
      text: diag.caption,
      bbox: diag.bbox,
      cropBbox: diag.bbox,
      originalCropDataUrl: diag.originalCropDataUrl ?? diag.dataUrl,
      coordinateGranularity: diag.bbox ? 'block' : 'none',
      fidelityStatus: 'exact',
    };

    if (overlappingPlaceholderIdx >= 0) {
      out[overlappingPlaceholderIdx] = diagBlk;
    } else if (diag.bbox) {
      const insertAt = out.findIndex((b) => b.bbox && b.bbox.y > diag.bbox!.y);
      if (insertAt >= 0) out.splice(insertAt, 0, diagBlk);
      else out.push(diagBlk);
    } else {
      out.push(diagBlk);
    }
  }

  // Merge visual bordered tables detected locally that weren't represented in Surya output
  for (const tbl of tables.filter((t) => Boolean(t.bbox))) {
    const covered = out.some(
      (b) => b.kind === 'table' && b.bbox && tbl.bbox && bboxOverlapRatio(b.bbox, tbl.bbox) >= 0.35
    );
    if (covered) continue;
    const tblBlk: ReconstructedBlock = {
      id: `p${pageNumber}-tbl-${tbl.id}`,
      kind: 'table',
      pageNumber,
      table: tbl,
      bbox: tbl.bbox,
      coordinateGranularity: tbl.bbox ? coordinateGranularity : 'none',
      fidelityStatus: tbl.uncertainStructure ? 'estimated' : 'reconstructed',
    };
    const insertAt = out.findIndex((b) => b.bbox && tbl.bbox && b.bbox.y > tbl.bbox.y);
    if (insertAt >= 0) out.splice(insertAt, 0, tblBlk);
    else out.push(tblBlk);
  }

  for (let i = 0; i < out.length; i += 1) {
    out[i].readingOrder = i + 1;
  }
  return out;
}

function findMatchingUncertain(
  text: string,
  uncertainSpans: UncertainSpan[],
  confidence?: number
): string | undefined {
  if (typeof confidence === 'number' && confidence > 0 && confidence < 52) {
    return `Low OCR line confidence (${Math.round(confidence)}%) — verify against original scan.`;
  }
  const lower = text.toLowerCase();
  const match = uncertainSpans.find(
    (u) => u.text.length >= 2 && lower.includes(u.text.toLowerCase())
  );
  return match?.reason;
}

/**
 * Text-based sequential layout reconstruction fallback (used for plain-text uploads,
 * edited text, or legacy pages lacking OCR/PDF coordinates).
 */
export function buildBlocksFromStructuredText(params: {
  pageNumber: number;
  text: string;
  tables?: ExtractedTable[];
  formulas?: ExtractedFormula[];
  diagrams?: ExtractedDiagramAsset[];
  headerLines?: string[];
  footerLines?: string[];
  uncertainSpans?: UncertainSpan[];
}): ReconstructedBlock[] {
  const {
    pageNumber,
    text,
    tables = [],
    formulas = [],
    diagrams = [],
    headerLines = [],
    footerLines = [],
    uncertainSpans = [],
  } = params;

  const inlineDiagrams = diagrams.filter(isInlineFigure);
  const blocks: ReconstructedBlock[] = [];
  let seq = 1;
  const nextId = (prefix: string) => `p${pageNumber}-${prefix}-${seq++}`;

  for (const h of headerLines) {
    const clean = sanitizeSingleLine(h, 140);
    if (clean) {
      blocks.push({
        id: nextId('hdr'),
        kind: 'header',
        pageNumber,
        text: clean,
        alignment: 'center',
      });
    }
  }

  const lines = text.split(/\r?\n/);
  const usedTableIds = new Set<string>();
  const textExtractedTables = extractTablesFromText(text, pageNumber);

  // Also keep track of captions consumed by visual tables
  const headerNorms = new Set(headerLines.map(normalizeCmp).filter(Boolean));
  const footerNorms = new Set(footerLines.map(normalizeCmp).filter(Boolean));

  let i = 0;
  while (i < lines.length) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed) {
      i += 1;
      continue;
    }

    const norm = normalizeCmp(trimmed);
    if (headerNorms.has(norm) || footerNorms.has(norm)) {
      i += 1;
      continue;
    }
    if (/^[+|┌┐└┘├┤┬┴┼─═\-_=.\s]+$/.test(trimmed) && /[-─═_|+]/.test(trimmed)) {
      i += 1;
      continue;
    }

    // Compute rough text indentation
    const leadingSpaces = raw.length - raw.trimStart().length;
    const indentLevel = leadingSpaces >= 6 ? 2 : leadingSpaces >= 2 ? 1 : 0;

    // 1. Inline pipe or tab table
    const parsedRow = parsePipeOrTabRow(trimmed);
    if (parsedRow.kind) {
      const collected: string[][] = [];
      let look = i;
      while (look < lines.length) {
        const lt = lines[look].trim();
        if (!lt) break;
        if (/^[+|┌┐└┘├┤┬┴┼─═\-_=.\s]+$/.test(lt) && /[-─═_|+]/.test(lt)) {
          look += 1;
          continue;
        }
        const nr = parsePipeOrTabRow(lt);
        if (nr.kind !== parsedRow.kind) break;
        if (isDividerCells(nr.cells)) {
          look += 1;
          continue;
        }
        collected.push(nr.cells);
        look += 1;
      }

      if (collected.length >= 2) {
        const colCount = Math.max(...collected.map((r) => r.length));
        const headers = Array.from({ length: colCount }, (_, ci) => collected[0][ci] ?? '');
        const rows = collected.slice(1).map((r) => Array.from({ length: colCount }, (_, ci) => r[ci] ?? ''));
        let caption: string | undefined;
        const prev = blocks[blocks.length - 1];
        if (
          prev &&
          (prev.kind === 'paragraph' || prev.kind === 'heading' || prev.kind === 'subheading') &&
          prev.text &&
          /^(?:table|tab\.?)\s*\d*\s*[:.\-\s]/i.test(prev.text)
        ) {
          caption = prev.text;
          blocks.pop();
        }
        const matched =
          matchExistingTable(headers, rows.length, tables, usedTableIds) ??
          matchExistingTable(headers, rows.length, textExtractedTables, usedTableIds);
        const tableObj =
          matched ??
          enrichExtractedTable(
            {
              id: `p${pageNumber}-tbl-${seq}`,
              pageNumber,
              caption,
              headers,
              rows,
            },
            { borderStyle: parsedRow.kind === 'pipe' ? 'bordered' : 'borderless' }
          );
        if (caption && !tableObj.caption) tableObj.caption = caption;
        blocks.push({
          id: nextId('tbl'),
          kind: 'table',
          pageNumber,
          table: tableObj,
        });
        i = look;
        continue;
      }
    }

    // 2. Spaced-column inline table matching one already detected by extractTablesFromText
    const spacedMatch = textExtractedTables.find(
      (tt) =>
        !usedTableIds.has(tt.id) &&
        tt.headers.length >= 2 &&
        tt.headers.every((h) => !h || trimmed.toLowerCase().includes(h.toLowerCase()))
    );
    if (spacedMatch && trimmed.split(/\s{2,}/).length >= 2) {
      usedTableIds.add(spacedMatch.id);
      let end = i + 1;
      const expectedRows = spacedMatch.rows.length;
      let consumed = 0;
      while (end < lines.length && consumed < expectedRows) {
        const lt = lines[end].trim();
        if (!lt) break;
        if (lt.split(/\s{2,}/).length >= 2) {
          consumed += 1;
          end += 1;
        } else {
          break;
        }
      }
      if (consumed > 0) {
        const richMatch = matchExistingTable(spacedMatch.headers, spacedMatch.rows.length, tables, usedTableIds) ?? spacedMatch;
        blocks.push({
          id: nextId('tbl'),
          kind: 'table',
          pageNumber,
          table: richMatch,
        });
        i = end;
        continue;
      }
    }

    // 3. Heading
    const headingLvl = detectHeadingLevel(trimmed);
    if (headingLvl !== null) {
      blocks.push({
        id: nextId('hdg'),
        kind: headingLvl === 3 ? 'subheading' : 'heading',
        headingLevel: headingLvl,
        pageNumber,
        text: trimmed.replace(/^#{1,3}\s+/, ''),
        alignment: headingLvl === 1 ? 'center' : 'left',
      });
      i += 1;
      continue;
    }

    // 4. Display equation
    if (isStandaloneEquationLine(trimmed)) {
      const stripped = trimmed.replace(/^\$\$?|\$\$?$/g, '').trim();
      const latex = convertRawEquationToLatex(stripped);
      const matchedF = formulas.find(
        (f) => f.latex.replace(/\s+/g, '') === latex.replace(/\s+/g, '')
      );
      blocks.push({
        id: nextId('math'),
        kind: 'formula',
        pageNumber,
        latex: matchedF?.latex ?? latex,
        text: stripped,
        displayMode: true,
        uncertain: matchedF?.uncertain,
        uncertainReason: matchedF?.uncertaintyReason,
      });
      i += 1;
      continue;
    }

    // 5. Question
    const qMatch = trimmed.match(/^((?:Q(?:uestion)?\s*)?\d+[.)]|Question\s+(?:One|Two|Three|Four|Five|Six|Seven|Eight|Nine|Ten|\d+)[:.)]?)\s+(.+)$/i);
    if (qMatch) {
      const parts = [qMatch[2]];
      let look = i + 1;
      while (look < lines.length) {
        const nt = lines[look].trim();
        if (!nt) break;
        if (parsePipeOrTabRow(nt).kind) break;
        if (detectHeadingLevel(nt) !== null) break;
        if (isStandaloneEquationLine(nt)) break;
        if (/^((?:Q(?:uestion)?\s*)?\d+[.)]|Question\s+\d+[:.)]?)\s+/i.test(nt)) break;
        if (/^(\([a-z0-9]{1,4}\)|[A-Ea-e][.)])\s+/.test(nt)) break;
        parts.push(nt);
        look += 1;
      }
      const qBody = parts.join(' ');
      blocks.push({
        id: nextId('q'),
        kind: 'question',
        pageNumber,
        label: qMatch[1],
        text: injectInlineLatexIntoText(qBody),
        indentLevel,
        uncertain: Boolean(findMatchingUncertain(qBody, uncertainSpans)),
        uncertainReason: findMatchingUncertain(qBody, uncertainSpans),
      });
      i = look;
      continue;
    }

    // 6. Sub-question / option (including compact 1(a) / 1a.)
    const combinedSubMatch = trimmed.match(
      /^(\d{1,3}[a-h][.)]|\d{1,3}\s*\([a-h]\)(?:\s*\((?:i{1,3}|iv|vi{0,3}|ix|x)\))?)\s+(.+)$/i
    );
    if (combinedSubMatch) {
      blocks.push({
        id: nextId('subq'),
        kind: 'subquestion',
        pageNumber,
        label: combinedSubMatch[1],
        text: injectInlineLatexIntoText(combinedSubMatch[2]),
        indentLevel: Math.max(1, indentLevel),
        uncertain: Boolean(findMatchingUncertain(combinedSubMatch[2], uncertainSpans)),
        uncertainReason: findMatchingUncertain(combinedSubMatch[2], uncertainSpans),
      });
      i += 1;
      continue;
    }

    const subMatch = trimmed.match(/^(\([a-z0-9]{1,4}\)|[A-Ea-e][.)]|[ivxlcdm]{1,4}[.)])\s+(.+)$/);
    if (subMatch) {
      blocks.push({
        id: nextId('subq'),
        kind: 'subquestion',
        pageNumber,
        label: subMatch[1],
        text: injectInlineLatexIntoText(subMatch[2]),
        indentLevel: Math.max(1, indentLevel),
        uncertain: Boolean(findMatchingUncertain(subMatch[2], uncertainSpans)),
        uncertainReason: findMatchingUncertain(subMatch[2], uncertainSpans),
      });
      i += 1;
      continue;
    }

    // 7. Paragraph block
    const paraParts = [trimmed];
    let pLook = i + 1;
    while (pLook < lines.length) {
      const nt = lines[pLook].trim();
      if (!nt) break;
      if (parsePipeOrTabRow(nt).kind) break;
      if (detectHeadingLevel(nt) !== null) break;
      if (isStandaloneEquationLine(nt)) break;
      if (/^((?:Q(?:uestion)?\s*)?\d+[.)]|Question\s+\d+[:.)]?)\s+/i.test(nt)) break;
      if (/^(\([a-z0-9]{1,4}\)|[A-Ea-e][.)])\s+/.test(nt)) break;
      paraParts.push(nt);
      pLook += 1;
    }
    const body = paraParts.join(' ');
    blocks.push({
      id: nextId('p'),
      kind: 'paragraph',
      pageNumber,
      text: injectInlineLatexIntoText(body),
      indentLevel,
      uncertain: Boolean(findMatchingUncertain(body, uncertainSpans)),
      uncertainReason: findMatchingUncertain(body, uncertainSpans),
    });
    i = pLook;
  }

  // Place any inline diagrams/logos cleanly near their matching caption reference or appended
  for (const diag of inlineDiagrams) {
    const isLogo = isLogoAssetKind(diag.kind);
    const figNumMatch = diag.caption.match(/\b(?:figure|fig\.?|diagram)\s*(\d+)/i);
    const figNeedle = figNumMatch ? new RegExp(`\\b(?:figure|fig\\.?|diagram)\\s*${figNumMatch[1]}\\b`, 'i') : null;
    const insertIdx = figNeedle
      ? blocks.findIndex((b) => b.text && figNeedle.test(b.text))
      : -1;
    const figBlock: ReconstructedBlock = {
      id: nextId(isLogo ? 'logo' : 'fig'),
      kind: isLogo ? 'logo' : 'diagram',
      pageNumber,
      diagram: diag,
      text: diag.caption,
      bbox: diag.bbox,
      cropBbox: diag.bbox,
      originalCropDataUrl: diag.originalCropDataUrl ?? diag.dataUrl,
      coordinateGranularity: diag.bbox ? 'block' : 'none',
      fidelityStatus: diag.originalCropDataUrl || diag.dataUrl ? 'exact' : 'estimated',
    };
    if (isLogo) {
      blocks.unshift(figBlock);
    } else if (insertIdx >= 0) {
      blocks.splice(insertIdx + 1, 0, figBlock);
    } else {
      blocks.push(figBlock);
    }
  }

  for (const f of footerLines) {
    const clean = sanitizeSingleLine(f, 140);
    if (clean) {
      blocks.push({
        id: nextId('ftr'),
        kind: 'footer',
        pageNumber,
        text: clean,
        alignment: 'center',
      });
    }
  }

  for (let bi = 0; bi < blocks.length; bi += 1) {
    blocks[bi].readingOrder = bi + 1;
    if (!blocks[bi].coordinateGranularity) {
      blocks[bi].coordinateGranularity = blocks[bi].bbox ? 'block' : 'none';
    }
  }

  return blocks;
}

/**
 * Rebuilds page text and ReconstructedBlock arrays when an admin edits extractedText
 * so the rendered preview and student catalog stay faithful to edits.
 */
export function rebuildPagesFromEditedText(
  existingPages: ExtractedPageContent[],
  editedText: string
): ExtractedPageContent[] {
  const sanitized = sanitizePlainText(editedText, 120_000);
  if (existingPages.length <= 1) {
    const basePage: ExtractedPageContent = existingPages[0] ?? {
      pageNumber: 1,
      text: sanitized,
      wordCount: 0,
      ocrApplied: false,
      ocrConfidence: null,
      diagrams: [],
      tables: [],
      formulas: [],
      warnings: [],
    };
    const nextText = sanitizePlainText(sanitized, 40_000);
    const rebuiltBlocks = buildBlocksFromStructuredText({
      pageNumber: basePage.pageNumber,
      text: nextText,
      tables: basePage.tables,
      formulas: basePage.formulas,
      diagrams: basePage.diagrams,
      headerLines: basePage.headerLines,
      footerLines: basePage.footerLines,
      uncertainSpans: basePage.uncertainSpans,
    });
    const rebuiltTables = rebuiltBlocks
      .filter((b) => b.kind === 'table' && b.table)
      .map((b) => b.table!);
    return [
      {
        ...basePage,
        text: nextText,
        wordCount: nextText.split(/\s+/).filter(Boolean).length,
        charCount: nextText.replace(/\s+/g, '').length,
        tables: rebuiltTables,
        blocks: rebuiltBlocks,
      },
    ];
  }

  // Multi-page split on "--- Page N ---"
  const markerRegex = /^---\s*Page\s+(\d+)\s*---\s*$/gim;
  const sections = new Map<number, string>();
  const matches = Array.from(sanitized.matchAll(markerRegex));
  if (matches.length >= 2) {
    for (let i = 0; i < matches.length; i += 1) {
      const pageNum = Number(matches[i][1]);
      const start = (matches[i].index ?? 0) + matches[i][0].length;
      const end = i + 1 < matches.length ? matches[i + 1].index ?? sanitized.length : sanitized.length;
      sections.set(pageNum, sanitized.slice(start, end).trim());
    }
    return existingPages.map((pg) => {
      const nextText = sections.get(pg.pageNumber) ?? pg.text;
      const rebuiltBlocks = buildBlocksFromStructuredText({
        pageNumber: pg.pageNumber,
        text: nextText,
        tables: pg.tables,
        formulas: pg.formulas,
        diagrams: pg.diagrams,
        headerLines: pg.headerLines,
        footerLines: pg.footerLines,
        uncertainSpans: pg.uncertainSpans,
      });
      const rebuiltTables = rebuiltBlocks
        .filter((b) => b.kind === 'table' && b.table)
        .map((b) => b.table!);
      return {
        ...pg,
        text: nextText,
        wordCount: nextText.split(/\s+/).filter(Boolean).length,
        charCount: nextText.replace(/\s+/g, '').length,
        tables: rebuiltTables,
        blocks: rebuiltBlocks,
      };
    });
  }

  return existingPages;
}
