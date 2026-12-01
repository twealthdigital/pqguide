/**
 * Draws synthetic exam pages with KNOWN truth (text, positions, figure boxes),
 * and produces degraded variants of each page.
 *
 * Truth is always expressed in the coordinate space of the FLAT, undistorted
 * page (what a perfect typed replica should look like). Degraded variants keep
 * the same truth: a scanner that straightens a rotated or skewed photo is
 * expected to land blocks at the flat-page positions.
 */
import sharp from 'sharp';
import type { Box } from './fidelity.ts';

export const PAGE_W = 1240;
export const PAGE_H = 1754;
const FONT = 'DejaVu Sans, Liberation Sans, Arial, sans-serif';

export type PageKind =
  | 'title_centered'
  | 'questions_wrapped'
  | 'two_column'
  | 'ruled_table'
  | 'boxed_diagram'
  | 'logo_header'
  | 'photo_block';

export const PAGE_KINDS: PageKind[] = [
  'title_centered',
  'questions_wrapped',
  'two_column',
  'ruled_table',
  'boxed_diagram',
  'logo_header',
  'photo_block',
];

export type DegradeVariant = 'flat' | 'rotate2' | 'perspective' | 'shadow' | 'jpeg35' | 'lowres';
export type RealisticDegradeVariant =
  | 'phone_perspective_shadow' | 'hard_shadow' | 'crease_fold' | 'curved_page'
  | 'faded_print' | 'heavy_jpeg' | 'motion_blur' | 'skew_2deg'
  | 'dark_border_fingers' | 'lowres_600';
export const REALISTIC_DEGRADE_VARIANTS: RealisticDegradeVariant[] = [
  'phone_perspective_shadow','hard_shadow','crease_fold','curved_page','faded_print',
  'heavy_jpeg','motion_blur','skew_2deg','dark_border_fingers','lowres_600',
];

export const DEGRADE_VARIANTS: DegradeVariant[] = ['flat', 'rotate2', 'perspective', 'shadow', 'jpeg35', 'lowres'];

export interface TruthBlock {
  id: string;
  kind: 'heading' | 'subheading' | 'paragraph' | 'question' | 'subquestion' | 'table';
  text: string;
  bbox: Box;
}

export interface TruthFigure {
  id: string;
  kind: 'diagram' | 'logo' | 'photo';
  bbox: Box;
}

export interface BasePage {
  name: PageKind;
  width: number;
  height: number;
  pngBytes: Uint8Array;
  /** Raw RGB (3 channels) of the flat page, used to build degraded variants. */
  rgb: Uint8Array;
  truthBlocks: TruthBlock[];
  truthFigureBoxes: TruthFigure[];
}

export interface TestPage {
  name: PageKind;
  variant: DegradeVariant | RealisticDegradeVariant;
  fileName: string;
  mimeType: 'image/png' | 'image/jpeg';
  bytes: Uint8Array;
  /** Truth page space (the flat page). Same for every variant of one page. */
  width: number;
  height: number;
  /** Size of the image actually handed to the scanner. */
  imageWidth: number;
  imageHeight: number;
  truthBlocks: TruthBlock[];
  truthFigureBoxes: TruthFigure[];
}

/* ------------------------------ drawing helpers ----------------------------- */

interface Line {
  text: string;
  x: number;
  y: number;
  size: number;
  bold?: boolean;
  anchor?: 'start' | 'middle';
}

interface TextEl {
  id: string;
  kind: TruthBlock['kind'];
  text: string;
  svg: string;
}

interface FigureEl {
  id: string;
  kind: TruthFigure['kind'];
  svg: string;
  bbox: Box;
}

interface PageSpec {
  texts: TextEl[];
  figures: FigureEl[];
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function lineSvg(l: Line): string {
  return `<text x="${l.x}" y="${l.y}" text-anchor="${l.anchor ?? 'start'}" font-family="${FONT}" font-size="${l.size}" font-weight="${l.bold ? 'bold' : 'normal'}" fill="#111111">${esc(l.text)}</text>`;
}

function textEl(id: string, kind: TruthBlock['kind'], lines: Line[]): TextEl {
  return { id, kind, text: lines.map((l) => l.text).join(' '), svg: lines.map(lineSvg).join('') };
}

function wrap(text: string, maxChars: number): string[] {
  const out: string[] = [];
  let cur = '';
  for (const word of text.split(/\s+/)) {
    if (cur && (cur + ' ' + word).length > maxChars) {
      out.push(cur);
      cur = word;
    } else {
      cur = cur ? cur + ' ' + word : word;
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** Wrapped paragraph as lines starting at (x, y0). */
function wrapped(text: string, x: number, y0: number, size: number, maxChars: number, gap: number): Line[] {
  return wrap(text, maxChars).map((t, i) => ({ text: t, x, y: y0 + i * gap, size }));
}

function svgDoc(inner: string, w = PAGE_W, h = PAGE_H): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="${w}" height="${h}" fill="#ffffff"/>${inner}</svg>`;
}

/** Exact ink bounding box of an SVG fragment drawn alone on a white page. */
async function inkBox(fragment: string): Promise<Box> {
  const { data, info } = await sharp(Buffer.from(svgDoc(fragment)))
    .greyscale()
    .raw()
    .toBuffer({ resolveWithObject: true });
  let x0 = info.width;
  let y0 = info.height;
  let x1 = -1;
  let y1 = -1;
  for (let y = 0; y < info.height; y += 1) {
    const row = y * info.width;
    for (let x = 0; x < info.width; x += 1) {
      if (data[row + x] < 160) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  if (x1 < 0) throw new Error('pageFactory: element drew no ink');
  return { x: x0, y: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 };
}

/* ---------------------------------- figures --------------------------------- */

function diagramFigure(id: string, x: number, y: number, w: number, h: number): FigureEl {
  const cx = x + w / 2;
  const cy = y + h / 2;
  const svg =
    `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="none" stroke="#000" stroke-width="4"/>` +
    `<circle cx="${x + w * 0.25}" cy="${cy}" r="${h * 0.22}" fill="none" stroke="#000" stroke-width="4"/>` +
    `<rect x="${cx - w * 0.08}" y="${cy - h * 0.2}" width="${w * 0.16}" height="${h * 0.4}" fill="none" stroke="#000" stroke-width="4"/>` +
    `<polygon points="${x + w * 0.75},${cy - h * 0.25} ${x + w * 0.9},${cy + h * 0.25} ${x + w * 0.6},${cy + h * 0.25}" fill="none" stroke="#000" stroke-width="4"/>` +
    `<line x1="${x + w * 0.25 + h * 0.22}" y1="${cy}" x2="${cx - w * 0.08}" y2="${cy}" stroke="#000" stroke-width="4"/>` +
    `<line x1="${cx + w * 0.08}" y1="${cy}" x2="${x + w * 0.64}" y2="${cy}" stroke="#000" stroke-width="4"/>`;
  return { id, kind: 'diagram', svg, bbox: { x: x - 2, y: y - 2, width: w + 4, height: h + 4 } };
}

function logoFigure(id: string, x: number, y: number, s: number): FigureEl {
  const svg =
    `<rect x="${x}" y="${y}" width="${s}" height="${s}" rx="${s * 0.18}" fill="#1b3a6b"/>` +
    `<circle cx="${x + s / 2}" cy="${y + s * 0.42}" r="${s * 0.24}" fill="#ffffff"/>` +
    `<polygon points="${x + s * 0.5},${y + s * 0.22} ${x + s * 0.68},${y + s * 0.62} ${x + s * 0.32},${y + s * 0.62}" fill="#1b3a6b"/>` +
    `<rect x="${x + s * 0.2}" y="${y + s * 0.74}" width="${s * 0.6}" height="${s * 0.1}" fill="#f2c230"/>`;
  return { id, kind: 'logo', svg, bbox: { x, y, width: s, height: s } };
}

function photoFigure(id: string, x: number, y: number, w: number, h: number): FigureEl {
  const svg =
    `<defs>` +
    `<linearGradient id="sky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#4d7fb8"/><stop offset="0.55" stop-color="#cfe0ef"/><stop offset="0.56" stop-color="#5f8a3c"/><stop offset="1" stop-color="#2d4a1c"/></linearGradient>` +
    `<radialGradient id="sun" cx="0.5" cy="0.5" r="0.5"><stop offset="0" stop-color="#fff6c8"/><stop offset="1" stop-color="#fff6c8" stop-opacity="0"/></radialGradient>` +
    `</defs>` +
    `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="url(#sky)"/>` +
    `<circle cx="${x + w * 0.78}" cy="${y + h * 0.22}" r="${h * 0.2}" fill="url(#sun)"/>` +
    `<polygon points="${x},${y + h * 0.56} ${x + w * 0.25},${y + h * 0.3} ${x + w * 0.5},${y + h * 0.56}" fill="#4a5d4a"/>` +
    `<polygon points="${x + w * 0.35},${y + h * 0.56} ${x + w * 0.65},${y + h * 0.25} ${x + w},${y + h * 0.56}" fill="#394a3a"/>` +
    `<ellipse cx="${x + w * 0.3}" cy="${y + h * 0.8}" rx="${w * 0.22}" ry="${h * 0.08}" fill="#3a5a25" opacity="0.7"/>`;
  return { id, kind: 'photo', svg, bbox: { x, y, width: w, height: h } };
}

/* ----------------------------------- pages ---------------------------------- */

const Q_OS =
  'Define process scheduling and explain how the operating system decides which process runs next on a single processor.';
const Q_DEADLOCK =
  'State the four necessary conditions for deadlock and describe one method used to prevent it in a real system.';

function specTitleCentered(): PageSpec {
  const c = PAGE_W / 2;
  return {
    texts: [
      textEl('t1', 'heading', [{ text: 'UNIVERSITY OF LAGOS EXAMINATIONS', x: c, y: 230, size: 46, bold: true, anchor: 'middle' }]),
      textEl('t2', 'subheading', [{ text: 'DEPARTMENT OF COMPUTER SCIENCE', x: c, y: 310, size: 36, bold: true, anchor: 'middle' }]),
      textEl('t3', 'subheading', [{ text: 'FIRST SEMESTER EXAMINATION 2024/2025', x: c, y: 380, size: 32, anchor: 'middle' }]),
      textEl('t4', 'paragraph', [{ text: 'COURSE CODE: CSC 304 - OPERATING SYSTEMS', x: c, y: 450, size: 32, anchor: 'middle' }]),
      textEl('t5', 'paragraph', wrapped('Time allowed: 2 hours. Answer all questions in Section A and any two questions in Section B.', 110, 620, 32, 52, 52)),
    ],
    figures: [],
  };
}

function specQuestionsWrapped(): PageSpec {
  const texts: TextEl[] = [textEl('h1', 'heading', [{ text: 'SECTION A', x: 110, y: 200, size: 40, bold: true }])];
  let y = 300;
  const gap = 52;
  const add = (id: string, kind: TruthBlock['kind'], text: string, x: number, maxChars: number) => {
    const lines = wrapped(text, x, y, 32, maxChars, gap);
    texts.push(textEl(id, kind, lines));
    y += lines.length * gap + 14;
  };
  add('q1', 'question', '1. ' + Q_OS, 110, 52);
  add('q1a', 'subquestion', '(a) Describe the role of the dispatcher during a context switch.', 170, 48);
  add('q1b', 'subquestion', '(b) Calculate the average waiting time for three processes with burst times of 6, 8 and 4 milliseconds.', 170, 48);
  y += 30;
  add('q2', 'question', '2. ' + Q_DEADLOCK, 110, 52);
  add('q2a', 'subquestion', '(a) Explain the difference between deadlock and starvation.', 170, 48);
  add('q2b', 'subquestion', '(b) Give one example of resource ordering.', 170, 48);
  return { texts, figures: [] };
}

function specTwoColumn(): PageSpec {
  const left =
    'Explain the difference between a process and a thread in an operating system. Give two benefits of multithreading on a modern processor and one risk that programmers must manage carefully.';
  const right =
    'Describe how virtual memory allows a program larger than physical memory to run. Explain what happens when a page fault occurs and how the operating system recovers from it.';
  return {
    texts: [
      textEl('h1', 'heading', [{ text: 'SECTION B', x: PAGE_W / 2, y: 200, size: 42, bold: true, anchor: 'middle' }]),
      textEl('c1', 'paragraph', wrapped(left, 100, 320, 30, 27, 50)),
      textEl('c2', 'paragraph', wrapped(right, 660, 320, 30, 27, 50)),
    ],
    figures: [],
  };
}

function specRuledTable(): PageSpec {
  const x0 = 120;
  const y0 = 380;
  const cols = [300, 360, 340];
  const rowH = 84;
  const rows = [
    ['Process', 'Arrival', 'Burst'],
    ['P1', '0', '5'],
    ['P2', '1', '3'],
    ['P3', '2', '8'],
    ['P4', '3', '6'],
  ];
  const totalW = cols.reduce((a, b) => a + b, 0);
  const totalH = rowH * rows.length;
  let svg = '';
  for (let r = 0; r <= rows.length; r += 1) {
    svg += `<line x1="${x0}" y1="${y0 + r * rowH}" x2="${x0 + totalW}" y2="${y0 + r * rowH}" stroke="#000" stroke-width="3"/>`;
  }
  let cx = x0;
  for (let c = 0; c <= cols.length; c += 1) {
    svg += `<line x1="${cx}" y1="${y0}" x2="${cx}" y2="${y0 + totalH}" stroke="#000" stroke-width="3"/>`;
    cx += cols[c] ?? 0;
  }
  rows.forEach((row, r) => {
    let x = x0;
    row.forEach((cell, c) => {
      svg += lineSvg({ text: cell, x: x + 24, y: y0 + r * rowH + 54, size: 32, bold: r === 0 });
      x += cols[c];
    });
  });
  return {
    texts: [
      textEl('h1', 'heading', [{ text: 'QUESTION 3', x: 110, y: 230, size: 40, bold: true }]),
      { id: 'tbl', kind: 'table', text: rows.map((r) => r.join(' ')).join(' '), svg },
      textEl('p1', 'paragraph', wrapped('Study the table above and calculate the average turnaround time using first come first served.', 110, 920, 32, 52, 52)),
    ],
    figures: [],
  };
}

function specBoxedDiagram(): PageSpec {
  return {
    texts: [
      textEl('q1', 'question', wrapped('1. ' + 'Study the diagram below and name the three components shown.', 110, 250, 32, 52, 52)),
      textEl('q2', 'question', wrapped('2. ' + 'Explain how data moves from the first component to the last.', 110, 930, 32, 52, 52)),
    ],
    figures: [diagramFigure('d1', 200, 420, 840, 400)],
  };
}

function specLogoHeader(): PageSpec {
  return {
    texts: [
      textEl('h1', 'heading', [{ text: 'ADEKUNLE AJASIN UNIVERSITY', x: 720, y: 170, size: 42, bold: true, anchor: 'middle' }]),
      textEl('h2', 'subheading', [{ text: 'AKUNGBA AKOKO, ONDO STATE', x: 720, y: 235, size: 32, anchor: 'middle' }]),
      textEl('p1', 'paragraph', wrapped('1. ' + Q_OS, 110, 420, 32, 52, 52)),
    ],
    figures: [logoFigure('logo', 100, 100, 150)],
  };
}

function specPhotoBlock(): PageSpec {
  return {
    texts: [
      textEl('h1', 'heading', [{ text: 'COMPREHENSION PASSAGE', x: 110, y: 200, size: 40, bold: true }]),
      textEl('p1', 'paragraph', [{ text: 'Figure 1: A farm in the hills at sunrise.', x: 110, y: 920, size: 30 }]),
      textEl('q1', 'question', wrapped('1. Describe two things you can see in the picture above.', 110, 1020, 32, 52, 52)),
    ],
    figures: [photoFigure('photo', 160, 300, 920, 540)],
  };
}

const SPECS: Record<PageKind, () => PageSpec> = {
  title_centered: specTitleCentered,
  questions_wrapped: specQuestionsWrapped,
  two_column: specTwoColumn,
  ruled_table: specRuledTable,
  boxed_diagram: specBoxedDiagram,
  logo_header: specLogoHeader,
  photo_block: specPhotoBlock,
};

/** Draws one flat page and returns it with its truth. */
export async function createBasePage(name: PageKind): Promise<BasePage> {
  const spec = SPECS[name]();
  const body = spec.texts.map((t) => t.svg).join('') + spec.figures.map((f) => f.svg).join('');
  const doc = svgDoc(body);
  const pngBytes = new Uint8Array(await sharp(Buffer.from(doc)).png().toBuffer());
  const rgb = new Uint8Array(await sharp(Buffer.from(doc)).removeAlpha().raw().toBuffer());
  const truthBlocks: TruthBlock[] = [];
  for (const t of spec.texts) {
    truthBlocks.push({ id: t.id, kind: t.kind, text: t.text, bbox: await inkBox(t.svg) });
  }
  const truthFigureBoxes: TruthFigure[] = spec.figures.map((f) => ({ id: f.id, kind: f.kind, bbox: f.bbox }));
  return { name, width: PAGE_W, height: PAGE_H, pngBytes, rgb, truthBlocks, truthFigureBoxes };
}

/* --------------------------------- degradation ------------------------------- */

function sampleRgb(src: Uint8Array, w: number, h: number, sx: number, sy: number, out: Uint8Array, o: number, bg: [number, number, number]): void {
  if (sx < 0 || sy < 0 || sx > w - 1 || sy > h - 1) {
    out[o] = bg[0];
    out[o + 1] = bg[1];
    out[o + 2] = bg[2];
    return;
  }
  const x0 = Math.floor(sx);
  const y0 = Math.floor(sy);
  const x1 = Math.min(x0 + 1, w - 1);
  const y1 = Math.min(y0 + 1, h - 1);
  const fx = sx - x0;
  const fy = sy - y0;
  for (let c = 0; c < 3; c += 1) {
    const top = src[(y0 * w + x0) * 3 + c] * (1 - fx) + src[(y0 * w + x1) * 3 + c] * fx;
    const bot = src[(y1 * w + x0) * 3 + c] * (1 - fx) + src[(y1 * w + x1) * 3 + c] * fx;
    out[o + c] = Math.round(top * (1 - fy) + bot * fy);
  }
}

/** Rotate about the page centre by `deg` (clockwise), same canvas size, white fill. */
function rotateRgb(src: Uint8Array, w: number, h: number, deg: number): Uint8Array {
  const rad = (deg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const cx = w / 2;
  const cy = h / 2;
  const out = new Uint8Array(w * h * 3);
  for (let v = 0; v < h; v += 1) {
    for (let u = 0; u < w; u += 1) {
      const dx = u - cx;
      const dy = v - cy;
      // inverse rotation: destination -> source
      const sx = dx * cos + dy * sin + cx;
      const sy = -dx * sin + dy * cos + cy;
      sampleRgb(src, w, h, sx, sy, out, (v * w + u) * 3, [255, 255, 255]);
    }
  }
  return out;
}

/** Solves the homography mapping the 4 `from` points to the 4 `to` points. */
function solveHomography(from: Array<[number, number]>, to: Array<[number, number]>): number[] {
  const n = 8;
  const M: number[][] = [];
  for (let i = 0; i < 4; i += 1) {
    const [u, v] = from[i];
    const [x, y] = to[i];
    M.push([u, v, 1, 0, 0, 0, -x * u, -x * v, x]);
    M.push([0, 0, 0, u, v, 1, -y * u, -y * v, y]);
  }
  for (let col = 0; col < n; col += 1) {
    let p = col;
    for (let r = col + 1; r < n; r += 1) if (Math.abs(M[r][col]) > Math.abs(M[p][col])) p = r;
    [M[col], M[p]] = [M[p], M[col]];
    const d = M[col][col];
    for (let k = col; k <= n; k += 1) M[col][k] /= d;
    for (let r = 0; r < n; r += 1) {
      if (r === col) continue;
      const f = M[r][col];
      for (let k = col; k <= n; k += 1) M[r][k] -= f * M[col][k];
    }
  }
  return M.map((r) => r[n]);
}

/** Page photographed at an angle: keystone quad on a dark desk background. */
function perspectiveRgb(src: Uint8Array, w: number, h: number): Uint8Array {
  const quad: Array<[number, number]> = [
    [w * 0.07, h * 0.05],
    [w * 0.94, h * 0.03],
    [w * 0.97, h * 0.96],
    [w * 0.04, h * 0.93],
  ];
  const srcQuad: Array<[number, number]> = [
    [0, 0],
    [w - 1, 0],
    [w - 1, h - 1],
    [0, h - 1],
  ];
  const [h0, h1, h2, h3, h4, h5, h6, h7] = solveHomography(quad, srcQuad);
  const out = new Uint8Array(w * h * 3);
  const desk: [number, number, number] = [74, 62, 52];
  for (let v = 0; v < h; v += 1) {
    for (let u = 0; u < w; u += 1) {
      const den = h6 * u + h7 * v + 1;
      sampleRgb(src, w, h, (h0 * u + h1 * v + h2) / den, (h3 * u + h4 * v + h5) / den, out, (v * w + u) * 3, desk);
    }
  }
  return out;
}

/** Soft shadow: darkens towards the bottom-right, down to ~55% brightness. */
function shadowRgb(src: Uint8Array, w: number, h: number): Uint8Array {
  const out = new Uint8Array(src.length);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const t = Math.min(1, Math.max(0, 0.7 * (x / w) + 0.3 * (y / h)));
      const f = 1 - 0.45 * t * t;
      const o = (y * w + x) * 3;
      out[o] = Math.round(src[o] * f);
      out[o + 1] = Math.round(src[o + 1] * f);
      out[o + 2] = Math.round(src[o + 2] * f);
    }
  }
  return out;
}


function hardShadowRgb(src: Uint8Array, w: number, h: number): Uint8Array {
  const out = new Uint8Array(src.length);
  for (let y=0;y<h;y++) for(let x=0;x<w;x++) {
    const f=Math.max(0.34,(1-0.3*x/w-0.12*y/h)*(x>w*0.56&&y>h*0.16?0.48:1)*(x>w*0.48?0.84:1));
    const o=(y*w+x)*3; for(let c=0;c<3;c++) out[o+c]=Math.round(src[o+c]*f);
  }
  return out;
}
function creaseFoldRgb(src: Uint8Array, w: number, h: number): Uint8Array {
  const out=new Uint8Array(src.length);
  const g=(d:number,s:number)=>Math.exp(-(d*d)/(2*s*s));
  for(let y=0;y<h;y++) for(let x=0;x<w;x++) {
    const vx=x-w*0.49,hy=y-h*0.57;
    const f=Math.max(0.3,Math.min(1.08,(1-0.54*g(vx,7)-0.14*g(vx-13,4)+0.08*g(vx+9,3))*(1-0.44*g(hy,6)-0.12*g(hy+12,4)+0.06*g(hy-10,3))));
    const o=(y*w+x)*3; for(let c=0;c<3;c++) out[o+c]=Math.max(0,Math.min(255,Math.round(src[o+c]*f)));
  }
  return out;
}
function curvedPageRgb(src: Uint8Array, w: number, h: number): Uint8Array {
  const out=new Uint8Array(w*h*3), amplitude=Math.max(12,Math.min(34,h*0.018));
  for(let y=0;y<h;y++) for(let x=0;x<w;x++) {
    const shift=amplitude*Math.sin(Math.PI*x/Math.max(1,w-1));
    sampleRgb(src,w,h,x,y+shift,out,(y*w+x)*3,[255,255,255]);
  }
  return out;
}
function fadedPrintRgb(src: Uint8Array): Uint8Array {
  const out=new Uint8Array(src.length);
  for(let i=0;i<src.length;i++) out[i]=Math.max(0,Math.min(255,Math.round(246-(246-src[i])*0.42)));
  return out;
}
function motionBlurRgb(src: Uint8Array,w:number,h:number): Uint8Array {
  const out=new Uint8Array(src.length), sample=new Uint8Array(3);
  for(let y=0;y<h;y++) for(let x=0;x<w;x++) {
    const a=[0,0,0];
    for(let tap=-3;tap<=3;tap++) {
      sampleRgb(src,w,h,x+tap,y+tap*0.32,sample,0,[255,255,255]);
      for(let c=0;c<3;c++) a[c]+=sample[c];
    }
    const o=(y*w+x)*3; for(let c=0;c<3;c++) out[o+c]=Math.round(a[c]/7);
  }
  return out;
}
function darkBorderFingersRgb(src: Uint8Array,w:number,h:number): Uint8Array {
  const out=src.slice(), fingers=[{cx:22,cy:h*0.3,rx:30,ry:h*0.075},{cx:w-18,cy:h*0.72,rx:31,ry:h*0.065}];
  for(let y=0;y<h;y++) for(let x=0;x<w;x++) {
    const o=(y*w+x)*3;
    if(x<22||x>=w-22||y<18||y>=h-18) for(let c=0;c<3;c++) out[o+c]=Math.round(out[o+c]*0.38);
    for(const f of fingers) {
      const dx=(x-f.cx)/f.rx,dy=(y-f.cy)/f.ry;
      if(dx*dx+dy*dy<=1){out[o]=164;out[o+1]=113;out[o+2]=89;}
    }
  }
  return out;
}
export async function degradeRealisticPage(base:BasePage,variant:RealisticDegradeVariant):Promise<TestPage>{
  const {width:w,height:h}=base; let bytes:Uint8Array; let mimeType:TestPage['mimeType']='image/png';
  let imageWidth=w,imageHeight=h;
  const encode=async(rgb:Uint8Array)=>new Uint8Array(await sharp(Buffer.from(rgb),{raw:{width:w,height:h,channels:3}}).png().toBuffer());
  switch(variant){
    case 'phone_perspective_shadow': {
      const photo=shadowRgb(perspectiveRgb(base.rgb,w,h),w,h);
      bytes=new Uint8Array(await sharp(Buffer.from(photo),{raw:{width:w,height:h,channels:3}}).jpeg({quality:68,mozjpeg:true}).toBuffer());
      mimeType='image/jpeg'; break;
    }
    case 'hard_shadow': bytes=await encode(hardShadowRgb(base.rgb,w,h)); break;
    case 'crease_fold': bytes=await encode(creaseFoldRgb(base.rgb,w,h)); break;
    case 'curved_page': bytes=await encode(curvedPageRgb(base.rgb,w,h)); break;
    case 'faded_print': bytes=await encode(fadedPrintRgb(base.rgb)); break;
    case 'heavy_jpeg':
      bytes=new Uint8Array(await sharp(Buffer.from(base.pngBytes)).jpeg({quality:12,mozjpeg:true}).toBuffer()); mimeType='image/jpeg'; break;
    case 'motion_blur': bytes=await encode(motionBlurRgb(base.rgb,w,h)); break;
    case 'skew_2deg':
      bytes=new Uint8Array(await sharp(Buffer.from(base.pngBytes)).rotate(2.1,{background:'#fff'}).png().toBuffer()); break;
    case 'dark_border_fingers': bytes=await encode(darkBorderFingersRgb(base.rgb,w,h)); break;
    case 'lowres_600':
      imageWidth=600; imageHeight=Math.max(1,Math.round(h*imageWidth/w));
      bytes=new Uint8Array(await sharp(Buffer.from(base.pngBytes)).resize({width:imageWidth,height:imageHeight,kernel:'lanczos3'}).png().toBuffer()); break;
  }
  return {name:base.name,variant,fileName:`${base.name}__real_${variant}.${mimeType==='image/jpeg'?'jpg':'png'}`,
    mimeType,bytes,width:w,height:h,imageWidth,imageHeight,truthBlocks:base.truthBlocks,truthFigureBoxes:base.truthFigureBoxes};
}
export async function buildRealisticTestPages():Promise<TestPage[]>{
  const out:TestPage[]=[];
  for(const kind of PAGE_KINDS){const base=await createBasePage(kind);for(const v of REALISTIC_DEGRADE_VARIANTS)out.push(await degradeRealisticPage(base,v));}
  return out;
}

export async function degradePage(base: BasePage, variant: DegradeVariant): Promise<TestPage> {
  const { width: w, height: h } = base;
  let bytes: Uint8Array = base.pngBytes;
  let mimeType: TestPage['mimeType'] = 'image/png';
  let imageWidth = w;
  let imageHeight = h;
  const raw = (rgb: Uint8Array) => sharp(Buffer.from(rgb), { raw: { width: w, height: h, channels: 3 } });

  switch (variant) {
    case 'flat':
      break;
    case 'rotate2':
      bytes = new Uint8Array(await raw(rotateRgb(base.rgb, w, h, 2)).png().toBuffer());
      break;
    case 'perspective':
      bytes = new Uint8Array(await raw(perspectiveRgb(base.rgb, w, h)).png().toBuffer());
      break;
    case 'shadow':
      bytes = new Uint8Array(await raw(shadowRgb(base.rgb, w, h)).png().toBuffer());
      break;
    case 'jpeg35':
      bytes = new Uint8Array(await raw(base.rgb).jpeg({ quality: 35 }).toBuffer());
      mimeType = 'image/jpeg';
      break;
    case 'lowres': {
      imageWidth = Math.round(w * 0.5);
      imageHeight = Math.round(h * 0.5);
      bytes = new Uint8Array(await raw(base.rgb).resize({ width: imageWidth, height: imageHeight }).png().toBuffer());
      break;
    }
  }
  return {
    name: base.name,
    variant,
    fileName: `${base.name}__${variant}.${mimeType === 'image/jpeg' ? 'jpg' : 'png'}`,
    mimeType,
    bytes,
    width: w,
    height: h,
    imageWidth,
    imageHeight,
    truthBlocks: base.truthBlocks,
    truthFigureBoxes: base.truthFigureBoxes,
  };
}

/** Every page kind x every variant (42 images). */
export async function buildAllTestPages(): Promise<TestPage[]> {
  const out: TestPage[] = [];
  for (const kind of PAGE_KINDS) {
    const base = await createBasePage(kind);
    for (const variant of DEGRADE_VARIANTS) out.push(await degradePage(base, variant));
  }
  return out;
}
