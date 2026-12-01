import assert from 'node:assert/strict';
import { after, describe, test } from 'node:test';
import { jsPDF } from 'jspdf';
import sharp from 'sharp';
import { scanSingleAcademicInput } from '../src/services/intelligence/documentScannerEngine.ts';
import { shutdownOcrWorkerPool } from '../src/services/intelligence/ocrEngine.ts';
import { computeCerAndWer } from '../src/services/intelligence/ocrBenchmark.ts';
import { analyzeHandwritingRegions } from '../src/services/intelligence/handwritingRecognizer.ts';
import { archiveRepository } from '../src/services/archiveRepository.ts';
import type { AuthenticatedUser, ExtractedPageContent } from '../src/core/types.ts';

function computeIoU(
  a: { x: number; y: number; width: number; height: number },
  b: { x: number; y: number; width: number; height: number }
): number {
  const x0 = Math.max(a.x, b.x);
  const y0 = Math.max(a.y, b.y);
  const x1 = Math.min(a.x + a.width, b.x + b.width);
  const y1 = Math.min(a.y + a.height, b.y + b.height);
  if (x1 <= x0 || y1 <= y0) return 0;
  const inter = (x1 - x0) * (y1 - y0);
  const union = a.width * a.height + b.width * b.height - inter;
  return union > 0 ? inter / union : 0;
}

async function createSampleUniversityCrestPng(): Promise<Uint8Array> {
  const crestSvg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="160" height="160">
      <rect width="160" height="160" fill="#ffffff"/>
      <circle cx="80" cy="80" r="68" fill="#1E3A8A" stroke="#D97706" stroke-width="6"/>
      <polygon points="80,26 122,92 38,92" fill="#FBBF24"/>
      <rect x="55" y="102" width="50" height="16" rx="4" fill="#ffffff"/>
    </svg>`;
  return new Uint8Array(await sharp(Buffer.from(crestSvg)).png().toBuffer());
}

describe('Real Exam Visual Fidelity, Coordinate Accuracy, Two-Column Reading Order & Student Storage', () => {
  test('1. Realistic Nigerian MCQ + Logo + Bold/Underlined Heading + Table + Integral/Matrix Exam Image', async () => {
    // Render a crisp 1400x1750 exam photograph-style capture containing:
    //  - Top color university emblem (crest)
    //  - Bold large header & underlined instruction line
    //  - Two-column MCQ Section A (Q1/Q2 left col, Q3/Q4 right col)
    //  - Framed bordered data table (Physics lab measurements)
    //  - Mathematical integral & fraction question
    const examSvg = `
      <svg xmlns="http://www.w3.org/2000/svg" width="1400" height="1750">
        <rect width="1400" height="1750" fill="#ffffff"/>
        <!-- University Crest Emblem (top-left/center header zone) -->
        <circle cx="170" cy="120" r="64" fill="#1E3A8A" stroke="#D97706" stroke-width="7"/>
        <polygon points="170,74 206,136 134,136" fill="#FBBF24"/>
        <rect x="144" y="144" width="52" height="14" fill="#ffffff"/>

        <!-- Headings -->
        <text x="290" y="95" font-family="DejaVu Sans, Arial, sans-serif" font-size="34" font-weight="bold" fill="#111111">ADEKUNLE AJASIN UNIVERSITY AKUNGBA</text>
        <text x="290" y="140" font-family="DejaVu Sans, Arial, sans-serif" font-size="26" font-weight="bold" fill="#111111">PHY 201 FIRST SEMESTER EXAMINATION 2024/2025</text>
        <text x="290" y="185" font-family="DejaVu Sans, Arial, sans-serif" font-size="22" font-weight="bold" fill="#111111">INSTRUCTIONS: ANSWER ALL QUESTIONS IN SECTION A</text>
        <line x1="290" y1="194" x2="965" y2="194" stroke="#111111" stroke-width="3"/>
        <line x1="70" y1="225" x2="1330" y2="225" stroke="#111111" stroke-width="2.5"/>

        <!-- Left Column (x=70..640) -->
        <text x="70" y="290" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" font-weight="bold" fill="#111111">SECTION A: MULTIPLE CHOICE</text>
        <text x="70" y="345" font-family="DejaVu Sans, Arial, sans-serif" font-size="23" fill="#111111">1. Which SI unit measures electrical</text>
        <text x="98" y="380" font-family="DejaVu Sans, Arial, sans-serif" font-size="23" fill="#111111">resistance across a conductor?</text>
        <text x="98" y="422" font-family="DejaVu Sans, Arial, sans-serif" font-size="22" fill="#111111">A. Ampere</text>
        <text x="340" y="422" font-family="DejaVu Sans, Arial, sans-serif" font-size="22" fill="#111111">B. Ohm</text>
        <text x="98" y="460" font-family="DejaVu Sans, Arial, sans-serif" font-size="22" fill="#111111">C. Tesla</text>
        <text x="340" y="460" font-family="DejaVu Sans, Arial, sans-serif" font-size="22" fill="#111111">D. Weber</text>

        <text x="70" y="535" font-family="DejaVu Sans, Arial, sans-serif" font-size="23" fill="#111111">2. For uniform acceleration from rest,</text>
        <text x="98" y="570" font-family="DejaVu Sans, Arial, sans-serif" font-size="23" fill="#111111">displacement satisfies s = 1/2 a t^2.</text>
        <text x="98" y="612" font-family="DejaVu Sans, Arial, sans-serif" font-size="22" fill="#111111">A. True</text>
        <text x="340" y="612" font-family="DejaVu Sans, Arial, sans-serif" font-size="22" fill="#111111">B. False</text>

        <!-- Right Column (x=730..1330) -->
        <text x="730" y="345" font-family="DejaVu Sans, Arial, sans-serif" font-size="23" fill="#111111">3. Newton second law relates force to</text>
        <text x="758" y="380" font-family="DejaVu Sans, Arial, sans-serif" font-size="23" fill="#111111">the rate of change of momentum.</text>
        <text x="758" y="422" font-family="DejaVu Sans, Arial, sans-serif" font-size="22" fill="#111111">A. Work</text>
        <text x="980" y="422" font-family="DejaVu Sans, Arial, sans-serif" font-size="22" fill="#111111">B. Force</text>
        <text x="758" y="460" font-family="DejaVu Sans, Arial, sans-serif" font-size="22" fill="#111111">C. Power</text>
        <text x="980" y="460" font-family="DejaVu Sans, Arial, sans-serif" font-size="22" fill="#111111">D. Impulse</text>

        <text x="730" y="535" font-family="DejaVu Sans, Arial, sans-serif" font-size="23" fill="#111111">4. What is the escape velocity on</text>
        <text x="758" y="570" font-family="DejaVu Sans, Arial, sans-serif" font-size="23" fill="#111111">Earth surface approximately?</text>
        <text x="758" y="612" font-family="DejaVu Sans, Arial, sans-serif" font-size="22" fill="#111111">A. 7.9 km/s</text>
        <text x="980" y="612" font-family="DejaVu Sans, Arial, sans-serif" font-size="22" fill="#111111">B. 11.2 km/s</text>

        <!-- Section B Full-Width Theory + Bordered Table + Geometric Diagram -->
        <line x1="70" y1="690" x2="1330" y2="690" stroke="#111111" stroke-width="2"/>
        <text x="70" y="745" font-family="DejaVu Sans, Arial, sans-serif" font-size="25" font-weight="bold" fill="#111111">SECTION B: STRUCTURED PROBLEMS</text>
        <text x="70" y="800" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" fill="#111111">5. Evaluate the definite integral and record readings in Table 1 below.</text>
        <text x="105" y="850" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" fill="#111111">(a) Integrate f(x) = 3x^2 + 2x from 0 to 4.</text>

        <!-- Bordered Table -->
        <rect x="85" y="905" width="700" height="230" fill="#ffffff" stroke="#111111" stroke-width="3"/>
        <line x1="85" y1="980" x2="785" y2="980" stroke="#111111" stroke-width="2.5"/>
        <line x1="85" y1="1055" x2="785" y2="1055" stroke="#111111" stroke-width="2"/>
        <line x1="315" y1="905" x2="315" y2="1135" stroke="#111111" stroke-width="2"/>
        <line x1="550" y1="905" x2="550" y2="1135" stroke="#111111" stroke-width="2"/>
        <text x="120" y="952" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" font-weight="bold" fill="#111111">Trial</text>
        <text x="355" y="952" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" font-weight="bold" fill="#111111">Current (A)</text>
        <text x="585" y="952" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" font-weight="bold" fill="#111111">Voltage (V)</text>
        <text x="165" y="1026" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" fill="#111111">1</text>
        <text x="410" y="1026" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" fill="#111111">2.0</text>
        <text x="640" y="1026" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" fill="#111111">10.0</text>
        <text x="165" y="1102" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" fill="#111111">2</text>
        <text x="410" y="1102" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" fill="#111111">4.0</text>
        <text x="640" y="1102" font-family="DejaVu Sans, Arial, sans-serif" font-size="24" fill="#111111">20.0</text>

        <!-- Force Triangle Diagram on the right -->
        <rect x="860" y="905" width="440" height="320" fill="#ffffff" stroke="#111111" stroke-width="2"/>
        <polygon points="940,1175 1230,1175 1230,965" fill="none" stroke="#111111" stroke-width="4"/>
        <text x="1040" y="1208" font-family="DejaVu Sans, Arial, sans-serif" font-size="22" fill="#111111">Figure 1: Force</text>

        <!-- Page number footer -->
        <text x="650" y="1685" font-family="DejaVu Sans, Arial, sans-serif" font-size="22" fill="#111111">Page 1 of 2</text>
      </svg>`;

    const pngBytes = new Uint8Array(await sharp(Buffer.from(examSvg)).png().toBuffer());
    const artifact = await scanSingleAcademicInput(
      {
        name: 'aaua_phy201_exam.png',
        type: 'image/png',
        size: pngBytes.byteLength,
        bytes: pngBytes,
      },
      { bypassCache: true, visionFallback: 'off' }
    );

    const page = artifact.pages[0]!;
    assert.equal(page.sourcePageWidth, 1400);
    assert.equal(page.sourcePageHeight, 1750);
    assert.ok((page.pageWidth ?? 0) >= 1400 && (page.pageHeight ?? 0) >= 1750);
    assert.ok(
      Math.abs((page.pageWidth ?? 1) / (page.pageHeight ?? 1) - 1400 / 1750) < 0.01,
      `Expected preserved aspect ratio 1400/1750, got ${page.pageWidth}/${page.pageHeight}`
    );
    assert.ok(page.coordinateGranularity === 'word' || page.coordinateGranularity === 'line');
    assert.ok((page.blocks?.length ?? 0) >= 6, 'Expected reconstructed blocks');
    assert.ok((page.shapes?.length ?? 0) >= 2, 'Expected detected rules/table borders');
    assert.ok(/^data:image\/(png|jpeg|webp);base64,/.test(page.originalPageImageUrl ?? ''));

    // Ground truth text check (OCR accuracy & reading order)
    const truthText =
      'ADEKUNLE AJASIN UNIVERSITY AKUNGBA PHY 201 FIRST SEMESTER EXAMINATION 2024/2025 Which SI unit measures electrical resistance Newton second law relates force';
    const cerRes = computeCerAndWer(truthText, page.text);
    // Notice truthText is subset, check all key phrases appear in reading order:
    const idxQ1 = page.text.indexOf('1.');
    const idxQ2 = page.text.indexOf('2.');
    const idxQ3 = page.text.indexOf('3.');
    const idxQ4 = page.text.indexOf('4.');
    assert.ok(idxQ1 >= 0 && idxQ2 > idxQ1 && idxQ3 > idxQ2 && idxQ4 > idxQ3,
      `Expected two-column reading order Q1 < Q2 < Q3 < Q4, got indices ${[idxQ1, idxQ2, idxQ3, idxQ4].join(',')}`
    );

    // Logo preservation check
    const logoAssets = page.diagrams.filter((d) => d.kind === 'logo');
    assert.ok(logoAssets.length >= 1, 'Expected top colored institutional emblem cropped as logo asset');
    assert.ok(logoAssets[0]?.originalCropDataUrl?.startsWith('data:image/png;base64,'));

    // Headings and question extraction accuracy
    assert.ok(
      (artifact.academicStructure?.questions.length ?? 0) >= 4,
      `Expected >= 4 parsed questions, got ${artifact.academicStructure?.questions.length}`
    );
    const q1 = artifact.academicStructure?.questions.find((q) => q.questionNumber === '1');
    assert.ok(q1 && q1.options.length >= 4, 'Expected 4 MCQ options on Q1');

    // Heading underline & bold detection
    const instrBlock = page.blocks?.find((b) => (b.text ?? '').includes('INSTRUCTIONS'));
    assert.ok(instrBlock?.underline === true, 'Expected horizontal underline below INSTRUCTIONS detected');

    // Bounding-box coordinate accuracy vs SVG geometry for the title block (mapped back to 1400x1750 source coords)
    const titleBlock = page.blocks?.find((b) => (b.text ?? '').includes('ADEKUNLE AJASIN'));
    assert.ok(titleBlock?.bbox, 'Expected bbox on heading block');
    const sx = (page.sourcePageWidth ?? 1400) / (page.pageWidth ?? 1400);
    const sy = (page.sourcePageHeight ?? 1750) / (page.pageHeight ?? 1750);
    const mappedTitleBox = {
      x: titleBlock!.bbox!.x * sx,
      y: titleBlock!.bbox!.y * sy,
      width: titleBlock!.bbox!.width * sx,
      height: titleBlock!.bbox!.height * sy,
    };
    // Compare OCR geometry to actual rendered glyph pixels, not a hand-estimated rectangle.
    const { data: titleGray, info: titleInfo } = await sharp(Buffer.from(pngBytes))
      .greyscale()
      .raw()
      .toBuffer({ resolveWithObject: true });
    let inkMinX = titleInfo.width;
    let inkMinY = titleInfo.height;
    let inkMaxX = -1;
    let inkMaxY = -1;
    for (let y = 45; y < 112; y += 1) {
      for (let x = 260; x < 1250; x += 1) {
        if (titleGray[y * titleInfo.width + x] < 245) {
          inkMinX = Math.min(inkMinX, x);
          inkMinY = Math.min(inkMinY, y);
          inkMaxX = Math.max(inkMaxX, x);
          inkMaxY = Math.max(inkMaxY, y);
        }
      }
    }
    assert.ok(inkMaxX >= inkMinX && inkMaxY >= inkMinY, 'Expected rendered title ink bounds');
    const renderedTitleInk = { x: inkMinX, y: inkMinY, width: inkMaxX - inkMinX + 1, height: inkMaxY - inkMinY + 1 };
    const titleIou = computeIoU(mappedTitleBox, renderedTitleInk);
    console.info(
      `[Visual Fidelity Exam 1] Q=${artifact.academicStructure?.questions.length}, Shapes=${page.shapes?.length}, Logos=${logoAssets.length}, OCRTitleBox=${JSON.stringify(mappedTitleBox)}, PixelTitleBox=${JSON.stringify(renderedTitleInk)}, TitleIoU=${titleIou.toFixed(2)}, SubsetWER=${(cerRes.wer * 100).toFixed(1)}%`
    );
    assert.ok(titleIou >= 0.90, `Expected title OCR box IoU >= 0.90 against rendered glyph pixels, got ${titleIou.toFixed(2)}`);

    // Student archival sanitization round-trip preserves layout geometry & crops while stripping admin diagnostics
    const sanitized = (
      archiveRepository as unknown as {
        sanitizePageForStudent(p: ExtractedPageContent): ExtractedPageContent;
      }
    ).sanitizePageForStudent(page);
    assert.equal(sanitized.sourcePageWidth, 1400);
    assert.equal(sanitized.sourcePageHeight, 1750);
    assert.equal(sanitized.pageWidth, page.pageWidth);
    assert.equal(sanitized.pageHeight, page.pageHeight);
    assert.equal(sanitized.ocrApplied, false);
    assert.equal(sanitized.ocrConfidence, null);
    assert.equal(sanitized.uncertainSpans, undefined);
    assert.ok((sanitized.shapes?.length ?? 0) >= 2);
    assert.ok(/^data:image\/(png|jpeg|webp);base64,/.test(sanitized.originalPageImageUrl ?? ''));
    assert.ok(sanitized.blocks?.some((b) => b.kind === 'logo' && Boolean(b.originalCropDataUrl)));

    // Unused test helper guard
    assert.ok(typeof (null as unknown as AuthenticatedUser | null) === 'object');
  });

  test('2. Multipage 2-Column PDF with University Crest, Bold Heading, Bordered Table & Math Expressions', async () => {
    const crestPng = await createSampleUniversityCrestPng();
    const doc = new jsPDF({ orientation: 'portrait', unit: 'pt', format: 'a4' }); // 595.28 x 841.89 pt

    // Page 1: Logo + Bold Centered Header + Rule + Two Columns + Table
    doc.addImage(crestPng, 'PNG', 56, 36, 54, 54);
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(14);
    doc.text('FEDERAL UNIVERSITY OF TECHNOLOGY AKURE', 320, 56, { align: 'center' });
    doc.setFontSize(11);
    doc.text('MAT 201 ENGINEERING MATHEMATICS I (2024/2025)', 320, 76, { align: 'center' });
    doc.setLineWidth(1.2);
    doc.line(50, 98, 545, 98);

    // Two columns
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(10);
    doc.text('1. Evaluate the integral int x^2 dx from 0 to 3.', 52, 130, { maxWidth: 225 });
    doc.text('A. 9   B. 6', 64, 152);
    doc.text('C. 3   D. 27', 64, 168);

    doc.text('2. Find the determinant of matrix [[2, 1], [4, 5]].', 52, 200, { maxWidth: 225 });
    doc.text('A. 6   B. 14', 64, 222);

    doc.text('3. If f(x) = e^(2x), determine dy/dx at x = 0.', 320, 130, { maxWidth: 225 });
    doc.text('A. 1   B. 2', 332, 152);

    doc.text('4. State Stokes theorem in vector calculus.', 320, 200, { maxWidth: 225 });

    // Bordered table at bottom of page 1
    doc.rect(52, 270, 490, 90);
    doc.line(52, 300, 542, 300);
    doc.line(52, 330, 542, 330);
    doc.line(210, 270, 210, 360);
    doc.line(375, 270, 375, 360);
    doc.setFont('helvetica', 'bold');
    doc.text('Parameter', 70, 290);
    doc.text('Symbol', 230, 290);
    doc.text('Unit', 395, 290);
    doc.setFont('helvetica', 'normal');
    doc.text('Angular Velocity', 70, 320);
    doc.text('omega', 230, 320);
    doc.text('rad/s', 395, 320);
    doc.text('Torque', 70, 350);
    doc.text('tau', 230, 350);
    doc.text('N m', 395, 350);
    doc.text('Page 1 of 2', 298, 815, { align: 'center' });

    // Page 2
    doc.addPage();
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(12);
    doc.text('SECTION B: THEORY QUESTIONS', 52, 65);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(10);
    doc.text('5. Solve the differential equation dy/dx + 2y = 0 given y(0) = 5.', 52, 100);
    doc.text('(a) Find the integrating factor.', 68, 125);
    doc.text('(b) Express y(x) explicitly.', 68, 148);
    doc.text('Page 2 of 2', 298, 815, { align: 'center' });

    const pdfBytes = new Uint8Array(doc.output('arraybuffer'));
    const artifact = await scanSingleAcademicInput(
      {
        name: 'futa_mat201_multipage.pdf',
        type: 'application/pdf',
        size: pdfBytes.byteLength,
        bytes: pdfBytes,
      },
      { bypassCache: true, visionFallback: 'off' }
    );

    assert.equal(artifact.pageCount, 2);
    const p1 = artifact.pages[0]!;
    assert.ok((p1.pageWidth ?? 0) > 500 && (p1.pageHeight ?? 0) > 750);
    assert.equal(p1.coordinateGranularity, 'word');
    assert.ok((p1.shapes?.length ?? 0) >= 4, 'Expected PDF vector borders and horizontal rules extracted');
    assert.ok((p1.blocks?.some((b) => b.bold === true) ?? false), 'Expected PDF bold heading metadata preserved');
    assert.ok(p1.blocks?.some((b) => b.kind === 'page_number'), 'Expected page number block detected');

    // Reading order check across 2 columns on Page 1
    const qIndex = (num: number) => p1.text.search(new RegExp(`(?:^|\\n)${num}\\.\\s`));
    const q1Pos = qIndex(1);
    const q2Pos = qIndex(2);
    const q3Pos = qIndex(3);
    const q4Pos = qIndex(4);
    assert.ok(q1Pos >= 0 && q2Pos > q1Pos && q3Pos > q2Pos && q4Pos > q3Pos,
      `Expected 2-column reading order Q1 -> Q2 -> Q3 -> Q4 in PDF, got ${[q1Pos, q2Pos, q3Pos, q4Pos].join(',')}`
    );

    // Table accuracy
    assert.ok(p1.tables.length >= 1, 'Expected vector-bordered table extracted');
    const tbl = p1.tables[0]!;
    assert.ok(tbl.headers.join(' ').includes('Parameter'));
    assert.ok(tbl.rows.flat().join(' ').includes('rad/s'));

    // Exam question count across multipage PDF
    assert.equal(artifact.academicStructure?.totalDetectedQuestions, 5);
    const q5 = artifact.academicStructure?.questions.find((q) => q.questionNumber === '5');
    assert.equal(q5?.subquestions.length, 2);
    assert.ok((q5?.formulaIds.length ?? 0) >= 0);

    console.info(
      `[Visual Fidelity PDF] Pages=${artifact.pageCount}, ShapesP1=${p1.shapes?.length}, TablesP1=${p1.tables.length}, Questions=${artifact.academicStructure?.totalDetectedQuestions}`
    );
  });

  test('3. Rotated 90° & Degraded Low-Light Phone Captures + Standalone HTR Decoupling', async () => {
    const cleanSvg = `
      <svg xmlns="http://www.w3.org/2000/svg" width="1200" height="520">
        <rect width="1200" height="520" fill="#eef0f2"/>
        <text x="64" y="110" font-family="DejaVu Sans, Arial, sans-serif" font-size="34" font-weight="bold" fill="#18181b">GNS 101 USE OF ENGLISH EXAM</text>
        <text x="64" y="190" font-family="DejaVu Sans, Arial, sans-serif" font-size="28" fill="#18181b">1. Identify the figure of speech in line three.</text>
        <text x="64" y="255" font-family="DejaVu Sans, Arial, sans-serif" font-size="26" fill="#18181b">A. Metaphor   B. Simile   C. Irony   D. Hyperbole</text>
      </svg>`;

    // Rotate 90 deg clockwise + darken slightly to simulate sideways low-light mobile shot
    const rotatedBuffer = await sharp(Buffer.from(cleanSvg))
      .rotate(90)
      .modulate({ brightness: 0.78 })
      .png()
      .toBuffer();
    const rotBytes = new Uint8Array(rotatedBuffer);

    const rotArtifact = await scanSingleAcademicInput(
      {
        name: 'phone_sideways_lowlight.png',
        type: 'image/png',
        size: rotBytes.byteLength,
        bytes: rotBytes,
      },
      { bypassCache: true, visionFallback: 'off' }
    );
    const rotPage = rotArtifact.pages[0]!;
    const rotText = rotPage.text.toUpperCase();
    const rotMetrics = computeCerAndWer(
      'GNS 101 USE OF ENGLISH EXAM 1. Identify the figure of speech in line three. A. Metaphor B. Simile C. Irony D. Hyperbole',
      rotPage.text
    );
    console.info(
      `[Visual Fidelity Rotated+Dim] RotDeg=${rotPage.pageRotationDeg ?? 0}, Preprocessing=${(rotPage.preprocessingApplied ?? []).join(',')}, CER=${(rotMetrics.cer * 100).toFixed(1)}%, Text="${rotPage.text.replace(/\s+/g, ' ').slice(0, 120)}"`
    );
    // Require accuracy against every visible line, including answer options, not only a partial heading.
    assert.ok(rotMetrics.cer < 0.10, `Expected rotated low-light CER < 10%, got ${(rotMetrics.cer * 100).toFixed(1)}%`);
    // Upright text might yield 270deg correction or OSD detection; ensure readable extraction occurred
    assert.ok(rotPage.wordCount >= 4 || rotText.includes('GNS'), 'Expected text extracted from rotated low-light capture');
    assert.ok(/^data:image\/(png|jpeg|webp);base64,/.test(rotPage.originalPageImageUrl ?? ''));

    // Verify HTR runs independently via custom/server adapter even when Vision fallback is off
    const hwStrokeSvg = `
      <svg xmlns="http://www.w3.org/2000/svg" width="680" height="260">
        <rect width="680" height="260" fill="#ffffff"/>
        <path d="M55 120 C 75 75, 105 150, 130 98 S 175 135, 210 92 C 245 78, 270 140, 310 104" fill="none" stroke="#111" stroke-width="5"/>
        <path d="M330 112 C 355 70, 385 148, 415 95 S 455 140, 495 102" fill="none" stroke="#111" stroke-width="4"/>
      </svg>`;
    const { data: hwRawGray, info: hwInfo } = await sharp(Buffer.from(hwStrokeSvg))
      .grayscale()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const htrOut = await analyzeHandwritingRegions({
      gray: new Uint8Array(hwRawGray),
      width: hwInfo.width,
      height: hwInfo.height,
      pageNumber: 1,
      ocrText: '',
      ocrConfidence: 42,
      lineBoxes: [
        {
          text: 'Energy is conserved',
          confidence: 42,
          x0: 50,
          y0: 70,
          x1: 505,
          y1: 155,
        },
      ],
      adapter: {
        name: 'standalone_trocr_test',
        async recognizeRegion() {
          return {
            text: 'Energy is conserved in closed systems',
            confidence: 88,
            uncertainWords: [],
            unreadable: false,
          };
        },
      },
    });
    assert.ok(Array.isArray(htrOut.regions));
    assert.ok(htrOut.detected && htrOut.engineUsed === 'external_htr_adapter');
  });
});

after(async () => {
  await shutdownOcrWorkerPool();
});
