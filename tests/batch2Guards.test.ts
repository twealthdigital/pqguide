/**
 * Batch 2 fast guards: tiny-crop skipping on every axis/boundary, canonical page-space mapping,
 * and the two figure-detection regressions found by the fidelity benchmark
 * (short heading words becoming "logos", solid emblems rejected by a knife-edge fill cap).
 */
import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import sharp from 'sharp';
import {
  getTesseractRecognizeCallCount,
  recognizeWithTesseractPool,
  resetTesseractRecognizeCallCount,
  shutdownOcrWorkerPool,
} from '../src/services/intelligence/ocrEngine.ts';
import { isOcrInputTooSmall, mapOcrBoxToPageSpace } from '../src/services/intelligence/imagePreprocessor.ts';
import { extractRasterDiagramsFromGrayscale } from '../src/services/intelligence/diagramExtractor.ts';

after(async () => {
  await shutdownOcrWorkerPool();
});

const solid = (w: number, h: number) =>
  sharp({ create: { width: w, height: h, channels: 3, background: { r: 24, g: 24, b: 24 } } }).png().toBuffer();

describe('tiny-crop guard (< 8px on either axis never reaches Tesseract)', () => {
  test('isOcrInputTooSmall boundaries', () => {
    assert.equal(isOcrInputTooSmall(7, 100), true);
    assert.equal(isOcrInputTooSmall(100, 7), true);
    assert.equal(isOcrInputTooSmall(7, 7), true);
    assert.equal(isOcrInputTooSmall(1, 36), true);
    assert.equal(isOcrInputTooSmall(0, 0), true);
    assert.equal(isOcrInputTooSmall(Number.NaN, 50), true);
    assert.equal(isOcrInputTooSmall(50, Number.POSITIVE_INFINITY), true);
    assert.equal(isOcrInputTooSmall(8, 8), false);
    assert.equal(isOcrInputTooSmall(8, 400), false);
  });

  for (const [w, h] of [[1, 36], [36, 1], [7, 200], [200, 7], [7, 7], [3, 3]] as const) {
    for (const skipPreprocessing of [true, false]) {
      test(`${w}x${h} skipPreprocessing=${skipPreprocessing} is skipped with zero recognize calls`, async () => {
        const bytes = new Uint8Array(await solid(w, h));
        resetTesseractRecognizeCallCount();
        const res = await recognizeWithTesseractPool({
          bytes,
          mimeType: 'image/png',
          skipPreprocessing,
          visionFallback: 'off',
        });
        assert.equal(res.text, '');
        assert.equal(res.passesRun, 0);
        assert.equal(res.psmUsed, 'SKIPPED_TINY_CROP');
        assert.equal(getTesseractRecognizeCallCount(), 0);
      });
    }
  }

  test('data-URL input of a tiny crop is also skipped', async () => {
    const png = await solid(5, 40);
    resetTesseractRecognizeCallCount();
    const res = await recognizeWithTesseractPool({
      imageDataUrl: `data:image/png;base64,${png.toString('base64')}`,
      mimeType: 'image/png',
      skipPreprocessing: true,
      visionFallback: 'off',
    });
    assert.equal(res.psmUsed, 'SKIPPED_TINY_CROP');
    assert.equal(getTesseractRecognizeCallCount(), 0);
  });
});

describe('mapOcrBoxToPageSpace', () => {
  const base = { ocrWidth: 1000, ocrHeight: 1400, rectifiedWidth: 1000, rectifiedHeight: 1400, pageWidth: 1000, pageHeight: 1400 };

  test('identity transform keeps the box', () => {
    const r = mapOcrBoxToPageSpace({ x: 100, y: 200, width: 300, height: 40 }, base as never);
    assert.deepEqual(r, { x: 100, y: 200, width: 300, height: 40 });
  });

  test('x0/y0/x1/y1 and x/y/width/height forms agree', () => {
    const a = mapOcrBoxToPageSpace({ x: 10, y: 20, width: 30, height: 40 }, base as never);
    const b = mapOcrBoxToPageSpace({ x0: 10, y0: 20, x1: 40, y1: 60 }, base as never);
    assert.deepEqual(a, b);
  });

  test('2x OCR upscale to a page half the OCR size halves coordinates', () => {
    const tx = { ...base, ocrWidth: 2000, ocrHeight: 2800 };
    const r = mapOcrBoxToPageSpace({ x: 400, y: 600, width: 200, height: 80 }, tx as never);
    assert.deepEqual(r, { x: 200, y: 300, width: 100, height: 40 });
  });

  test('page downscale after rectification scales position and size', () => {
    const tx = { ocrWidth: 1000, ocrHeight: 1000, rectifiedWidth: 1000, rectifiedHeight: 1000, pageWidth: 500, pageHeight: 500 };
    const r = mapOcrBoxToPageSpace({ x: 100, y: 100, width: 200, height: 100 }, tx as never);
    assert.deepEqual(r, { x: 50, y: 50, width: 100, height: 50 });
  });

  test('crop offset is applied in page units', () => {
    const tx = { ...base, cropOffsetX: 50, cropOffsetY: 70 };
    const r = mapOcrBoxToPageSpace({ x: 0, y: 0, width: 10, height: 10 }, tx as never);
    assert.equal(r.x, 50);
    assert.equal(r.y, 70);
  });

  test('rotated frames still yield finite, non-negative, area-preserving-ish boxes', () => {
    const tx = { ...base, ocrRotationDeg: 2, pageRotationDeg: 0 };
    const r = mapOcrBoxToPageSpace({ x: 300, y: 400, width: 200, height: 30 }, tx as never);
    for (const v of Object.values(r)) assert.ok(Number.isFinite(v) && v >= 0);
    assert.ok(r.width >= 190 && r.height >= 25);
  });
});

describe('figure detection regressions', () => {
  const W = 600;
  const H = 850;
  const paper = () => new Uint8Array(W * H).fill(245);
  const fillRect = (g: Uint8Array, x0: number, y0: number, w: number, h: number, v: number) => {
    for (let y = y0; y < y0 + h; y += 1) for (let x = x0; x < x0 + w; x += 1) g[y * W + x] = v;
  };

  test('solid crest with a small cut-out (fill ~0.92) is detected as a header logo', async () => {
    const g = paper();
    fillRect(g, 40, 40, 80, 80, 20);
    fillRect(g, 70, 70, 20, 20, 245);
    const out = await extractRasterDiagramsFromGrayscale({ gray: g, width: W, height: H, pageNumber: 1 });
    assert.ok(out.some((d) => d.kind === 'logo'), 'expected a logo');
  });

  test('a short heading word like "OF" covered by an OCR token is never a logo', async () => {
    // Detection runs on ~2200px-wide pages (analysis scale ~0.19), where a bold 2-letter word is a
    // compact, aspect~1, mid-fill component in the header band: exactly what an emblem looks like.
    const BW = 2200;
    const BH = 3112;
    const g = new Uint8Array(BW * BH).fill(245);
    const rect = (x0: number, y0: number, w: number, h: number, v: number) => {
      for (let y = y0; y < y0 + h; y += 1) for (let x = x0; x < x0 + w; x += 1) g[y * BW + x] = v;
    };
    rect(800, 360, 120, 120, 20);
    for (let i = 0; i < 4; i += 1) rect(815 + i * 26, 380, 10, 80, 245);
    const boxes = [{ text: 'OF', x0: 798, y0: 358, x1: 922, y1: 482 }];
    const withToken = await extractRasterDiagramsFromGrayscale({ gray: g, width: BW, height: BH, pageNumber: 1, wordBoxes: boxes });
    assert.equal(withToken.filter((d) => d.kind === 'logo').length, 0);
  });
});
