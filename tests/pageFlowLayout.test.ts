import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import type { ExtractedPageContent, ReconstructedBlock } from '../src/core/types.ts';
import { dedupeOverlappingBlocks, planPageFlow, type FlowRow } from '../src/services/intelligence/pageFlowLayout.ts';
import { validateAndCorrectVisualLayout } from '../src/services/intelligence/visualLayoutValidator.ts';

let n = 0;
const block = (partial: Partial<ReconstructedBlock> & { bbox: { x: number; y: number; width: number; height: number } }): ReconstructedBlock => ({
  id: `b${++n}`, kind: 'paragraph' as ReconstructedBlock['kind'], pageNumber: 1, readingOrder: n, ...partial,
});
const page = (blocks: ReconstructedBlock[]): ExtractedPageContent => ({
  pageNumber: 1, text: '', wordCount: 0, ocrApplied: true, ocrConfidence: 90, pageWidth: 1000, pageHeight: 1414, blocks,
} as ExtractedPageContent);

const flatten = (rows: FlowRow[]) => rows.flatMap(r => r.items.map(i => i.block.id));

describe('page flow layout (no colliding text)', () => {
  test('exam page: centred header, full-width table, then left/right question columns', () => {
    const header = block({ text: 'UNIVERSITY', kind: 'heading', alignment: 'center', bbox: { x: 400, y: 40, width: 200, height: 24 } });
    const table = block({
      kind: 'table', bbox: { x: 50, y: 100, width: 900, height: 90 },
      table: { headers: ['2024/2025', 'Column 2'], rows: [['400 LEVEL', 'PAST']] } as never,
    });
    const q1 = block({ text: '1. If f(x) = x find f′', bbox: { x: 50, y: 300, width: 430, height: 40 } });
    const q2 = block({ text: '2. Solve for x', bbox: { x: 50, y: 330, width: 430, height: 40 } });
    const q18 = block({ text: '18. Evaluate the integral', bbox: { x: 520, y: 300, width: 430, height: 40 } });
    const q19 = block({ text: '19. If y = x e^x find', bbox: { x: 520, y: 335, width: 430, height: 40 } });
    const plan = planPageFlow(page([q19, q2, table, q18, header, q1]));

    assert.equal(plan.twoColumn, true);
    assert.deepEqual(plan.bands.map(b => b.kind), ['full', 'columns']);
    assert.deepEqual(flatten(plan.bands[0].rows), [header.id, table.id]);
    assert.deepEqual(flatten(plan.bands[1].left), [q1.id, q2.id]);
    assert.deepEqual(flatten(plan.bands[1].right), [q18.id, q19.id]);
  });

  test('overlapping boxes are stacked in separate rows, never side by side', () => {
    const a = block({ text: 'Answer all questions. Each question', bbox: { x: 50, y: 300, width: 430, height: 30 } });
    const b = block({ text: 'carries 1 mark.', bbox: { x: 55, y: 310, width: 300, height: 30 } });
    const plan = planPageFlow(page([a, b]));
    const rows = plan.bands.flatMap(x => x.rows);
    assert.equal(rows.length, 2);
    assert.ok(rows.every(r => r.items.length === 1));
  });

  test('genuinely side-by-side blocks share one row, ordered left to right', () => {
    const left = block({ text: 'Total', bbox: { x: 50, y: 200, width: 200, height: 24 } });
    const right = block({ text: 'Marks 100', bbox: { x: 600, y: 202, width: 200, height: 24 } });
    const plan = planPageFlow(page([right, left]));
    const [row] = plan.bands[0].rows;
    assert.deepEqual(row.items.map(i => i.block.id), [left.id, right.id]);
  });

  test('same region read as text and as plain-word formula is drawn once', () => {
    const text = block({ text: '2024/2025 ACADEMIC SESSION', bbox: { x: 50, y: 200, width: 400, height: 28 } });
    const formula = block({ kind: 'formula', latex: '\\text{2024/2025 ACADEMIC SESSION}', text: '2024/2025 ACADEMIC SESSION', bbox: { x: 52, y: 198, width: 400, height: 32 } });
    const { kept, droppedIds } = dedupeOverlappingBlocks([text, formula]);
    assert.deepEqual(kept.map(b => b.id), [text.id]);
    assert.deepEqual(droppedIds, [formula.id]);
  });

  test('real maths replaces garbled text read from the same region', () => {
    const garbled = block({ text: 'Iffo==,+1findf', bbox: { x: 50, y: 400, width: 300, height: 40 } });
    const math = block({ kind: 'formula', latex: 'f(x)=\\frac{x+1}{x}', bbox: { x: 50, y: 402, width: 300, height: 40 } });
    const { kept } = dedupeOverlappingBlocks([garbled, math]);
    assert.deepEqual(kept.map(b => b.id), [math.id]);
  });

  test('overlapping blocks with different content are both kept so nothing is lost', () => {
    const a = block({ text: 'Section A: Short answer questions', bbox: { x: 50, y: 300, width: 400, height: 30 } });
    const b = block({ text: 'Answer all questions carefully', bbox: { x: 60, y: 310, width: 400, height: 30 } });
    const { kept } = dedupeOverlappingBlocks([a, b]);
    assert.equal(kept.length, 2);
  });

  test('single-column pages stay in one band in top-to-bottom order', () => {
    const blocks = [0, 1, 2, 3].map(i => block({ text: `Paragraph ${i}`, bbox: { x: 60, y: 100 + i * 60, width: 880, height: 40 } }));
    const plan = planPageFlow(page([...blocks].reverse()));
    assert.equal(plan.twoColumn, false);
    assert.deepEqual(flatten(plan.bands[0].rows), blocks.map(b => b.id));
  });

  test('preserves rule blocks, synthesizes standalone horizontal rules, and marks vertical dividers on 2-col bands', () => {
    const heading = block({ kind: 'heading', text: 'SECTION A', alignment: 'center', bbox: { x: 350, y: 40, width: 300, height: 28 } });
    const ruleBlk = block({ kind: 'rule', underline: true, bbox: { x: 50, y: 80, width: 900, height: 8 } });
    const left1 = block({ kind: 'question', columnCount: 2, columnIndex: 0, text: '1. Left col Q1', bbox: { x: 50, y: 120, width: 420, height: 40 } });
    const left2 = block({ kind: 'question', columnCount: 2, columnIndex: 0, text: '2. Left col Q2', bbox: { x: 50, y: 170, width: 420, height: 40 } });
    const right1 = block({ kind: 'question', columnCount: 2, columnIndex: 1, text: '3. Right col Q3', bbox: { x: 530, y: 120, width: 420, height: 40 } });
    const right2 = block({ kind: 'question', columnCount: 2, columnIndex: 1, text: '4. Right col Q4', bbox: { x: 530, y: 170, width: 420, height: 40 } });
    const p = page([heading, ruleBlk, left1, left2, right1, right2]);
    p.shapes = [
      { id: 'u1', kind: 'hline', bbox: { x: 350, y: 70, width: 300, height: 2 } }, // heading underline -> skip
      { id: 'h2', kind: 'hline', bbox: { x: 50, y: 240, width: 900, height: 2 } }, // standalone rule -> keep
      { id: 'v1', kind: 'vline', bbox: { x: 499, y: 110, width: 2, height: 120 } }, // mid-gutter vertical divider
    ] as never;

    const plan = planPageFlow(p);
    assert.equal(plan.twoColumn, true);
    const colBand = plan.bands.find((b) => b.kind === 'columns');
    assert.equal(colBand?.hasVerticalDivider, true);
    const allIds = plan.bands.flatMap((b) => (b.kind === 'full' ? flatten(b.rows) : [...flatten(b.left), ...flatten(b.right)]));
    assert.ok(allIds.includes(ruleBlk.id));
    assert.ok(allIds.includes('flow-h2'));
    assert.ok(!allIds.includes('flow-u1'));
  });

  test('pairs upper-left university logo beside stacked headings in a letterhead band', () => {
    const logo = block({
      kind: 'logo',
      bbox: { x: 60, y: 40, width: 110, height: 110 },
      originalCropDataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    });
    const univ = block({ kind: 'heading', headingLevel: 1, alignment: 'center', text: 'UNIVERSITY OF LAGOS', bbox: { x: 240, y: 45, width: 520, height: 34 } });
    const fac = block({ kind: 'subheading', headingLevel: 2, alignment: 'center', text: 'Faculty of Science', bbox: { x: 300, y: 88, width: 400, height: 26 } });
    const dept = block({ kind: 'subheading', headingLevel: 3, alignment: 'center', text: 'Department of Physics', bbox: { x: 310, y: 120, width: 380, height: 22 } });
    const q1 = block({ kind: 'question', label: '1.', text: 'State Newton second law.', bbox: { x: 60, y: 240, width: 880, height: 32 } });

    const plan = planPageFlow(page([logo, univ, fac, dept, q1]));
    assert.equal(plan.bands[0]?.kind, 'letterhead');
    assert.equal(plan.bands[0]?.letterheadSide, 'left');
    assert.equal(plan.bands[0]?.letterheadLogo?.block.id, logo.id);
    assert.equal(flatten(plan.bands[0]?.letterheadRows ?? []).length, 3);
    assert.equal(plan.bands[1]?.kind, 'full');
    assert.deepEqual(flatten(plan.bands[1]?.rows ?? []), [q1.id]);
  });

  test('validateAndCorrectVisualLayout generates 0..1000 normalized IR, fixes spurious tables, and calibrates heading hierarchy', () => {
    const rawPage: ExtractedPageContent = {
      pageNumber: 1,
      text: 'UNIVERSITY OF ABUJA\nFaculty of Engineering\n1. Evaluate $x^{2}$',
      wordCount: 9,
      ocrApplied: true,
      ocrConfidence: 92,
      pageWidth: 1000,
      pageHeight: 2000,
      diagrams: [{ id: 'fig-1', pageNumber: 1, caption: 'Figure 1: Circuit', kind: 'diagram', bbox: { x: 100, y: 600, width: 300, height: 220 }, originalCropDataUrl: 'data:image/png;base64,AA==' }],
      tables: [],
      formulas: [],
      warnings: [],
      shapes: [{ id: 'sh-rule-1', kind: 'double_rule', bbox: { x: 50, y: 260, width: 900, height: 8 } }],
      blocks: [
        block({ kind: 'heading', text: 'UNIVERSITY OF ABUJA', bbox: { x: 200, y: 40, width: 600, height: 38 } }),
        block({ kind: 'subheading', text: 'Faculty of Engineering', bbox: { x: 260, y: 90, width: 480, height: 26 } }),
        block({ kind: 'paragraph', text: 'Answer all questions', bbox: { x: 60, y: 150, width: 300, height: 20 } }),
        block({ kind: 'question', label: '1.', text: 'Evaluate $x^{2} + y^{2}$ using Figure 1.', bbox: { x: 60, y: 310, width: 700, height: 28 } }),
        block({ kind: 'diagram', bbox: { x: 100, y: 600, width: 300, height: 220 }, diagram: { id: 'fig-1', pageNumber: 1, caption: 'Figure 1: Circuit', kind: 'diagram', originalCropDataUrl: 'data:image/png;base64,AA==' } }),
        // Spurious non-Vision table overlapping the diagram
        block({ kind: 'table', bbox: { x: 95, y: 595, width: 310, height: 230 }, table: { id: 't-spurious', pageNumber: 1, headers: ['a'], rows: [['b']] } }),
      ],
    };

    const validated = validateAndCorrectVisualLayout(rawPage);
    assert.ok(validated.layoutIr);
    assert.equal(validated.layoutIr.coordinateScale, 1000);
    assert.equal(validated.visualValidation?.passed, true);
    assert.ok(validated.visualValidation?.correctionsApplied.some((c) => c.includes('spurious_diagram_tables')));
    assert.ok(validated.visualValidation?.correctionsApplied.some((c) => c.includes('shape_rules')));
    assert.ok(validated.blocks?.some((b) => b.kind === 'rule' && b.underline === true));

    const univBlk = validated.blocks?.find((b) => b.text === 'UNIVERSITY OF ABUJA');
    const facBlk = validated.blocks?.find((b) => b.text === 'Faculty of Engineering');
    const bodyBlk = validated.blocks?.find((b) => b.kind === 'question');
    assert.ok((univBlk?.fontSizeEstimate ?? 0) > (facBlk?.fontSizeEstimate ?? 0));
    assert.ok((facBlk?.fontSizeEstimate ?? 0) > (bodyBlk?.fontSizeEstimate ?? 0));
    assert.deepEqual(univBlk?.normalizedBbox, { x: 200, y: 20, width: 600, height: 19 });
    assert.equal(bodyBlk?.relationship?.nearDiagramId, 'fig-1');
  });
});
