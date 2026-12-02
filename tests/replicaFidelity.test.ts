/**
 * Replica fidelity baseline. Measures how close the CURRENT scanner's output is
 * to known-truth synthetic pages. It prints a table; it asserts only that the
 * numbers are finite (this batch changes no scanner behaviour).
 */
import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { scanSingleAcademicInput } from '../src/services/intelligence/documentScannerEngine.ts';
import { shutdownOcrWorkerPool } from '../src/services/intelligence/ocrEngine.ts';
import type { ExtractedPageContent, ReconstructedBlock } from '../src/core/types.ts';
import {
  blockPositionError,
  figureMatch,
  iou,
  matchBlocks,
  readingOrderScore,
  textAccuracy,
  type Box,
} from './helpers/fidelity.ts';
import { buildAllTestPages, buildRealisticTestPages, REALISTIC_DEGRADE_VARIANTS, PAGE_KINDS, type TestPage } from './helpers/pageFactory.ts';

after(async () => {
  await shutdownOcrWorkerPool();
});

/* ------------------------- sanity checks of the metrics ------------------------ */

describe('fidelity helpers (sanity)', () => {
  test('textAccuracy: identical is 0, different is > 0', () => {
    assert.equal(textAccuracy('hello world', 'hello world').cer, 0);
    assert.ok(textAccuracy('hello world', 'hallo word').cer > 0);
  });

  test('readingOrderScore: same order 1, reversed lower, empty expected 1', () => {
    assert.equal(readingOrderScore(['a', 'b', 'c'], ['a', 'b', 'c']), 1);
    assert.ok(readingOrderScore(['a', 'b', 'c'], ['c', 'b', 'a']) < 0.5);
    assert.equal(readingOrderScore([], ['a']), 1);
  });

  test('figureMatch: perfect, shifted, and missing boxes', () => {
    const a: Box = { x: 100, y: 100, width: 200, height: 200 };
    const perfect = figureMatch([a], [a]);
    assert.equal(perfect.precision, 1);
    assert.equal(perfect.recall, 1);
    assert.equal(perfect.meanIoU, 1);
    assert.ok(iou(a, { x: 100, y: 100, width: 100, height: 200 }) > 0.49 && iou(a, { x: 100, y: 100, width: 100, height: 200 }) < 0.51);
    const miss = figureMatch([a], []);
    assert.equal(miss.recall, 0);
    assert.equal(miss.precision, 0);
    assert.equal(figureMatch([], []).precision, 1);
  });

  test('blockPositionError: exact match is 0 offset, 100% within tolerance', () => {
    const e = [{ id: 'a', text: 'Define process scheduling', bbox: { x: 100, y: 100, width: 400, height: 40 } }];
    const exact = blockPositionError(e, [{ text: 'define process scheduling', bbox: e[0].bbox }], 1000, 1000);
    assert.equal(exact.meanDxPct, 0);
    assert.equal(exact.withinTolShare, 1);
    const off = blockPositionError(e, [{ text: 'Define process scheduling', bbox: { ...e[0].bbox, x: 200 } }], 1000, 1000);
    assert.ok(Math.abs(off.meanDxPct - 10) < 1e-9);
    assert.equal(off.withinTolShare, 0);
    assert.equal(blockPositionError(e, [{ text: 'unrelated words here', bbox: e[0].bbox }], 1000, 1000).matchedCount, 0);
  });
});

/* ------------------------ adapting scanner output to truth --------------------- */

const FIGURE_KINDS = new Set(['diagram', 'logo', 'image', 'figure', 'illustration', 'signature', 'stamp', 'seal', 'handwriting']);

interface ActualBlock {
  text: string;
  bbox: Box;
  order: number;
}

function blockText(b: ReconstructedBlock): string {
  if (b.table) return [...(b.table.headers ?? []), ...(b.table.rows ?? []).flat()].join(' ');
  return [b.label, b.text].filter(Boolean).join(' ');
}

/** Text blocks of a scanned page, with boxes scaled into the truth page's pixel space. */
function actualTextBlocks(page: ExtractedPageContent, tp: TestPage): ActualBlock[] {
  const sx = tp.width / (page.pageWidth || tp.imageWidth);
  const sy = tp.height / (page.pageHeight || tp.imageHeight);
  const out: ActualBlock[] = [];
  (page.blocks ?? []).forEach((b, i) => {
    if (FIGURE_KINDS.has(String(b.kind)) || b.diagram || !b.bbox) return;
    const text = blockText(b);
    if (!text.trim()) return;
    out.push({
      text,
      bbox: { x: b.bbox.x * sx, y: b.bbox.y * sy, width: b.bbox.width * sx, height: b.bbox.height * sy },
      order: b.readingOrder ?? i,
    });
  });
  return out;
}

/** Picture regions found on a page (diagram assets and figure-like blocks), in truth space. */
function actualFigureBoxes(page: ExtractedPageContent, tp: TestPage): Box[] {
  const sx = tp.width / (page.pageWidth || tp.imageWidth);
  const sy = tp.height / (page.pageHeight || tp.imageHeight);
  const scale = (b: Box): Box => ({ x: b.x * sx, y: b.y * sy, width: b.width * sx, height: b.height * sy });
  const boxes: Box[] = [];
  const push = (b?: Box) => {
    if (!b || b.width <= 0 || b.height <= 0) return;
    const s = scale(b);
    if (boxes.some((x) => iou(x, s) > 0.9)) return;
    boxes.push(s);
  };
  for (const d of page.diagrams ?? []) push(d.bbox);
  for (const b of page.blocks ?? []) if (FIGURE_KINDS.has(String(b.kind)) || b.diagram) push(b.bbox);
  return boxes;
}

/**
 * The scanner renders tables as markdown in extractedText ("| P1 | 0 | 5 |" plus a
 * "| --- |" separator row). Strip that syntax so CER measures reading accuracy,
 * not formatting. Applied to the hypothesis only.
 */
function stripMarkdownTableSyntax(text: string): string {
  return text
    .split('\n')
    .filter((l) => !/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(l))
    .map((l) => l.replace(/\|/g, ' '))
    .join('\n');
}

/* ------------------------------------ run ------------------------------------ */

interface Row {
  page: string;
  variant: string;
  cer: number;
  wer: number;
  matched: number;
  expected: number;
  dx: number;
  dy: number;
  within: number;
  order: number;
  figP: number;
  figR: number;
  figIoU: number;
  secs: number;
  badness: number;
}

const pct = (v: number, d = 1) => (v * 100).toFixed(d);
const pad = (s: string, n: number) => s.padEnd(n);
const padL = (s: string, n: number) => s.padStart(n);

function printTable(rows: Row[]): void {
  const head =
    pad('page', 18) + pad('variant', 12) +
    padL('CER%', 7) + padL('WER%', 7) + padL('match', 7) +
    padL('dx%', 6) + padL('dy%', 6) + padL('in1.5%', 8) +
    padL('order', 7) + padL('figP', 6) + padL('figR', 6) + padL('figIoU', 8) + padL('sec', 6);
  const lines = [head, '-'.repeat(head.length)];
  for (const r of rows) {
    lines.push(
      pad(r.page, 18) + pad(r.variant, 12) +
        padL(pct(r.cer), 7) + padL(pct(r.wer), 7) + padL(`${r.matched}/${r.expected}`, 7) +
        padL(r.dx.toFixed(1), 6) + padL(r.dy.toFixed(1), 6) + padL(pct(r.within, 0), 8) +
        padL(r.order.toFixed(2), 7) + padL(r.figP.toFixed(2), 6) + padL(r.figR.toFixed(2), 6) +
        padL(r.figIoU.toFixed(2), 8) + padL(r.secs.toFixed(1), 6)
    );
  }
  const avg = (f: (r: Row) => number) => rows.reduce((a, r) => a + f(r), 0) / Math.max(1, rows.length);
  lines.push('-'.repeat(head.length));
  lines.push(
    pad('MEAN (all pages)', 30) +
      padL(pct(avg((r) => r.cer)), 7) + padL(pct(avg((r) => r.wer)), 7) + padL('', 7) +
      padL(avg((r) => r.dx).toFixed(1), 6) + padL(avg((r) => r.dy).toFixed(1), 6) + padL(pct(avg((r) => r.within), 0), 8) +
      padL(avg((r) => r.order).toFixed(2), 7) + padL(avg((r) => r.figP).toFixed(2), 6) + padL(avg((r) => r.figR).toFixed(2), 6) +
      padL(avg((r) => r.figIoU).toFixed(2), 8) + padL(avg((r) => r.secs).toFixed(1), 6)
  );
  console.info('\n[Replica fidelity] current scanner vs known truth\n' + lines.join('\n'));
  const worst = [...rows].sort((a, b) => b.badness - a.badness).slice(0, 3);
  console.info(
    '\n[Replica fidelity] 3 worst cases (badness = CER + miss-rate of position, order, figure recall, figure precision)\n' +
      worst
        .map(
          (r, i) =>
            `${i + 1}. ${r.page} / ${r.variant}: badness ${r.badness.toFixed(2)} | CER ${pct(r.cer)}% | blocks matched ${r.matched}/${r.expected} | within 1.5% ${pct(r.within, 0)}% | order ${r.order.toFixed(2)} | figR ${r.figR.toFixed(2)} figP ${r.figP.toFixed(2)}`
        )
        .join('\n')
  );
}

import { dataUrlToUint8Array, inspectEncodedImageDimensions } from '../src/services/intelligence/imagePreprocessor.ts';

function collectPageBoxes(page: ExtractedPageContent): Box[] {
  const boxes: Box[] = [];
  const addRect = (b?: { x: number; y: number; width: number; height: number }) => {
    if (b) boxes.push(b);
  };
  const addCorners = (b?: { x0: number; y0: number; x1: number; y1: number }) => {
    if (b) boxes.push({ x: b.x0, y: b.y0, width: b.x1 - b.x0, height: b.y1 - b.y0 });
  };
  for (const w of page.wordBoxes ?? []) {
    addCorners(w);
    addRect(w.bbox);
  }
  for (const l of page.lineBoxes ?? []) {
    addCorners(l);
    addRect(l.bbox);
  }
  for (const u of page.uncertainSpans ?? []) addCorners(u.bbox);
  for (const b of page.blocks ?? []) {
    addRect(b.bbox);
    addRect(b.cropBbox);
    for (const sp of b.spans ?? []) addRect(sp.bbox);
    addRect(b.table?.bbox);
    addRect(b.diagram?.bbox);
  }
  for (const t of page.tables ?? []) addRect(t.bbox);
  for (const f of page.formulas ?? []) addRect(f.bbox);
  for (const s of page.shapes ?? []) addRect(s.bbox);
  for (const d of page.diagrams ?? []) addRect(d.bbox);
  for (const h of page.handwritingRegions ?? []) addRect(h.bbox);
  for (const q of page.omrResult ?? []) for (const bb of q.bubbles ?? []) addRect(bb.bbox);
  for (const ff of page.formFields ?? []) addRect(ff.bbox);
  for (const sig of page.signatures ?? []) addRect(sig.bbox);
  for (const st of page.stamps ?? []) addRect(st.bbox);
  return boxes;
}

describe('replica fidelity Batch 2 (page space + perspective title page + tiny-crop guard)', () => {
  test('scans every generated page and variant, meets Batch 2 layout targets, and satisfies page-space invariants', { timeout: 1_800_000 }, async () => {
    const pages = await buildAllTestPages();
    assert.equal(pages.length, 42);
    const rows: Row[] = [];

    for (const tp of pages) {
      const t0 = Date.now();
      const out = await scanSingleAcademicInput(
        { name: tp.fileName, type: tp.mimeType, size: tp.bytes.byteLength, bytes: tp.bytes },
        { bypassCache: true, visionFallback: 'off' }
      );
      const secs = (Date.now() - t0) / 1000;
      const page = out.pages[0]!;
      assert.ok(page, `${tp.name}/${tp.variant}: missing page 1`);

      // Part B invariants: single compressed page-space image (<= 1800px), exact dimensions, no duplication, all boxes inside bounds
      assert.ok(
        page.originalPageImageUrl && /^data:image\/(webp|jpeg|png);base64,/.test(page.originalPageImageUrl),
        `${tp.name}/${tp.variant}: expected compressed originalPageImageUrl`
      );
      assert.notEqual(
        page.renderedPreviewUrl,
        page.originalPageImageUrl,
        `${tp.name}/${tp.variant}: originalPageImageUrl duplicated into renderedPreviewUrl`
      );
      for (const diag of page.diagrams ?? []) {
        assert.notEqual(
          diag.dataUrl,
          page.originalPageImageUrl,
          `${tp.name}/${tp.variant}: originalPageImageUrl duplicated into diagram ${diag.id}`
        );
      }
      assert.notEqual(
        out.optimizedPreviewUrl,
        page.originalPageImageUrl,
        `${tp.name}/${tp.variant}: originalPageImageUrl duplicated into optimizedPreviewUrl`
      );

      const decodedPageImg = dataUrlToUint8Array(page.originalPageImageUrl);
      const dims = inspectEncodedImageDimensions(decodedPageImg.bytes);
      assert.ok(dims, `${tp.name}/${tp.variant}: unable to parse dimensions of originalPageImageUrl`);
      assert.equal(page.pageWidth, dims.width, `${tp.name}/${tp.variant}: pageWidth must match stored image`);
      assert.equal(page.pageHeight, dims.height, `${tp.name}/${tp.variant}: pageHeight must match stored image`);
      assert.ok(Math.max(dims.width, dims.height) <= 1800, `${tp.name}/${tp.variant}: long edge > 1800`);
      assert.equal(page.sourcePageWidth, tp.imageWidth, `${tp.name}/${tp.variant}: sourcePageWidth mismatch`);
      assert.equal(page.sourcePageHeight, tp.imageHeight, `${tp.name}/${tp.variant}: sourcePageHeight mismatch`);

      for (const box of collectPageBoxes(page)) {
        assert.ok(
          box.x >= 0 &&
            box.y >= 0 &&
            box.width >= 0 &&
            box.height >= 0 &&
            box.x + box.width <= dims.width &&
            box.y + box.height <= dims.height,
          `${tp.name}/${tp.variant}: bbox ${JSON.stringify(box)} exceeds [${dims.width}x${dims.height}]`
        );
      }

      const refText = tp.truthBlocks.map((b) => b.text).join(' ');
      const acc = textAccuracy(refText, stripMarkdownTableSyntax(out.extractedText));

      const actual = actualTextBlocks(page, tp);
      const pos = blockPositionError(tp.truthBlocks, actual, tp.width, tp.height);

      const matches = matchBlocks(tp.truthBlocks, actual);
      const actualOrder = [...matches]
        .sort((m, n) => actual[m.actualIndex].order - actual[n.actualIndex].order)
        .map((m) => tp.truthBlocks[m.expectedIndex].id);
      const order = readingOrderScore(tp.truthBlocks.map((b) => b.id), actualOrder);

      const fig = figureMatch(
        tp.truthFigureBoxes.map((f) => f.bbox),
        actualFigureBoxes(page, tp)
      );

      const badness =
        acc.cer +
        (1 - pos.withinTolShare) +
        (1 - order) +
        (1 - fig.recall) +
        (1 - fig.precision);

      rows.push({
        page: tp.name,
        variant: tp.variant,
        cer: acc.cer,
        wer: acc.wer,
        matched: pos.matchedCount,
        expected: pos.expectedCount,
        dx: pos.meanDxPct,
        dy: pos.meanDyPct,
        within: pos.withinTolShare,
        order,
        figP: fig.precision,
        figR: fig.recall,
        figIoU: fig.meanIoU,
        secs,
        badness,
      });
    }

    printTable(rows);

    for (const r of rows) {
      for (const [k, v] of Object.entries(r)) {
        if (typeof v === 'number') assert.ok(Number.isFinite(v), `${r.page}/${r.variant}: ${k} is not finite (${v})`);
      }
      assert.ok(r.within >= 0.98, `${r.page}/${r.variant}: within 1.5% is ${(r.within * 100).toFixed(1)}% (< 98%)`);
      assert.ok(r.order >= 0.98, `${r.page}/${r.variant}: order is ${r.order.toFixed(2)} (< 0.98)`);
      assert.ok(r.figR >= 0.99, `${r.page}/${r.variant}: figure recall ${r.figR.toFixed(2)} (< 0.99)`);
      assert.ok(r.figP >= 0.99, `${r.page}/${r.variant}: figure precision ${r.figP.toFixed(2)} (< 0.99; spurious figure)`);
      if (r.figIoU > 0 || r.figR > 0) assert.ok(r.figIoU >= 0.8, `${r.page}/${r.variant}: figure IoU ${r.figIoU.toFixed(2)} (< 0.8)`);
      if (r.page === 'title_centered' && r.variant === 'perspective') {
        assert.ok(r.matched >= 5, `title_centered/perspective matched ${r.matched}/${r.expected} (< 5/5)`);
        assert.ok(r.order >= 0.98, `title_centered/perspective order ${r.order.toFixed(2)} (< 0.98)`);
      }
    }

    const meanDx = rows.reduce((s, r) => s + r.dx, 0) / rows.length;
    const meanDy = rows.reduce((s, r) => s + r.dy, 0) / rows.length;
    assert.ok(meanDx <= 0.2, `MEAN dx% = ${meanDx.toFixed(2)}% (> 0.2%)`);
    assert.ok(meanDy <= 0.3, `MEAN dy% = ${meanDy.toFixed(2)}% (> 0.3%)`);
  });

  test('scans realistic phone-photo degradations across every page type and reports per-variant metrics', { timeout: 1_800_000 }, async () => {
    const pages=await buildRealisticTestPages();
    assert.equal(pages.length,PAGE_KINDS.length*REALISTIC_DEGRADE_VARIANTS.length);
    const rows:Row[]=[];
    for(const tp of pages){
      const out=await scanSingleAcademicInput({name:tp.fileName,type:tp.mimeType,size:tp.bytes.byteLength,bytes:tp.bytes},{bypassCache:true,visionFallback:'off'});
      const page=out.pages[0]!;
      assert.ok(page,`${tp.name}/${tp.variant}: missing page 1`);
      const canonicalPageImage = page.originalPageImageUrl;
      assert.ok(canonicalPageImage, `${tp.name}/${tp.variant}: canonical page image missing`);
      const decoded=dataUrlToUint8Array(canonicalPageImage!);
      const dims=inspectEncodedImageDimensions(decoded.bytes);
      assert.ok(dims,`${tp.name}/${tp.variant}: canonical image dimensions missing`);
      for(const box of collectPageBoxes(page)){
        assert.ok(box.x>=0&&box.y>=0&&box.width>=0&&box.height>=0&&box.x+box.width<=dims!.width+0.5&&box.y+box.height<=dims!.height+0.5,
          `${tp.name}/${tp.variant}: box outside canonical page bounds: ${JSON.stringify(box)}`);
      }
      const truth=tp.truthBlocks.map(b=>b.text).join(' ');
      const acc=textAccuracy(truth,stripMarkdownTableSyntax(out.extractedText));
      const actual=actualTextBlocks(page,tp);
      const pos=blockPositionError(tp.truthBlocks,actual,tp.width,tp.height);
      const matches=matchBlocks(tp.truthBlocks,actual);
      const orderIds=[...matches].sort((a,b)=>actual[a.actualIndex].order-actual[b.actualIndex].order).map(m=>tp.truthBlocks[m.expectedIndex].id);
      const order=readingOrderScore(tp.truthBlocks.map(b=>b.id),orderIds);
      const fig=figureMatch(tp.truthFigureBoxes.map(f=>f.bbox),actualFigureBoxes(page,tp));
      const badness=acc.cer+(1-pos.withinTolShare)+(1-order)+(1-fig.recall)+(1-fig.precision);
      rows.push({page:tp.name,variant:tp.variant,cer:acc.cer,wer:acc.wer,matched:pos.matchedCount,expected:pos.expectedCount,
        dx:pos.meanDxPct,dy:pos.meanDyPct,within:pos.withinTolShare,order,figP:fig.precision,figR:fig.recall,figIoU:fig.meanIoU,secs:0,badness});
    }
    console.info('\n[Realistic OCR benchmark] per-page results: page | variant | CER% | WER% | blocks | dx% | dy% | within 1.5% | order | figure P/R/IoU');
    for(const r of rows) console.info(`${r.page} | ${r.variant} | ${pct(r.cer)} | ${pct(r.wer)} | ${r.matched}/${r.expected} | ${r.dx.toFixed(2)} | ${r.dy.toFixed(2)} | ${pct(r.within,0)} | ${r.order.toFixed(2)} | ${r.figP.toFixed(2)}/${r.figR.toFixed(2)}/${r.figIoU.toFixed(2)}`);
    console.info('\n[Realistic OCR benchmark] variant means');
    for(const v of REALISTIC_DEGRADE_VARIANTS){
      const g=rows.filter(r=>r.variant===v),mean=(f:(r:Row)=>number)=>g.reduce((s,r)=>s+f(r),0)/Math.max(1,g.length);
      console.info(`${v}: CER ${pct(mean(r=>r.cer))}% WER ${pct(mean(r=>r.wer))}% position dx/dy ${mean(r=>r.dx).toFixed(2)}/${mean(r=>r.dy).toFixed(2)}% order ${mean(r=>r.order).toFixed(3)} figures P/R/IoU ${mean(r=>r.figP).toFixed(3)}/${mean(r=>r.figR).toFixed(3)}/${mean(r=>r.figIoU).toFixed(3)}`);
    }
    const worst=[...rows].sort((a,b)=>b.badness-a.badness).slice(0,3);
    console.info('\n[Realistic OCR benchmark] 3 worst cases\n'+worst.map((r,i)=>`${i+1}. ${r.page}/${r.variant}: CER ${pct(r.cer)}% WER ${pct(r.wer)}%, blocks ${r.matched}/${r.expected}, within ${pct(r.within,0)}%, order ${r.order.toFixed(2)}, figures ${r.figP.toFixed(2)}/${r.figR.toFixed(2)}/${r.figIoU.toFixed(2)}`).join('\n'));
    for(const r of rows) for(const [k,v] of Object.entries(r)) if(typeof v==='number') assert.ok(Number.isFinite(v),`${r.page}/${r.variant}: ${k} is not finite`);
  });
});
