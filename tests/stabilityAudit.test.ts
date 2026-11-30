import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { jsPDF } from 'jspdf';
import sharp from 'sharp';
import {
  enforcePageSpaceBounds,
  scanSingleAcademicInput,
} from '../src/services/intelligence/documentScannerEngine.ts';
import {
  detectMathUncertainty,
  getTesseractRecognizeCallCount,
  recognizeWithTesseractPool,
  resetTesseractRecognizeCallCount,
  shutdownOcrWorkerPool,
} from '../src/services/intelligence/ocrEngine.ts';
import { createBasePage, degradePage } from './helpers/pageFactory.ts';
import {
  queryServerOcrCapabilities,
  resetCachedOcrCapabilities,
} from '../src/services/intelligence/ocrRouter.ts';
import {
  runDeterministicChecks,
  validateScannedDocument,
} from '../src/services/intelligence/validationEngine.ts';
import {
  analyzeHandwritingRegions,
  type HandwritingEngineAdapter,
} from '../src/services/intelligence/handwritingRecognizer.ts';
import { decodeBytesToRgbaAndGray } from '../src/services/intelligence/imagePreprocessor.ts';
import {
  MAX_UPLOAD_SIZE_BYTES,
  validateUploadFile,
  validateUploadedBuffer,
} from '../src/core/security.ts';
import { createSuryaOcrService } from '../server/suryaOcrService.ts';
import { createDocumentEngine } from '../server/documentService.ts';
import { createDocumentHttpHandlers } from '../server/httpAdapter.ts';
import type { ScannedArtifactOutput } from '../src/services/intelligence/documentScannerEngine.ts';

function examSvg(lines: string[], opts?: { width?: number; height?: number; bg?: string; fg?: string }): string {
  const w = opts?.width ?? 1200;
  const h = opts?.height ?? 680;
  const bg = opts?.bg ?? '#ffffff';
  const fg = opts?.fg ?? '#111111';
  const texts = lines
    .map(
      (ln, idx) =>
        `<text x="64" y="${96 + idx * 66}" font-family="DejaVu Sans, Arial, sans-serif" font-size="30" fill="${fg}">${ln
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')}</text>`
    )
    .join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="${w}" height="${h}" fill="${bg}"/>${texts}</svg>`;
}

describe('PQGuide OCR & Document Scanner Final Stability Audit', () => {
  test('1. Rejects oversized, empty, and disguised invalid files cleanly before OCR', async () => {
    const tooBig = validateUploadFile({
      name: 'huge_exam.pdf',
      size: MAX_UPLOAD_SIZE_BYTES + 1024,
      type: 'application/pdf',
    });
    assert.equal(tooBig.valid, false);
    assert.match(tooBig.error ?? '', /10\s*MB/i);

    const empty = validateUploadFile({ name: 'empty.png', size: 0, type: 'image/png' });
    assert.equal(empty.valid, false);

    const fakePng = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]); // MZ disguised as PNG
    const bufCheck = validateUploadedBuffer('png', fakePng.buffer);
    assert.equal(bufCheck.valid, false);

    await assert.rejects(
      () =>
        scanSingleAcademicInput(
          { name: 'evil.png', type: 'image/png', size: fakePng.byteLength, bytes: fakePng },
          { bypassCache: true }
        ),
      /signature|invalid|magic|security/i
    );
  });

  test('2. Distinguishes corrupted image extraction failures from genuinely blank pages and recovers worker pool', async () => {
    // Valid PNG magic header followed by corrupted/truncated body
    const corruptPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0xff, 0xd9]);
    const corruptArtifact = await scanSingleAcademicInput(
      { name: 'corrupt_body.png', type: 'image/png', size: corruptPng.byteLength, bytes: corruptPng },
      { bypassCache: true }
    );
    assert.equal(corruptArtifact.extractionQualityStatus, 'failed');
    assert.equal(corruptArtifact.pages[0]?.processingStatus, 'failed');
    assert.ok((corruptArtifact.pages[0]?.errors?.length ?? 0) > 0, 'Expected explicit error on corrupted PNG');

    // Genuinely blank white sheet -> needs_review (NOT failed with errors)
    const blankPng = new Uint8Array(
      await sharp({
        create: { width: 800, height: 600, channels: 3, background: { r: 255, g: 255, b: 255 } },
      })
        .png()
        .toBuffer()
    );
    const blankArtifact = await scanSingleAcademicInput(
      { name: 'blank_sheet.png', type: 'image/png', size: blankPng.byteLength, bytes: blankPng },
      { bypassCache: true }
    );
    assert.equal(blankArtifact.extractionQualityStatus, 'needs_review');
    assert.equal(blankArtifact.pages[0]?.processingStatus, 'needs_review');
    assert.equal(blankArtifact.pages[0]?.errors, undefined);
    assert.ok(blankArtifact.pages[0]?.originalPageImageUrl?.startsWith('data:image/'));

    // Subsequent clean scan works cleanly after corrupted PNG -> no leaked/busy worker
    const goodPng = new Uint8Array(
      await sharp(Buffer.from(examSvg(['CSC 101 INTRODUCTION TO COMPUTING', '1. Define an algorithm clearly.'])))
        .png()
        .toBuffer()
    );
    const goodArtifact = await scanSingleAcademicInput(
      { name: 'follow_up.png', type: 'image/png', size: goodPng.byteLength, bytes: goodPng },
      { bypassCache: true }
    );
    assert.match(goodArtifact.extractedText, /algorithm/i);
    assert.ok((goodArtifact.averageOcrConfidence ?? 0) >= 65);
  });

  test('3. Concurrent simultaneous scans, mid-scan AbortController cancellation, and language switching keep worker pool healthy', async () => {
    const imgA = new Uint8Array(
      await sharp(Buffer.from(examSvg(['MTH 201 LINEAR ALGEBRA', '1. Find the determinant of matrix A.']))).png().toBuffer()
    );
    const imgB = new Uint8Array(
      await sharp(Buffer.from(examSvg(['PHY 102 OPTICS AND WAVES', '2. State Snell law of refraction.']))).jpeg({ quality: 92 }).toBuffer()
    );
    const imgC = new Uint8Array(
      await sharp(Buffer.from(examSvg(['CHM 101 PHYSICAL CHEMISTRY', '3. Define enthalpy of formation.']))).webp({ quality: 92 }).toBuffer()
    );

    // Multiple simultaneous scans across PNG, JPG, WebP
    const [resA, resB, resC] = await Promise.all([
      scanSingleAcademicInput({ name: 'a.png', type: 'image/png', size: imgA.byteLength, bytes: imgA }, { bypassCache: true }),
      scanSingleAcademicInput({ name: 'b.jpg', type: 'image/jpeg', size: imgB.byteLength, bytes: imgB }, { bypassCache: true }),
      scanSingleAcademicInput({ name: 'c.webp', type: 'image/webp', size: imgC.byteLength, bytes: imgC }, { bypassCache: true }),
    ]);
    assert.match(resA.extractedText, /determinant|matrix/i);
    assert.match(resB.extractedText, /Snell|refraction/i);
    assert.match(resC.extractedText, /enthalpy|formation/i);

    // Mid-scan cancellation aborts cleanly without leaving worker busy
    const controller = new AbortController();
    const abortTimer = setTimeout(() => controller.abort(), 35);
    await assert.rejects(
      () =>
        scanSingleAcademicInput(
          { name: 'cancel_mid.png', type: 'image/png', size: imgA.byteLength, bytes: imgA },
          { bypassCache: true, signal: controller.signal }
        ),
      (err: unknown) => (err as { name?: string })?.name === 'AbortError'
    );
    clearTimeout(abortTimer);

    // Pre-aborted signal fails immediately
    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(
      () => recognizeWithTesseractPool({ bytes: imgA, mimeType: 'image/png', signal: preAborted.signal }),
      (err: unknown) => (err as { name?: string })?.name === 'AbortError'
    );

    // Language switching (eng -> eng+yor -> eng) does not corrupt pool state
    const yorImg = new Uint8Array(
      await sharp(Buffer.from(examSvg(['YOR 101 EDE YORUBA', 'Kọ ìtumọ̀ ọ̀rọ̀ yìí ní ṣókí.']))).png().toBuffer()
    );
    const yorRes = await recognizeWithTesseractPool({ bytes: yorImg, mimeType: 'image/png', language: 'eng+yor', visionFallback: 'off' });
    assert.ok(yorRes.text.includes('YOR 101'));

    const postEngRes = await recognizeWithTesseractPool({ bytes: imgA, mimeType: 'image/png', language: 'eng', visionFallback: 'off' });
    assert.match(postEngRes.text, /MTH\s*201|matrix/i);
  });

  test('4. Rotated 90deg shadowed photo + perspective frame + math uncertainty protection', async () => {
    // Low-contrast shadowed document placed inside a darker perspective border and rotated 90 deg
    const innerPng = await sharp(
      Buffer.from(examSvg(['PHY 205 CLASSICAL MECHANICS', '1. Evaluate x^2 + 3x = 10 cleanly.', 'A. 2   B. 5   C. -5   D. 3'], { bg: '#d9d9d9', fg: '#2b2b2b' }))
    )
      .png()
      .toBuffer();
    const rotatedShadowed = new Uint8Array(
      await sharp(innerPng)
        .extend({ top: 32, bottom: 32, left: 32, right: 32, background: { r: 40, g: 40, b: 40, alpha: 1 } })
        .rotate(90)
        .jpeg({ quality: 88 })
        .toBuffer()
    );

    const out = await scanSingleAcademicInput(
      { name: 'rotated_shadowed.jpg', type: 'image/jpeg', size: rotatedShadowed.byteLength, bytes: rotatedShadowed },
      { bypassCache: true, visionFallback: 'off' }
    );
    assert.ok(out.pages[0]?.originalPageImageUrl?.startsWith('data:image/'));
    assert.ok((out.pages[0]?.pageRotationDeg ?? 0) > 0 || /MECHANICS|Evaluate/i.test(out.extractedText));
    assert.match(out.extractedText, /MECHANICS|Evaluate|PHY\s*205/i);

    // Math uncertainty flags dropped superscripts like x2 without silently rewriting raw OCR text
    const mathText = 'Solve the quadratic equation x2 + 3x - 10 = 0.';
    const spans = detectMathUncertainty(mathText);
    assert.ok(spans.some((s) => s.text === 'x2'));
  });

  test('5. Multi-page low-confidence OCR is caught per-page even when document average >= 65%', async () => {
    const pdf = new jsPDF({ unit: 'pt', format: 'a4' });
    pdf.text('Page 1 clean metadata', 48, 72);
    pdf.addPage();
    pdf.text('Page 2 target', 48, 72);
    const pdfBytes = new Uint8Array(pdf.output('arraybuffer'));
    const dummyImg = new Uint8Array(
      await sharp(Buffer.from(examSvg(['Dummy']))).png().toBuffer()
    );

    // Construct an artifact representing a 2-page scan where Page 1 = 95% and Page 2 = 45% (mean = 70%)
    const baseArtifact = await scanSingleAcademicInput(
      { name: 'multi_conf.png', type: 'image/png', size: dummyImg.byteLength, bytes: dummyImg },
      {
        bypassCache: true,
        ocrRunner: async () => ({
          text: 'CSC 201 DATA STRUCTURES EXAM Question 1 Explain binary search trees cleanly.',
          confidence: 95,
          coordinateGranularity: 'word',
        }),
      }
    );

    const multiPageArtifact: ScannedArtifactOutput = {
      ...baseArtifact,
      pageCount: 2,
      averageOcrConfidence: 70, // Mean >= 65%, previously masked page 2!
      pages: [
        baseArtifact.pages[0]!,
        {
          ...baseArtifact.pages[0]!,
          pageNumber: 2,
          ocrConfidence: 45,
          ocrApplied: true,
          processingStatus: 'completed_with_warnings',
        },
      ],
    };

    const checks = runDeterministicChecks({
      artifact: multiPageArtifact,
      duplicateLookup: { isDuplicate: false },
    });
    const confChk = checks.find((c) => c.id === 'chk-ocr-confidence');
    assert.ok(confChk && !confChk.passed, 'Expected chk-ocr-confidence to fail when any page < 65%');
    assert.deepEqual(confChk?.pageNumbers, [2]);

    const outcome = await validateScannedDocument({
      artifact: multiPageArtifact,
      duplicateLookup: { isDuplicate: false },
    });
    assert.notEqual(outcome.publicationStatus, 'published');
    void pdfBytes;
  });

  test('6. Optional Vision, Surya, and HTR failures fall back to local processing & report capabilities honestly', async () => {
    const imgBytes = new Uint8Array(
      await sharp(Buffer.from(examSvg(['MAT 101 ELEMENTARY MATHEMATICS', '1. Solve 2x + 4 = 10 for x.']))).png().toBuffer()
    );

    // Default visionFallback on scanSingleAcademicInput stays 'off' unless enabled
    let visionCalls = 0;
    const defaultScan = await scanSingleAcademicInput(
      { name: 'vision_default_off.png', type: 'image/png', size: imgBytes.byteLength, bytes: imgBytes },
      {
        bypassCache: true,
        visionOcrRunner: async () => {
          visionCalls += 1;
          return { ok: true, providerAvailable: true, text: 'SHOULD NOT RUN' };
        },
      }
    );
    assert.equal(visionCalls, 0);
    assert.equal(defaultScan.pages[0]?.visionFallbackUsed, false);

    // Surya failure in 'surya' mode falls back gracefully to local Tesseract with honest warning
    const suryaFallback = await recognizeWithTesseractPool({
      bytes: imgBytes,
      mimeType: 'image/png',
      engineMode: 'surya',
      visionFallback: 'off',
      suryaRunner: async () => {
        throw new Error('ECONNREFUSED 127.0.0.1:8001');
      },
    });
    assert.match(suryaFallback.text, /MAT\s*101|Solve/i);
    assert.equal(suryaFallback.ocrEngineUsed, 'tesseract');
    assert.ok(suryaFallback.warnings.some((w) => /Surya OCR/i.test(w)));

    // HTR external adapter failure falls back to local detector without fabricating cursive text
    const htrSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="220">
      <rect width="600" height="220" fill="#ffffff"/>
      <path d="M40 100 C 65 55, 95 145, 130 90 S 175 135, 220 88 C 250 65, 285 138, 330 95" fill="none" stroke="#111" stroke-width="5"/>
    </svg>`;
    const htrPng = new Uint8Array(await sharp(Buffer.from(htrSvg)).png().toBuffer());
    const decoded = await decodeBytesToRgbaAndGray(htrPng, 'image/png');
    const failingHtrAdapter: HandwritingEngineAdapter = {
      name: 'BrokenTrOCR',
      async recognizeRegion() {
        throw new Error('HTR sidecar timeout');
      },
    };
    const htrRes = await analyzeHandwritingRegions({
      gray: decoded.gray,
      width: decoded.width,
      height: decoded.height,
      pageNumber: 1,
      ocrText: '~~',
      ocrConfidence: 22,
      isScannedOrRaster: true,
      adapter: failingHtrAdapter,
    });
    assert.equal(htrRes.detected, true);
    assert.equal(htrRes.engineStatus, 'model_unavailable_partial');
    assert.equal(htrRes.engineUsed, 'morphological_detector_plus_tesseract_assist');
    assert.match(htrRes.missingModelNote ?? '', /failed.*HTR sidecar timeout/i);

    // Honest capabilities check: SURYA_OCR_URL alone must NOT claim HTR service is active
    const suryaOnlySvc = createSuryaOcrService({
      env: { SURYA_OCR_URL: 'http://127.0.0.1:8001' },
    });
    const caps = suryaOnlySvc.detectCapabilities(['eng', 'yor']);
    assert.equal(caps.surya.available, true);
    assert.equal(caps.handwriting.available, false);
    assert.equal(caps.handwriting.mode, 'detector_only');
    assert.equal(caps.vision.available, false);
    assert.deepEqual(caps.languages.localTesseractInstalled, ['eng', 'yor']);

    // Async server HTTP capability handler includes installed languages & honest status
    const handlers = createDocumentHttpHandlers(createDocumentEngine(), suryaOnlySvc);
    let httpBody = '';
    await handlers.handleOcrCapabilities(
      { method: 'GET', headers: { host: 'localhost:3000' } } as never,
      { setHeader() {}, end(d: string) { httpBody = d; } } as never
    );
    const parsedHttpCaps = JSON.parse(httpBody);
    assert.equal(parsedHttpCaps.ok, true);
    assert.equal(parsedHttpCaps.handwriting.available, false);
    assert.ok(Array.isArray(parsedHttpCaps.languages.localTesseractInstalled));

    // Concurrent client capability queries coalesce cleanly
    resetCachedOcrCapabilities();
    const [c1, c2] = await Promise.all([queryServerOcrCapabilities(), queryServerOcrCapabilities()]);
    assert.equal(c1, c2);
  });

  test('7. Page-space coordinate mapping: 2deg rotation + upscale + perspective lands OCR word centers within 1% of truth', async () => {
    const base = await createBasePage('title_centered');
    // Apply 2-deg rotation first, then perspective warp via degradePage so both rotation, perspective, and 1.9x upscale execute
    const rotVariant = await degradePage(base, 'rotate2');
    const perspVariant = await degradePage(base, 'perspective');

    for (const [label, tp] of [
      ['rotate2', rotVariant],
      ['perspective', perspVariant],
    ] as const) {
      const out = await scanSingleAcademicInput(
        { name: tp.fileName, type: tp.mimeType, size: tp.bytes.byteLength, bytes: tp.bytes },
        { bypassCache: true, visionFallback: 'off' }
      );
      const pg = out.pages[0]!;
      assert.ok(pg.pageWidth && pg.pageHeight, `${label}: expected pageWidth/pageHeight`);
      assert.ok(
        pg.originalPageImageUrl?.startsWith('data:image/webp;base64,') ||
          pg.originalPageImageUrl?.startsWith('data:image/jpeg;base64,'),
        `${label}: expected compressed page-space image URL`
      );
      assert.notEqual(
        pg.renderedPreviewUrl,
        pg.originalPageImageUrl,
        `${label}: originalPageImageUrl must not be duplicated into renderedPreviewUrl`
      );
      assert.ok(pg.wordBoxes && pg.wordBoxes.length > 0, `${label}: expected page-space wordBoxes`);

      // Check OCR word box centers mapped back from page space -> truth space land within 1% of truth block height/y
      const sy = tp.height / pg.pageHeight!;
      const firstBlock = tp.truthBlocks[0]!;
      const truthCenterY = firstBlock.bbox.y + firstBlock.bbox.height / 2;
      const matchingWords = pg.wordBoxes!.filter((w) => /UNIVERSITY|LAGOS/i.test(w.text));
      assert.ok(matchingWords.length >= 1, `${label}: expected UNIVERSITY/LAGOS wordBoxes`);
      const avgWordCenterY =
        matchingWords.reduce((sum, w) => sum + ((w.y0 + w.y1) / 2) * sy, 0) / matchingWords.length;
      const dyPct = (Math.abs(avgWordCenterY - truthCenterY) / tp.height) * 100;
      assert.ok(
        dyPct <= 1.0,
        `${label}: expected OCR word center dy <= 1.0% of page height, got ${dyPct.toFixed(2)}%`
      );
    }

    // Verify enforcePageSpaceBounds clamps out-of-bounds boxes and attaches warning
    const syntheticPage = {
      pageNumber: 1,
      text: 'Sample',
      wordCount: 1,
      ocrApplied: true,
      ocrConfidence: 90,
      pageWidth: 1000,
      pageHeight: 1400,
      wordBoxes: [
        {
          text: 'Test',
          confidence: 90,
          x0: -15,
          y0: -10,
          x1: 1025,
          y1: 1430,
          bbox: { x: -15, y: -10, width: 1040, height: 1440 },
        },
      ],
      diagrams: [],
      tables: [],
      formulas: [],
      warnings: [],
    };
    const bounded = enforcePageSpaceBounds(syntheticPage);
    assert.equal(bounded.wordBoxes![0]!.x0, 0);
    assert.equal(bounded.wordBoxes![0]!.y0, 0);
    assert.equal(bounded.wordBoxes![0]!.x1, 1000);
    assert.equal(bounded.wordBoxes![0]!.y1, 1400);
    assert.ok(bounded.warnings.some((w) => /Clamped/i.test(w)));
  });

  test('8. Tiny crops (< 8px on either axis, e.g. 1x36) are skipped cleanly without calling Tesseract', async () => {
    const tinyPng = new Uint8Array(
      await sharp({
        create: {
          width: 1,
          height: 36,
          channels: 3,
          background: { r: 24, g: 24, b: 24 },
        },
      })
        .png()
        .toBuffer()
    );

    resetTesseractRecognizeCallCount();
    const res = await recognizeWithTesseractPool({
      bytes: tinyPng,
      mimeType: 'image/png',
      skipPreprocessing: true,
      visionFallback: 'off',
    });
    assert.equal(res.text, '');
    assert.equal(res.passesRun, 0);
    assert.equal(res.psmUsed, 'SKIPPED_TINY_CROP');
    assert.equal(getTesseractRecognizeCallCount(), 0);

    resetTesseractRecognizeCallCount();
    const scanOut = await scanSingleAcademicInput(
      { name: 'tiny_1x36.png', type: 'image/png', size: tinyPng.byteLength, bytes: tinyPng },
      { bypassCache: true, visionFallback: 'off' }
    );
    assert.equal(getTesseractRecognizeCallCount(), 0);
    assert.ok(scanOut.pages[0]?.pageWidth && scanOut.pages[0]?.pageHeight);
  });
});

after(async () => {
  await shutdownOcrWorkerPool();
});
