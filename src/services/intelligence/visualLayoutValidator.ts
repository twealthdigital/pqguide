import type {
  ExtractedPageContent,
  NormalizedRect,
  PageLayoutElementIR,
  PageLayoutIR,
  ReconstructedBlock,
  VisualLayoutValidationReport,
} from '../../core/types';

function clamp(n: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, n));
}

export function toNormalizedRect(
  bbox: { x: number; y: number; width: number; height: number } | undefined,
  pageWidth: number,
  pageHeight: number
): NormalizedRect | undefined {
  if (!bbox || pageWidth <= 0 || pageHeight <= 0) return undefined;
  return {
    x: Math.round(clamp((bbox.x / pageWidth) * 1000, 0, 1000) * 10) / 10,
    y: Math.round(clamp((bbox.y / pageHeight) * 1000, 0, 1000) * 10) / 10,
    width: Math.round(clamp((bbox.width / pageWidth) * 1000, 1, 1000) * 10) / 10,
    height: Math.round(clamp((bbox.height / pageHeight) * 1000, 1, 1000) * 10) / 10,
  };
}

function overlapShareOfSmaller(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number }
): number {
  const ix0 = Math.max(a.x, b.x);
  const iy0 = Math.max(a.y, b.y);
  const ix1 = Math.min(a.x + a.width, b.x + b.width);
  const iy1 = Math.min(a.y + a.height, b.y + b.height);
  if (ix1 <= ix0 || iy1 <= iy0) return 0;
  const inter = (ix1 - ix0) * (iy1 - iy0);
  const smaller = Math.max(1, Math.min(a.width * a.height, b.width * b.height));
  return inter / smaller;
}

function hasBalancedBraces(expr: string): boolean {
  let depth = 0;
  for (let i = 0; i < expr.length; i += 1) {
    if (expr[i] === '\\') {
      i += 1;
      continue;
    }
    if (expr[i] === '{') depth += 1;
    else if (expr[i] === '}') {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

function countMathIssues(block: ReconstructedBlock): number {
  if (block.kind === 'formula') {
    const latex = (block.latex || '').trim();
    if (!latex) return 1;
    return hasBalancedBraces(latex) ? 0 : 1;
  }
  const text = block.text || '';
  if (!text.includes('$')) return 0;
  let singleDollars = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\\' && text[i + 1] === '$') {
      i += 1;
      continue;
    }
    if (text[i] === '$') singleDollars += 1;
  }
  if (singleDollars % 2 !== 0) return 1;
  const spans = Array.from(text.matchAll(/\$([^$]+)\$/g));
  let bad = 0;
  for (const sp of spans) {
    if (!hasBalancedBraces(sp[1])) bad += 1;
  }
  return bad;
}

function inferHeadingLevelFromText(block: ReconstructedBlock): 1 | 2 | 3 {
  if (block.headingLevel === 1 || block.headingLevel === 2 || block.headingLevel === 3) {
    return block.headingLevel;
  }
  const t = (block.text || '').trim();
  if (/^(?:university|polytechnic|college|institute)\b/i.test(t) || block.kind === 'heading') {
    if (/^(?:faculty|department|school|session|semester)\b/i.test(t)) return 2;
    return 1;
  }
  if (/^(?:faculty|department|school|section|part)\b/i.test(t)) return 2;
  return 3;
}

/**
 * Produces normalized coordinates, visual layout IR, relationship links,
 * typography hierarchy calibration, and post-reconstruction self-validation &
 * auto-correction for a single scanned or digital page.
 */
export function validateAndCorrectVisualLayout(
  page: ExtractedPageContent
): ExtractedPageContent {
  const pageWidth = Math.max(1, page.pageWidth || page.sourcePageWidth || 794);
  const pageHeight = Math.max(
    1,
    page.pageHeight || page.sourcePageHeight || Math.round(pageWidth * 1.4142)
  );
  const corrections: string[] = [];
  const warnings: string[] = [];

  const rawBlocks = [...(page.blocks ?? [])].map((b) => ({ ...b }));
  const diagOrLogoBoxes = rawBlocks
    .filter((b) => (b.kind === 'diagram' || b.kind === 'logo') && b.bbox)
    .map((b) => b.bbox!);

  // 1. Clamp out-of-bounds boxes & remove spurious tables enclosing diagrams/logos
  let outOfBoundsCount = 0;
  let spuriousTableCount = 0;
  const blocks: ReconstructedBlock[] = [];

  for (const b of rawBlocks) {
    if (b.bbox) {
      const cx = clamp(b.bbox.x, 0, Math.max(0, pageWidth - 1));
      const cy = clamp(b.bbox.y, 0, Math.max(0, pageHeight - 1));
      const cw = clamp(b.bbox.width, 1, Math.max(1, pageWidth - cx));
      const ch = clamp(b.bbox.height, 1, Math.max(1, pageHeight - cy));
      if (cx !== b.bbox.x || cy !== b.bbox.y || cw !== b.bbox.width || ch !== b.bbox.height) {
        outOfBoundsCount += 1;
        b.bbox = { x: Math.round(cx), y: Math.round(cy), width: Math.round(cw), height: Math.round(ch) };
      }
    }

    if (b.kind === 'table' && b.bbox && diagOrLogoBoxes.some((db) => overlapShareOfSmaller(b.bbox!, db) >= 0.55)) {
      const fromVision = b.id.startsWith('gv-') || b.table?.id.startsWith('gv-');
      if (!fromVision) {
        spuriousTableCount += 1;
        continue;
      }
    }
    blocks.push(b);
  }
  if (outOfBoundsCount > 0) corrections.push(`clamped_${outOfBoundsCount}_out_of_bounds_boxes`);
  if (spuriousTableCount > 0) corrections.push(`removed_${spuriousTableCount}_spurious_diagram_tables`);

  // 2. Synthesize standalone horizontal/double rules from geometric shapes if absent from blocks
  const shapes = page.shapes ?? [];
  if (shapes.length > 0 && blocks.length > 0) {
    const posBoxes = blocks.filter((b) => b.bbox).map((b) => b.bbox!);
    const estW =
      posBoxes.length > 0
        ? Math.max(...posBoxes.map((bx) => bx.x + bx.width)) - Math.min(...posBoxes.map((bx) => bx.x))
        : pageWidth * 0.8;
    const containerBoxes = blocks
      .filter((b) => (b.kind === 'table' || b.kind === 'diagram' || b.kind === 'logo') && b.bbox)
      .map((b) => b.bbox!);
    const underlinedBoxes = blocks.filter((b) => b.underline && b.bbox).map((b) => b.bbox!);
    const existingRuleYs = blocks.filter((b) => b.kind === 'rule' && b.bbox).map((b) => b.bbox!.y);

    let addedRules = 0;
    for (const sh of shapes) {
      if (sh.kind !== 'hline' && sh.kind !== 'double_rule') continue;
      if (sh.bbox.width < Math.max(120, estW * 0.35)) continue;
      const inContainer = containerBoxes.some(
        (cb) =>
          sh.bbox.y >= cb.y - 4 &&
          sh.bbox.y <= cb.y + cb.height + 4 &&
          sh.bbox.x >= cb.x - 10 &&
          sh.bbox.x + sh.bbox.width <= cb.x + cb.width + 10
      );
      if (inContainer) continue;
      const isUnderline = underlinedBoxes.some(
        (ub) => Math.abs(sh.bbox.y - (ub.y + ub.height)) <= 16 && sh.bbox.width <= ub.width + 45
      );
      if (isUnderline) continue;
      if (existingRuleYs.some((ry) => Math.abs(ry - sh.bbox.y) <= 16)) continue;

      blocks.push({
        id: `ir-${sh.id}`,
        kind: 'rule',
        pageNumber: page.pageNumber,
        underline: sh.kind === 'double_rule',
        bbox: { ...sh.bbox },
        alignment: 'center',
        coordinateGranularity: 'block',
        fidelityStatus: 'reconstructed',
      });
      existingRuleYs.push(sh.bbox.y);
      addedRules += 1;
    }
    if (addedRules > 0) corrections.push(`synthesized_${addedRules}_shape_rules`);
  }

  // Sort deterministically if any new blocks were added without readingOrder
  blocks.sort((a, b) => {
    const ao = a.readingOrder ?? Number.MAX_SAFE_INTEGER;
    const bo = b.readingOrder ?? Number.MAX_SAFE_INTEGER;
    if (ao !== bo) return ao - bo;
    return (a.bbox?.y ?? 0) - (b.bbox?.y ?? 0);
  });

  // 3. Typography hierarchy, font-size calibration, normalized coords, & semantic relationships
  const bodyHeights = blocks
    .filter((b) => (b.kind === 'paragraph' || b.kind === 'question' || b.kind === 'subquestion') && b.bbox && b.bbox.height > 8 && (b.text || '').length < 95)
    .map((b) => b.bbox!.height);
  const sortedH = [...bodyHeights].sort((a, b) => a - b);
  const medianBodyLineH = sortedH.length > 0 ? sortedH[Math.floor(sortedH.length / 2)] : Math.round(pageWidth * 0.017);
  const baseBodyPt = Math.max(9.5, Math.min(15, Math.round(medianBodyLineH * 0.72 * 10) / 10));

  const positionedLeft = blocks.filter((b) => b.bbox && b.kind !== 'logo').map((b) => b.bbox!.x);
  const contentX0 = positionedLeft.length > 0 ? Math.min(...positionedLeft) : 0;
  const contentX1 = positionedLeft.length > 0
    ? Math.max(...blocks.filter((b) => b.bbox).map((b) => b.bbox!.x + b.bbox!.width))
    : pageWidth;
  const midX = (contentX0 + contentX1) / 2;

  const topLogos = blocks.filter(
    (b) => b.kind === 'logo' && b.bbox && b.bbox.y <= pageHeight * 0.25
  );
  const diagramAssets = (page.diagrams ?? []).filter(
    (d) => !d.id.startsWith('scan-sheet') && d.kind !== 'logo' && d.kind !== 'seal' && d.kind !== 'icon'
  );
  const cleanTables = (page.tables ?? []).filter(
    (t) => !diagOrLogoBoxes.some((db) => t.bbox && overlapShareOfSmaller(t.bbox, db) >= 0.55) || t.id.startsWith('gv-')
  );

  let activeQuestionBlock: ReconstructedBlock | null = null;
  let overlappingTextCount = 0;
  let unpositionedCount = 0;
  let missingAssetCropsCount = 0;
  let mathBalanceIssuesCount = 0;
  let prevBottomY: number | null = null;

  const elements: PageLayoutElementIR[] = [];

  for (let i = 0; i < blocks.length; i += 1) {
    const blk = blocks[i];
    blk.readingOrder = i;

    if (!blk.bbox || blk.bbox.width <= 0 || blk.bbox.height <= 0) {
      if (blk.kind !== 'page_number') unpositionedCount += 1;
    } else {
      blk.normalizedBbox = toNormalizedRect(blk.bbox, pageWidth, pageHeight);
    }

    if ((blk.kind === 'heading' || blk.kind === 'subheading') && !blk.headingLevel) {
      blk.headingLevel = inferHeadingLevelFromText(blk);
    }

    // Calibrate distinct visual font sizes across headings & body
    if (!blk.fontSizeEstimate || blk.fontSizeEstimate <= 0) {
      const lvl = blk.headingLevel;
      if (blk.kind === 'heading' && lvl === 1) {
        blk.fontSizeEstimate = Math.round(Math.max(baseBodyPt * 1.45, Math.min(26, (blk.bbox?.height ?? baseBodyPt * 1.6) * 0.78)) * 10) / 10;
      } else if (blk.kind === 'heading' || (blk.kind === 'subheading' && lvl === 2)) {
        blk.fontSizeEstimate = Math.round(Math.max(baseBodyPt * 1.22, Math.min(22, (blk.bbox?.height ?? baseBodyPt * 1.3) * 0.76)) * 10) / 10;
      } else if (blk.kind === 'subheading') {
        blk.fontSizeEstimate = Math.round(Math.max(baseBodyPt * 1.1, Math.min(19, (blk.bbox?.height ?? baseBodyPt * 1.15) * 0.75)) * 10) / 10;
      } else if (blk.kind === 'header' || blk.kind === 'footer' || blk.kind === 'page_number') {
        blk.fontSizeEstimate = Math.round(Math.max(9, baseBodyPt * 0.88) * 10) / 10;
      } else {
        blk.fontSizeEstimate = baseBodyPt;
      }
      blk.fontSizeConfidence = 'estimated';
    }

    if (blk.bbox) {
      if (blk.indentPx === undefined && blk.bbox.x > contentX0) {
        blk.indentPx = Math.round(blk.bbox.x - contentX0);
      }
      if (blk.paragraphSpacingPx === undefined && prevBottomY !== null) {
        blk.paragraphSpacingPx = Math.max(0, Math.round(blk.bbox.y - prevBottomY));
      }
      prevBottomY = Math.max(prevBottomY ?? blk.bbox.y + blk.bbox.height, blk.bbox.y + blk.bbox.height);
    }

    if ((blk.kind === 'diagram' || blk.kind === 'logo') && !(blk.diagram?.dataUrl || blk.diagram?.originalCropDataUrl || blk.originalCropDataUrl)) {
      missingAssetCropsCount += 1;
    }

    mathBalanceIssuesCount += countMathIssues(blk);

    if (blk.kind === 'question') {
      activeQuestionBlock = blk;
    }

    // Check pairwise text collisions among positioned text blocks
    if (
      blk.bbox &&
      blk.kind !== 'diagram' &&
      blk.kind !== 'logo' &&
      blk.kind !== 'table' &&
      blk.kind !== 'rule'
    ) {
      for (let j = i + 1; j < blocks.length; j += 1) {
        const other = blocks[j];
        if (
          !other.bbox ||
          other.kind === 'diagram' ||
          other.kind === 'logo' ||
          other.kind === 'table' ||
          other.kind === 'rule'
        ) {
          continue;
        }
        if (overlapShareOfSmaller(blk.bbox, other.bbox) >= 0.65) {
          overlappingTextCount += 1;
        }
      }
    }

    // Relationships
    const inLetterhead =
      Boolean(blk.bbox) &&
      topLogos.some((lg) => {
        const lb = lg.bbox!;
        if (blk.id === lg.id) return true;
        return (
          (blk.kind === 'heading' || blk.kind === 'subheading' || blk.kind === 'header' || blk.kind === 'paragraph') &&
          blk.bbox!.y <= lb.y + lb.height + 28 &&
          blk.bbox!.y + blk.bbox!.height >= lb.y - 16
        );
      });

    let bandKind: 'letterhead' | 'full' | 'left' | 'right' = 'full';
    if (inLetterhead) bandKind = 'letterhead';
    else if (blk.columnCount === 2 && (blk.columnIndex === 0 || blk.columnIndex === 1)) {
      bandKind = blk.columnIndex === 0 ? 'left' : 'right';
    } else if (blk.bbox && blk.bbox.width < (contentX1 - contentX0) * 0.55 && blk.kind !== 'rule') {
      bandKind = blk.bbox.x + blk.bbox.width / 2 < midX ? 'left' : 'right';
    }

    const txtLower = (blk.text || '').toLowerCase();
    const nearDiag = diagramAssets.find(
      (d) =>
        (d.caption && /fig(?:ure)?\s*\d+/i.test(d.caption) && txtLower.includes(d.caption.match(/fig(?:ure)?\s*\d+/i)![0].toLowerCase())) ||
        (blk.bbox && d.bbox && Math.abs(blk.bbox.y - d.bbox.y) < pageHeight * 0.18)
    );
    const nearTable = cleanTables.find(
      (t) =>
        txtLower.includes('table') ||
        (blk.bbox && t.bbox && Math.abs(blk.bbox.y - t.bbox.y) < pageHeight * 0.16)
    );

    blk.relationship = {
      bandKind,
      parentBlockId:
        (blk.kind === 'subquestion') && activeQuestionBlock ? activeQuestionBlock.id : undefined,
      nearDiagramId: blk.kind !== 'diagram' && blk.kind !== 'logo' ? nearDiag?.id : undefined,
      nearTableId: blk.kind !== 'table' ? nearTable?.id : undefined,
      nearQuestionLabel: activeQuestionBlock?.label,
    };

    elements.push({
      blockId: blk.id,
      kind: blk.kind,
      readingOrder: i,
      normalizedBbox: blk.normalizedBbox,
      alignment: blk.alignment,
      bold: blk.bold,
      italic: blk.italic,
      underline: blk.underline,
      headingLevel: blk.headingLevel,
      fontSizeEstimate: blk.fontSizeEstimate,
      columnIndex: blk.columnIndex,
      columnCount: blk.columnCount,
      relationship: blk.relationship,
    });
  }

  let score = 100;
  score -= Math.min(30, overlappingTextCount * 10);
  score -= Math.min(25, unpositionedCount * 4);
  score -= Math.min(25, missingAssetCropsCount * 15);
  score -= Math.min(20, mathBalanceIssuesCount * 8);
  score = Math.max(0, Math.round(score));

  if (missingAssetCropsCount > 0) {
    warnings.push(`${missingAssetCropsCount} diagram/logo block(s) missing cropped image data.`);
  }
  if (mathBalanceIssuesCount > 0) {
    warnings.push(`${mathBalanceIssuesCount} math expression delimiter/brace check(s) flagged.`);
  }

  const layoutIr: PageLayoutIR = {
    pageNumber: page.pageNumber,
    pageWidth,
    pageHeight,
    coordinateScale: 1000,
    columnCount: Math.max(1, page.columnCount ?? 1),
    elements,
  };

  const visualValidation: VisualLayoutValidationReport = {
    passed: missingAssetCropsCount === 0 && overlappingTextCount <= 1 && mathBalanceIssuesCount === 0,
    score,
    overlappingTextCount,
    outOfBoundsCount,
    unpositionedCount,
    missingAssetCropsCount,
    mathBalanceIssuesCount,
    spuriousTableCount,
    correctionsApplied: corrections,
    warnings,
  };

  return {
    ...page,
    tables: cleanTables,
    blocks,
    layoutIr,
    visualValidation,
  };
}
