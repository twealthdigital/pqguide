import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import sharp from 'sharp';
import {
  boxToPixelRect,
  classifyGeminiError,
  createGeminiVisionService,
  DEFAULT_GEMINI_VISION_MODEL,
  GeminiVisionError,
  normalizeGeminiPage,
  scrubSecrets,
  validateLatex,
  type GeminiClientLike,
} from '../server/geminiVisionService.ts';
import { createDocumentEngine } from '../server/documentService.ts';
import { createDocumentHttpHandlers } from '../server/httpAdapter.ts';
import { createSuryaOcrService } from '../server/suryaOcrService.ts';
import { recognizeWithTesseractPool, shutdownOcrWorkerPool } from '../src/services/intelligence/ocrEngine.ts';

after(async () => {
  await shutdownOcrWorkerPool();
});

const KEY = 'AIzaSyFAKEFAKEFAKEFAKEFAKEFAKEFAKE12345';

const SAMPLE_PAGE = {
  pageType: 'exam_question_page',
  columnCount: 2,
  overallConfidence: 88,
  blocks: [
    { kind: 'header', text: 'UNIVERSITY OF ABUJA  PHY 101  2023/2024', alignment: 'center', bold: true, box: [20, 100, 60, 900] },
    { kind: 'instruction', text: 'Answer any four questions.', box: [70, 100, 100, 900] },
    { kind: 'question', label: '1', text: 'Evaluate the integral below.', columnIndex: 0, box: [120, 60, 160, 480] },
    { kind: 'formula', latex: '\\int_0^1 x^2\\,dx = \\frac{1}{3}', displayMode: true, columnIndex: 0, box: [170, 100, 230, 440] },
    { kind: 'subquestion', label: '(a)', text: 'State the value of $x^{2}$ at $x=3$.', indentLevel: 1, columnIndex: 0, box: [240, 80, 280, 480] },
    { kind: 'option', label: 'A', text: '9', indentLevel: 2, columnIndex: 1, box: [120, 520, 150, 700] },
    {
      kind: 'table',
      tableCaption: 'Table 1',
      tableHeaders: ['x', 'y'],
      tableRows: [['1', '2'], ['3']],
      tableBordered: true,
      box: [300, 60, 420, 480],
    },
    { kind: 'diagram', diagramDescription: 'Right-angled triangle', diagramLabels: ['A', 'B', 'C', '5 cm'], box: [430, 60, 600, 480] },
    { kind: 'paragraph', text: 'Total is $\\frac{1}{$ units', uncertain: false },
    { kind: 'paragraph', text: 'smudged word', uncertain: true, uncertainReason: 'ink smudge' },
    { kind: 'page_number', text: '2', alignment: 'center', box: [960, 480, 990, 520] },
  ],
  uncertainSpans: [{ text: 'smudged word', confidence: 30, reason: 'ink smudge' }],
};

function stubClient(handler: (args: Record<string, unknown>) => unknown | Promise<unknown>): GeminiClientLike {
  return {
    models: {
      async generateContent(args) {
        return (await handler(args)) as never;
      },
    },
  };
}

function okResponse(obj: unknown) {
  return { text: JSON.stringify(obj), candidates: [{ finishReason: 'STOP' }] };
}

async function textPng(): Promise<Uint8Array> {
  const lines = ['UNIVERSITY OF ABUJA PHY 101', '1. Evaluate the integral of x squared.', '2. State Newtons second law of motion.', '3. Define velocity and acceleration clearly.'];
  const body = lines.map((l, i) => `<text x="40" y="${70 + i * 70}" font-family="DejaVu Sans, Arial, sans-serif" font-size="30" fill="#111">${l}</text>`).join('');
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="900" height="400"><rect width="900" height="400" fill="#fff"/>${body}</svg>`;
  return new Uint8Array(await sharp(Buffer.from(svg)).png().toBuffer());
}

async function pngB64(w = 400, h = 300): Promise<string> {
  const buf = await sharp({ create: { width: w, height: h, channels: 3, background: '#ffffff' } }).png().toBuffer();
  return buf.toString('base64');
}

describe('Gemini Vision: normalization into PQGuide types', () => {
  const page = normalizeGeminiPage(SAMPLE_PAGE, { pageNumber: 2, width: 1000, height: 2000 });

  test('keeps reading order and maps kinds, labels, columns, indent', () => {
    assert.deepEqual(
      page.blocks.map((b) => b.kind),
      ['header', 'paragraph', 'question', 'formula', 'subquestion', 'subquestion', 'table', 'diagram', 'paragraph', 'paragraph', 'page_number']
    );
    assert.equal(page.blocks[2].label, '1');
    assert.equal(page.blocks[5].label, 'A');
    assert.equal(page.blocks[5].indentLevel, 2);
    assert.equal(page.blocks[5].columnIndex, 1);
    assert.equal(page.blocks[0].alignment, 'center');
    assert.equal(page.blocks[1].italic, true); // instruction
    assert.ok(page.blocks.every((b, i) => b.readingOrder === i && b.pageNumber === 2));
  });

  test('converts 0-1000 [ymin,xmin,ymax,xmax] boxes to pixel space', () => {
    const r = boxToPixelRect([100, 200, 300, 600], 1000, 2000);
    assert.deepEqual(r, { x: 200, y: 200, width: 400, height: 400 });
    assert.equal(boxToPixelRect([300, 200, 100, 600], 1000, 2000), undefined);
    assert.equal(boxToPixelRect('nope', 1000, 2000), undefined);
    assert.deepEqual(page.blocks[0].bbox, { x: 100, y: 40, width: 800, height: 80 });
  });

  test('formulas become valid-LaTeX equations and blocks', () => {
    assert.equal(page.equations.length, 1);
    assert.equal(page.equations[0].latex, '\\int_0^1 x^2\\,dx = \\frac{1}{3}');
    assert.equal(page.equations[0].displayMode, true);
    assert.equal(page.blocks[3].latex, page.equations[0].latex);
    assert.ok(page.text.includes('$$\\int_0^1'));
  });

  test('invalid LaTeX is flagged uncertain instead of trusted', () => {
    const bad = normalizeGeminiPage(
      { overallConfidence: 80, blocks: [{ kind: 'formula', latex: '\\frac{1}{', displayMode: true }] },
      { pageNumber: 1, width: 100, height: 100 }
    );
    assert.equal(bad.blocks[0].uncertain, true);
    assert.match(bad.blocks[0].uncertainReason ?? '', /LaTeX failed validation/);
    assert.ok(bad.warnings.some((w) => /LaTeX/.test(w)));
    assert.equal(validateLatex('x^{2}').valid, true);
    assert.equal(validateLatex('\\frac{1}{').valid, false);
  });

  test('inline LaTeX problems flag the paragraph', () => {
    const para = page.blocks[8];
    assert.equal(para.uncertain, true);
    assert.match(para.uncertainReason ?? '', /Inline LaTeX/);
  });

  test('tables are padded to a rectangle, flagged if ragged, and carry markdown', () => {
    assert.equal(page.tables.length, 1);
    const t = page.tables[0];
    assert.deepEqual(t.headers, ['x', 'y']);
    assert.deepEqual(t.rows, [['1', '2'], ['3', '']]);
    assert.equal(t.uncertainStructure, true);
    assert.equal(t.caption, 'Table 1');
    assert.ok(t.markdown?.startsWith('| x | y |'));
    assert.equal(page.blocks[6].table, t);
  });

  test('diagrams keep every label and a crop box', () => {
    const d = page.blocks[7];
    assert.deepEqual(d.diagram?.extractedLabels, ['A', 'B', 'C', '5 cm']);
    assert.ok(d.cropBbox);
    assert.match(page.text, /\[Diagram: Right-angled triangle — labels: A, B, C, 5 cm\]/);
  });

  test('uncertain regions become uncertainSpans with confidence and reason', () => {
    const sp = page.uncertainSpans.find((u) => u.text === 'smudged word');
    assert.ok(sp);
    assert.equal(page.blocks[9].fidelityStatus, 'uncertain_crop');
  });

  test('rejects garbage instead of returning an empty success', () => {
    assert.throws(() => normalizeGeminiPage({ nope: true }, { pageNumber: 1, width: 10, height: 10 }), (e: unknown) => e instanceof GeminiVisionError && e.code === 'invalid_response');
    assert.throws(() => normalizeGeminiPage({ overallConfidence: 50, blocks: [] }, { pageNumber: 1, width: 10, height: 10 }), (e: unknown) => e instanceof GeminiVisionError && e.code === 'empty');
  });
});

describe('Gemini Vision: service behaviour', () => {
  test('default model is a real, current model id (not the old placeholder)', () => {
    assert.notEqual(DEFAULT_GEMINI_VISION_MODEL, 'gemini-4-hydrogen');
    assert.match(DEFAULT_GEMINI_VISION_MODEL, /^gemini-\d/);
  });

  test('not configured / disabled fail loudly with codes', async () => {
    const svc = createGeminiVisionService({ env: {} });
    await assert.rejects(svc.reconstructPage({ imageBase64: await pngB64(), mimeType: 'image/png', pageNumber: 1 }), (e: unknown) => (e as GeminiVisionError).code === 'not_configured');
    const off = createGeminiVisionService({ env: { GEMINI_API_KEY: KEY, VISION_OCR_PROVIDER: 'disabled' } });
    await assert.rejects(off.reconstructPage({ imageBase64: await pngB64(), mimeType: 'image/png', pageNumber: 1 }), (e: unknown) => (e as GeminiVisionError).code === 'disabled');
  });

  test('sends image + structured schema and returns a normalized page', async () => {
    let seen: Record<string, any> = {};
    const svc = createGeminiVisionService({
      env: { GEMINI_API_KEY: KEY },
      clientFactory: () => stubClient((args) => { seen = args; return okResponse(SAMPLE_PAGE); }),
    });
    const r = await svc.reconstructPage({ imageBase64: await pngB64(1000, 2000), mimeType: 'image/png', pageNumber: 2 });
    assert.equal(r.modelUsed, DEFAULT_GEMINI_VISION_MODEL);
    assert.equal(r.page.blocks.length > 5, true);
    assert.equal(seen.config.responseMimeType, 'application/json');
    assert.ok(seen.config.responseSchema);
    const parts = seen.contents[0].parts;
    assert.ok(parts.some((p: any) => p.inlineData?.mimeType === 'image/png'));
    assert.equal(r.page.width, 1000);
    assert.equal(r.page.height, 2000);
  });

  test('falls through to the next model ONLY when a model is missing (404)', async () => {
    const calls: string[] = [];
    const svc = createGeminiVisionService({
      env: { GEMINI_API_KEY: KEY, GEMINI_VISION_MODEL: 'gemini-4-hydrogen' },
      clientFactory: () => stubClient((args) => {
        calls.push(String(args.model));
        if (args.model === 'gemini-4-hydrogen') throw Object.assign(new Error('models/gemini-4-hydrogen is not found'), { status: 404 });
        return okResponse(SAMPLE_PAGE);
      }),
    });
    const r = await svc.reconstructPage({ imageBase64: await pngB64(), mimeType: 'image/png', pageNumber: 1 });
    assert.deepEqual(calls.slice(0, 2), ['gemini-4-hydrogen', 'gemini-3.5-flash']);
    assert.equal(r.modelUsed, 'gemini-3.5-flash');
    assert.ok(r.page.warnings[0].includes('gemini-4-hydrogen'));
  });

  test('auth errors are surfaced, not masked by a model swap, and never leak the key', async () => {
    const calls: string[] = [];
    const svc = createGeminiVisionService({
      env: { GEMINI_API_KEY: KEY },
      clientFactory: () => stubClient((args) => {
        calls.push(String(args.model));
        throw Object.assign(new Error(`API key not valid. key=${KEY}`), { status: 403 });
      }),
    });
    await assert.rejects(
      svc.reconstructPage({ imageBase64: await pngB64(), mimeType: 'image/png', pageNumber: 1 }),
      (e: unknown) => {
        const err = e as GeminiVisionError;
        assert.equal(err.code, 'auth');
        assert.ok(!err.message.includes(KEY));
        return true;
      }
    );
    assert.equal(calls.length, 1);
  });

  test('timeout, truncation, bad JSON, blocked and empty are distinct typed errors', async () => {
    const cases: Array<[string, unknown, string, Record<string, string>?]> = [
      ['truncated', { text: '{"blocks":[', candidates: [{ finishReason: 'MAX_TOKENS' }] }, 'truncated'],
      ['bad json', { text: 'not json', candidates: [{ finishReason: 'STOP' }] }, 'invalid_response'],
      ['blocked', { text: '', promptFeedback: { blockReason: 'SAFETY' } }, 'blocked'],
      ['empty', { text: '', candidates: [{ finishReason: 'STOP' }] }, 'empty'],
    ];
    for (const [name, resp, code] of cases) {
      const svc = createGeminiVisionService({ env: { GEMINI_API_KEY: KEY }, clientFactory: () => stubClient(() => resp) });
      await assert.rejects(svc.reconstructPage({ imageBase64: await pngB64(), mimeType: 'image/png', pageNumber: 1 }), (e: unknown) => (e as GeminiVisionError).code === code, name);
    }
    const slow = createGeminiVisionService({
      env: { GEMINI_API_KEY: KEY, GEMINI_VISION_TIMEOUT_MS: '5000' },
      clientFactory: () => stubClient(() => new Promise(() => {})),
    });
    const t0 = Date.now();
    await assert.rejects(slow.reconstructPage({ imageBase64: await pngB64(), mimeType: 'image/png', pageNumber: 1 }), (e: unknown) => (e as GeminiVisionError).code === 'timeout');
    assert.ok(Date.now() - t0 < 8000);
  });

  test('health: a key alone is NOT "ready"; only a real image round-trip is', async () => {
    const none = createGeminiVisionService({ env: {} });
    assert.equal((await none.probeHealth()).state, 'unconfigured');

    const broken = createGeminiVisionService({
      env: { GEMINI_API_KEY: KEY },
      clientFactory: () => stubClient(() => { throw Object.assign(new Error('not found'), { status: 404 }); }),
    });
    const bh = await broken.probeHealth();
    assert.equal(bh.state, 'error');
    assert.equal(bh.code, 'model_not_found');
    assert.ok(!JSON.stringify(bh).includes(KEY));

    let imageSeen = false;
    const good = createGeminiVisionService({
      env: { GEMINI_API_KEY: KEY },
      clientFactory: () => stubClient((args) => {
        imageSeen = JSON.stringify(args).includes('inlineData');
        return { text: 'OK', candidates: [{ finishReason: 'STOP' }] };
      }),
    });
    const gh = await good.probeHealth();
    assert.equal(gh.state, 'ready');
    assert.equal(imageSeen, true);
  });

  test('scrubSecrets / classifyGeminiError', () => {
    assert.ok(!scrubSecrets(`bad ${KEY}`).includes(KEY));
    assert.equal(classifyGeminiError(Object.assign(new Error('quota'), { status: 429 })).code, 'quota');
    assert.equal(classifyGeminiError(new Error('fetch failed')).code, 'network');
  });
});

describe('Gemini Vision: HTTP/engine integration', () => {
  test('vision-ocr returns structured page when requested, flat text otherwise', async () => {
    const engine = createDocumentEngine({
      env: { GEMINI_API_KEY: KEY },
      geminiClientFactory: () => stubClient(() => okResponse(SAMPLE_PAGE)),
    });
    const b64 = await pngB64(600, 800);
    const structured = await engine.performVisionOcr({ body: { imageBase64: `data:image/png;base64,${b64}`, mimeType: 'image/png', pageNumber: 1, structured: true } });
    assert.equal(structured.body.ok, true);
    assert.equal(structured.body.provider, 'gemini');
    assert.ok(structured.body.page && structured.body.page.blocks.length > 5);
    assert.ok(structured.body.text?.includes('Answer any four questions.'));
    const flat = await engine.performVisionOcr({ body: { imageBase64: `data:image/png;base64,${b64}`, mimeType: 'image/png' } });
    assert.equal(flat.body.ok, true);
    assert.equal(flat.body.page, undefined);
  });

  test('vision-ocr reports Gemini failures honestly (ok:false + code), never a fake success', async () => {
    const engine = createDocumentEngine({
      env: { GEMINI_API_KEY: KEY },
      geminiClientFactory: () => stubClient(() => { throw Object.assign(new Error('denied'), { status: 403 }); }),
    });
    const b64 = await pngB64(300, 300);
    const res = await engine.performVisionOcr({ body: { imageBase64: `data:image/png;base64,${b64}`, mimeType: 'image/png', structured: true } });
    assert.equal(res.body.ok, false);
    assert.equal(res.body.errorCode, 'auth');
    assert.equal(res.body.page, undefined);
  });

  test('ocr-capabilities does not claim vision is available when Gemini cannot process an image', async () => {
    const engine = createDocumentEngine({
      env: { GEMINI_API_KEY: KEY },
      geminiClientFactory: () => stubClient(() => { throw Object.assign(new Error('not found'), { status: 404 }); }),
    });
    const handlers = createDocumentHttpHandlers(engine, createSuryaOcrService({ env: { GEMINI_API_KEY: KEY } }));
    let status = 0;
    let body = '';
    const res: any = {
      statusCode: 0,
      setHeader() {},
      end(b: string) { body = b; },
      writeHead(s: number) { status = s; },
    };
    Object.defineProperty(res, 'statusCode', { set(v) { status = v; }, get() { return status; } });
    await handlers.handleOcrCapabilities({ method: 'GET', headers: {} } as any, res);
    const caps = JSON.parse(body);
    assert.equal(caps.vision.configured, true);
    assert.equal(caps.vision.verified, false);
    assert.equal(caps.vision.available, false);
    assert.equal(caps.vision.errorCode, 'model_not_found');
    assert.ok(!body.includes(KEY));
  });

  test('OCR engine: Gemini structured page is primary and feeds blocks/equations/tables', async () => {
    const engine = createDocumentEngine({ env: { GEMINI_API_KEY: KEY }, geminiClientFactory: () => stubClient(() => okResponse(SAMPLE_PAGE)) });
    const png = await textPng();
    const r = await recognizeWithTesseractPool({
      bytes: png,
      mimeType: 'image/png',
      visionFallback: 'always',
      visionOcrRunner: async (req) => (await engine.performVisionOcr({ body: { imageBase64: req.imageBase64, mimeType: req.mimeType, pageNumber: req.pageNumber, structured: req.structured } })).body,
    });
    assert.equal(r.ocrEngineUsed, 'gemini_vision');
    assert.ok((r.suryaBlocks?.length ?? 0) > 5);
    assert.equal(r.suryaEquations?.length, 1);
    assert.equal(r.suryaTables?.length, 1);
    assert.ok(r.confidence <= 70, 'self-reported confidence stays capped');
    assert.ok(r.warnings.some((w) => /not independently verified/.test(w)));
  });

  test('OCR engine: Gemini failure is surfaced as a warning and Tesseract still runs', async () => {
    const png = await textPng();
    const r = await recognizeWithTesseractPool({
      bytes: png,
      mimeType: 'image/png',
      visionFallback: 'always',
      visionOcrRunner: async () => ({ ok: false, providerAvailable: true, errorCode: 'auth', error: 'Gemini rejected the server API key' }),
    });
    assert.notEqual(r.ocrEngineUsed, 'gemini_vision');
    assert.ok(r.warnings.some((w) => /Gemini Vision could not read this page/.test(w)));
    assert.match(r.visionFallbackError ?? '', /rejected/);
  });
});
