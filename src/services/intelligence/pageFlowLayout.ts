import type { ExtractedPageContent, ReconstructedBlock } from '../../core/types';

/**
 * Turns OCR blocks (each with a bounding box) into a collision-free reading flow
 * that keeps the arrangement of the scanned page:
 *
 *  1. Duplicate / overlapping blocks (e.g. the same region recognised once as text
 *     and again as a formula, or text sitting on top of a table) are merged so the
 *     same content is never drawn twice on top of itself.
 *  2. The page is cut into horizontal bands: full-width bands (headers, tables,
 *     instructions) and two-column bands (exam questions on the left and right).
 *  3. Inside each band blocks are grouped into rows. Blocks that really sit side by
 *     side stay side by side; blocks that are stacked are placed one under the other
 *     with the original vertical gap and left indent.
 *
 * Nothing is absolutely positioned, so text can never collide, whatever the OCR
 * boxes look like.
 */

export interface FlowItem {
  block: ReconstructedBlock;
  /** Page units. */
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FlowRow {
  items: FlowItem[];
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  /** Vertical gap to the previous row in page units (never negative). */
  gapBefore: number;
}

export interface FlowBand {
  kind: 'full' | 'columns' | 'letterhead';
  /** Rows of a full-width band. */
  rows: FlowRow[];
  /** Rows of the left / right column of a two-column band. */
  left: FlowRow[];
  right: FlowRow[];
  /** Optional logo + stacked centered headings when logo sits beside university header. */
  letterheadLogo?: FlowItem;
  letterheadSide?: 'left' | 'right';
  letterheadRows?: FlowRow[];
  y0: number;
  y1: number;
  gapBefore: number;
  /** Horizontal span (page units) used to compute indents. */
  contentX0: number;
  contentX1: number;
  leftSpan: { x0: number; x1: number };
  rightSpan: { x0: number; x1: number };
  /** True when a vertical column divider rule runs between left and right columns. */
  hasVerticalDivider?: boolean;
}

export interface PageFlowPlan {
  pageWidth: number;
  pageHeight: number;
  contentX0: number;
  contentX1: number;
  bands: FlowBand[];
  droppedBlockIds: string[];
  twoColumn: boolean;
  /** Blocks without coordinates, kept in reading order after the positioned flow. */
  unpositioned: ReconstructedBlock[];
}

type Box = { x: number; y: number; width: number; height: number };

const hasBox = (block: ReconstructedBlock): block is ReconstructedBlock & { bbox: Box } => {
  const b = block.bbox;
  return Boolean(b && Number.isFinite(b.x) && Number.isFinite(b.y) && b.width > 0 && b.height > 0);
};

const norm = (value: string | undefined) => (value || '').toLowerCase().replace(/[^a-z0-9]+/g, '');

function blockText(block: ReconstructedBlock): string {
  if (block.kind === 'table' && block.table) {
    return norm([...(block.table.headers || []), ...(block.table.rows || []).flat()].join(' '));
  }
  if (block.kind === 'formula') return norm(block.text || block.latex);
  return norm(block.text || block.label);
}

function intersectionArea(a: Box, b: Box): number {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

/** Share of the smaller box that is covered by the other box. */
function overlapOfSmaller(a: Box, b: Box): number {
  const smaller = Math.min(a.width * a.height, b.width * b.height);
  return smaller > 0 ? intersectionArea(a, b) / smaller : 0;
}

/** True when the LaTeX carries real maths (not just text typeset as a formula). */
export function isRealMath(latex: string | undefined): boolean {
  if (!latex) return false;
  return /\\(frac|sqrt|int|sum|lim|prod|begin|partial|infty|cdot|times|leq|geq|neq|vec|hat|sin|cos|tan|log|ln)|[\^_]\{?|=/.test(latex)
    && !/^\\?(text|mathrm)\{[^}]*\}$/.test(latex.trim());
}

function priority(block: ReconstructedBlock): number {
  if (block.kind === 'table') return 5;
  if (block.kind === 'diagram' || block.kind === 'logo') return 4;
  if (block.kind === 'formula') return isRealMath(block.latex) ? 3.5 : 2;
  return 3;
}

function isRenderable(block: ReconstructedBlock): boolean {
  if (block.kind === 'rule') return Boolean(block.bbox);
  if (block.kind === 'table') return Boolean(block.table);
  if (block.kind === 'diagram' || block.kind === 'logo') {
    return Boolean(block.diagram?.dataUrl || block.diagram?.originalCropDataUrl || block.originalCropDataUrl || block.text?.trim());
  }
  if (block.kind === 'formula') return Boolean((block.latex || block.text || '').trim());
  return Boolean((block.text || block.label || '').trim());
}

/**
 * Removes blocks that draw the same content as another block on the same spot.
 * Blocks are only dropped when their content is genuinely contained in the block
 * that covers them; overlapping blocks with different content are kept (they are
 * stacked by the flow instead), so no text is lost.
 */
export function dedupeOverlappingBlocks(blocks: ReconstructedBlock[]): {
  kept: ReconstructedBlock[];
  droppedIds: string[];
} {
  const positioned = blocks.filter(hasBox);
  const order = [...positioned].sort((a, b) => priority(b) - priority(a) || blockText(b).length - blockText(a).length);
  const kept: ReconstructedBlock[] = [];
  const droppedIds: string[] = [];

  for (const candidate of order) {
    const cText = blockText(candidate);
    let duplicate = false;

    for (const winner of kept) {
      const cb = candidate.bbox!;
      const wb = winner.bbox!;
      if (overlapOfSmaller(cb, wb) < 0.5) continue;
      const wText = blockText(winner);

      const contained = cText.length > 0 && (wText.includes(cText) || (wText.length > 0 && cText.includes(wText) && cText.length <= wText.length * 1.15));

      if (winner.kind === 'table') {
        duplicate = contained || !cText;
      } else if (winner.kind === 'diagram' || winner.kind === 'logo') {
        // Words that belong to a picture (labels, caption inside the crop).
        duplicate = (candidate.text || '').trim().length <= 40 && candidate.kind !== 'table' && candidate.kind !== 'diagram';
      } else if (winner.kind === 'formula' && candidate.kind !== 'formula') {
        // Real maths wins over the garbled text read from the same region.
        duplicate = isRealMath(winner.latex);
      } else if (candidate.kind === 'formula') {
        // Plain text wins over a formula that merely retypesets the same words.
        duplicate = !isRealMath(candidate.latex) || contained;
      } else {
        duplicate = contained;
      }
      if (duplicate) break;
    }

    if (duplicate) droppedIds.push(candidate.id);
    else kept.push(candidate);
  }

  return { kept, droppedIds };
}

const rowSpan = (items: FlowItem[]) => ({
  x0: Math.min(...items.map(i => i.x)),
  x1: Math.max(...items.map(i => i.x + i.width)),
  y0: Math.min(...items.map(i => i.y)),
  y1: Math.max(...items.map(i => i.y + i.height)),
});

/** Two items belong to the same row only if they are truly side by side. */
function sideBySide(a: FlowItem, b: FlowItem): boolean {
  const yOverlap = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  const minH = Math.min(a.height, b.height);
  if (minH <= 0 || yOverlap < minH * 0.5) return false;
  const xOverlap = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const minW = Math.min(a.width, b.width);
  return xOverlap < minW * 0.2;
}

export function buildRows(items: FlowItem[]): FlowRow[] {
  const sorted = [...items].sort((a, b) => a.y - b.y || a.x - b.x);
  const groups: FlowItem[][] = [];
  for (const item of sorted) {
    const last = groups[groups.length - 1];
    if (last && last.every(existing => sideBySide(existing, item))) last.push(item);
    else groups.push([item]);
  }
  const rows: FlowRow[] = [];
  let prevBottom: number | null = null;
  for (const group of groups) {
    group.sort((a, b) => a.x - b.x);
    const span = rowSpan(group);
    rows.push({
      items: group,
      ...span,
      gapBefore: prevBottom === null ? 0 : Math.max(0, span.y0 - prevBottom),
    });
    prevBottom = Math.max(prevBottom ?? span.y1, span.y1);
  }
  return rows;
}

type Side = 'full' | 'left' | 'right';

export function planPageFlow(page: ExtractedPageContent): PageFlowPlan {
  const pageWidth = Math.max(1, page.pageWidth || page.sourcePageWidth || 794);
  const pageHeight = Math.max(1, page.pageHeight || page.sourcePageHeight || Math.round(pageWidth * 1.4142));
  const rawBlocks: ReconstructedBlock[] = [...(page.blocks || [])];

  // Synthesize standalone horizontal divider rules from detected geometric shapes
  // unless an equivalent rule block or underlined text heading already covers them.
  if (page.shapes && page.shapes.length > 0 && rawBlocks.length > 0) {
    const positionedXs = rawBlocks.filter(hasBox).map((b) => b.bbox);
    const estW = positionedXs.length > 0
      ? Math.max(...positionedXs.map((b) => b.x + b.width)) - Math.min(...positionedXs.map((b) => b.x))
      : pageWidth * 0.82;
    const containerBlocks = rawBlocks.filter(
      (b) => (b.kind === 'table' || b.kind === 'diagram' || b.kind === 'logo') && b.bbox
    );
    const underlinedTextBlocks = rawBlocks.filter((b) => b.underline && b.bbox);
    const existingRuleBlocks = rawBlocks.filter((b) => b.kind === 'rule' && b.bbox);

    for (const shape of page.shapes) {
      if (shape.kind !== 'hline' && shape.kind !== 'double_rule') continue;
      if (shape.bbox.width < Math.max(120, estW * 0.35)) continue;

      const insideContainer = containerBlocks.some((c) => {
        const cb = c.bbox!;
        return (
          shape.bbox.y >= cb.y - 4 &&
          shape.bbox.y <= cb.y + cb.height + 4 &&
          shape.bbox.x >= cb.x - 10 &&
          shape.bbox.x + shape.bbox.width <= cb.x + cb.width + 10
        );
      });
      if (insideContainer) continue;

      const isTextUnderline = underlinedTextBlocks.some((u) => {
        const ub = u.bbox!;
        return (
          Math.abs(shape.bbox.y - (ub.y + ub.height)) <= 16 &&
          shape.bbox.width <= ub.width + 45
        );
      });
      if (isTextUnderline) continue;

      const alreadyRule = existingRuleBlocks.some(
        (rb) => Math.abs(rb.bbox!.y - shape.bbox.y) <= 16
      );
      if (alreadyRule) continue;

      rawBlocks.push({
        id: `flow-${shape.id}`,
        kind: 'rule',
        pageNumber: page.pageNumber,
        underline: shape.kind === 'double_rule',
        bbox: shape.bbox,
        alignment: 'center',
      });
    }
  }

  const renderable = rawBlocks.filter(isRenderable);
  const { kept, droppedIds } = dedupeOverlappingBlocks(renderable);
  const unpositioned = renderable
    .filter(block => !hasBox(block))
    .sort((a, b) => (a.readingOrder ?? 0) - (b.readingOrder ?? 0));

  const items: FlowItem[] = kept.map(block => {
    const b = block.bbox!;
    return {
      block,
      x: Math.max(0, b.x),
      y: Math.max(0, b.y),
      width: Math.min(pageWidth, b.width),
      height: b.height,
    };
  });

  if (!items.length) {
    return { pageWidth, pageHeight, contentX0: 0, contentX1: pageWidth, bands: [], droppedBlockIds: droppedIds, twoColumn: false, unpositioned };
  }

  const contentX0 = Math.min(...items.map(i => i.x));
  const contentX1 = Math.min(pageWidth, Math.max(...items.map(i => i.x + i.width)));
  const mid = (contentX0 + contentX1) / 2;
  const contentW = Math.max(1, contentX1 - contentX0);
  const gutter = Math.max(8, contentW * 0.04);

  // Detect upper-left / upper-right university logo sitting beside stacked centered/wide headings
  let letterheadBand: FlowBand | null = null;
  let bodyItems = items;
  const topLogo = items.find(
    (i) => i.block.kind === 'logo' && i.y <= pageHeight * 0.25 && i.width <= contentW * 0.42
  );
  if (topLogo) {
    const logoOnLeft = topLogo.x + topLogo.width / 2 < mid;
    const companions = items.filter((it) => {
      if (it === topLogo) return false;
      if (it.block.kind !== 'heading' && it.block.kind !== 'subheading' && it.block.kind !== 'header' && it.block.kind !== 'paragraph') {
        return false;
      }
      const withinY = it.y <= topLogo.y + topLogo.height + 28 && it.y + it.height >= topLogo.y - 20;
      if (!withinY) return false;
      return logoOnLeft
        ? it.x >= topLogo.x + topLogo.width - 12 || it.x + it.width > mid
        : it.x + it.width <= topLogo.x + 12 || it.x < mid;
    });
    if (companions.length >= 1) {
      const lhSet = new Set<FlowItem>([topLogo, ...companions]);
      const lhAll = items.filter((it) => lhSet.has(it));
      const span = rowSpan(lhAll);
      letterheadBand = {
        kind: 'letterhead',
        rows: [],
        left: [],
        right: [],
        letterheadLogo: topLogo,
        letterheadSide: logoOnLeft ? 'left' : 'right',
        letterheadRows: buildRows(companions),
        y0: span.y0,
        y1: span.y1,
        gapBefore: 0,
        contentX0,
        contentX1,
        leftSpan: { x0: contentX0, x1: mid },
        rightSpan: { x0: mid, x1: contentX1 },
      };
      bodyItems = items.filter((it) => !lhSet.has(it));
    }
  }

  if (bodyItems.length === 0 && letterheadBand) {
    return {
      pageWidth,
      pageHeight,
      contentX0,
      contentX1,
      bands: [letterheadBand],
      droppedBlockIds: droppedIds,
      twoColumn: false,
      unpositioned,
    };
  }

  const sideOf = (item: FlowItem): Side => {
    if (item.block.kind === 'rule' && item.width >= contentW * 0.45) return 'full';
    const x1 = item.x + item.width;
    if (item.width >= contentW * 0.6) return 'full';
    if (item.block.kind === 'table' && item.width >= contentW * 0.5) return 'full';
    if (item.x < mid - gutter * 1.5 && x1 > mid + gutter * 1.5) return 'full';
    if (
      item.block.columnCount === 2 &&
      (item.block.columnIndex === 0 || item.block.columnIndex === 1) &&
      item.width < contentW * 0.58
    ) {
      return item.block.columnIndex === 0 ? 'left' : 'right';
    }
    return item.x + item.width / 2 < mid ? 'left' : 'right';
  };

  const sides = new Map<FlowItem, Side>(bodyItems.map(i => [i, sideOf(i)]));
  const leftItems = bodyItems.filter(i => sides.get(i) === 'left');
  const rightItems = bodyItems.filter(i => sides.get(i) === 'right');
  const verticallyShared = leftItems.some(l => rightItems.some(r => Math.min(l.y + l.height, r.y + r.height) > Math.max(l.y, r.y)));
  const twoColumn = leftItems.length >= 2 && rightItems.length >= 2 && verticallyShared;

  if (!twoColumn) {
    const rows = buildRows(bodyItems);
    const span = rowSpan(bodyItems);
    const fullBand: FlowBand = {
      kind: 'full', rows, left: [], right: [], y0: span.y0, y1: span.y1,
      gapBefore: letterheadBand ? Math.max(0, span.y0 - letterheadBand.y1) : 0,
      contentX0, contentX1,
      leftSpan: { x0: contentX0, x1: mid }, rightSpan: { x0: mid, x1: contentX1 },
    };
    return {
      pageWidth, pageHeight, contentX0, contentX1, twoColumn: false, droppedBlockIds: droppedIds, unpositioned,
      bands: letterheadBand ? [letterheadBand, fullBand] : [fullBand],
    };
  }

  const leftSpan = { x0: contentX0, x1: mid - gutter / 2 };
  const rightSpan = { x0: mid + gutter / 2, x1: contentX1 };

  const ordered = [...bodyItems].sort((a, b) => a.y - b.y || a.x - b.x);
  const bandsRaw: Array<{ kind: 'full' | 'columns'; items: FlowItem[] }> = [];
  for (const item of ordered) {
    const kind = sides.get(item) === 'full' ? 'full' : 'columns';
    const last = bandsRaw[bandsRaw.length - 1];
    if (last && last.kind === kind) last.items.push(item);
    else bandsRaw.push({ kind, items: [item] });
  }

  const vLines = (page.shapes || []).filter((s) => s.kind === 'vline' && Math.abs(s.bbox.x - mid) <= contentW * 0.12);
  const bands: FlowBand[] = letterheadBand ? [letterheadBand] : [];
  let prevBottom: number | null = letterheadBand ? letterheadBand.y1 : null;
  for (const raw of bandsRaw) {
    const span = rowSpan(raw.items);
    const hasVerticalDivider =
      raw.kind === 'columns' &&
      vLines.some((vl) => {
        const oy = Math.min(span.y1, vl.bbox.y + vl.bbox.height) - Math.max(span.y0, vl.bbox.y);
        return oy >= Math.min(40, (span.y1 - span.y0) * 0.25);
      });
    const band: FlowBand = {
      kind: raw.kind,
      rows: raw.kind === 'full' ? buildRows(raw.items) : [],
      left: raw.kind === 'columns' ? buildRows(raw.items.filter(i => sides.get(i) === 'left')) : [],
      right: raw.kind === 'columns' ? buildRows(raw.items.filter(i => sides.get(i) === 'right')) : [],
      y0: span.y0, y1: span.y1,
      gapBefore: prevBottom === null ? 0 : Math.max(0, span.y0 - prevBottom),
      contentX0, contentX1, leftSpan, rightSpan,
      hasVerticalDivider: hasVerticalDivider || undefined,
    };
    bands.push(band);
    prevBottom = Math.max(prevBottom ?? span.y1, span.y1);
  }

  return { pageWidth, pageHeight, contentX0, contentX1, bands, droppedBlockIds: droppedIds, twoColumn: true, unpositioned };
}
