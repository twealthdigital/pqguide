import jsQR from 'jsqr';
import type { PageImageQualityMetrics, PageShapeElement } from '../../core/types';

export type PreprocessingStrategy =
  | 'clean_digital'
  | 'soft_sauvola_enhanced'
  | 'deblur_contrast'
  | 'adaptive_otsu'
  | 'adaptive_wolf';

export interface ImageQualityAnalysis extends PageImageQualityMetrics {
  width: number;
  height: number;
  contrastSpread: number;
  medianIntensity: number;
  shadowVariance: number;
  sharpnessScore: number;
  darkBorderFraction: number;
  blankRatio: number;
  isLowResolution: boolean;
  isVeryLarge: boolean;
  isUnevenLighting: boolean;
  isBlurry: boolean;
  isLikelyBlank: boolean;
  isTornOrDamaged: boolean;
  isFadedPrinting: boolean;
  hasStrongShadows: boolean;
  hasStainsOrMarks: boolean;
  excessiveRotationDeg: number;
  hasCroppedEdgeText: boolean;
  hasFoldLinesOrCreases: boolean;
  isIncompleteCapture: boolean;
  unreadableRegionsCount: number;
  actionableWarnings: string[];
}

export interface QuadPoint {
  x: number;
  y: number;
}

export interface DocumentQuadResult {
  detected: boolean;
  corners: [QuadPoint, QuadPoint, QuadPoint, QuadPoint]; // TL, TR, BR, BL
  targetWidth: number;
  targetHeight: number;
}

export interface OcrToPageSpaceTransform {
  /** Dimensions of the OCR / visual-detector image (may be upscaled and deskewed). */
  ocrWidth: number;
  ocrHeight: number;
  /** Dimensions of the canonical page-space image (rectified, deskewed, long edge <= 1800px). */
  pageWidth: number;
  pageHeight: number;
  /** Rectified page dimensions after quad/crop and BEFORE OCR upscaling or page-space 1800px cap. */
  rectifiedWidth?: number;
  rectifiedHeight?: number;
  /** Rotation applied inside OCR image relative to rectified frame (deg). */
  ocrRotationDeg?: number;
  /** Deskew rotation applied inside canonical page-space relative to rectified frame (deg). */
  pageRotationDeg?: number;
  /** Crop offset inside rectified frame if OCR operated on a cropped sub-region. */
  cropOffsetX?: number;
  cropOffsetY?: number;
  /** Optional 8-DOF homography coeffs [h0..h7] for provenance. */
  perspectiveHomography?: number[];
}

export interface PreprocessedImageResult {
  ocrDataUrl: string;
  previewDataUrl: string;
  originalPreviewDataUrl?: string;
  ocrBytes?: Uint8Array;
  ocrGray?: Uint8Array;
  rawRgba?: Uint8ClampedArray;
  orientedRgba?: Uint8ClampedArray;
  pageSpaceRgba?: Uint8ClampedArray;
  pageSpaceWidth?: number;
  pageSpaceHeight?: number;
  pageSpaceMimeType?: 'image/webp' | 'image/jpeg' | 'image/png';
  rectifiedWidth?: number;
  rectifiedHeight?: number;
  orientationAppliedDeg?: number;
  deskewAngleDeg?: number;
  totalRotationDeg?: number;
  ocrToPageTransform?: OcrToPageSpaceTransform;
  rawGray?: Uint8Array;
  width: number;
  height: number;
  originalWidth: number;
  originalHeight: number;
  strategy: PreprocessingStrategy;
  appliedSteps: string[];
  qualityMetrics: ImageQualityAnalysis;
  isLikelyBlank: boolean;
  qrMatches: string[];
  perspectiveCorrected?: boolean;
  quadCorners?: [QuadPoint, QuadPoint, QuadPoint, QuadPoint];
  /** True when only canonical page-space output was computed (fast Gemini Vision path). */
  isPageSpaceOnly?: boolean;
  /** Grayscale buffer aligned to pageSpaceWidth x pageSpaceHeight (<=1800px). */
  pageSpaceGray?: Uint8Array;
}

interface RawGrayBuffer {
  gray: Uint8Array;
  width: number;
  height: number;
  rgba?: Uint8ClampedArray;
}

interface SharpLikeInstance {
  rotate(angle?: number, options?: { background?: { r: number; g: number; b: number } }): SharpLikeInstance;
  extract(region: { left: number; top: number; width: number; height: number }): SharpLikeInstance;
  resize(options: { width?: number; height?: number; fit?: string; kernel?: string }): SharpLikeInstance;
  grayscale(): SharpLikeInstance;
  toColorspace(space: string): SharpLikeInstance;
  normalize(options?: { lower?: number; upper?: number }): SharpLikeInstance;
  sharpen(options?: { sigma?: number; m1?: number; m2?: number }): SharpLikeInstance;
  ensureAlpha(): SharpLikeInstance;
  raw(): SharpLikeInstance;
  png(options?: { compressionLevel?: number }): SharpLikeInstance;
  jpeg(options?: { quality?: number; mozjpeg?: boolean }): SharpLikeInstance;
  webp(options?: { quality?: number; effort?: number }): SharpLikeInstance;
  metadata(): Promise<{ width?: number; height?: number; orientation?: number }>;
  toBuffer(options: { resolveWithObject: true }): Promise<{
    data: Buffer;
    info: { width: number; height: number; channels: number };
  }>;
  toBuffer(): Promise<Buffer>;
}

type SharpFactory = (
  input?: Uint8Array | Buffer,
  options?: { raw?: { width: number; height: number; channels: 1 | 3 | 4 } }
) => SharpLikeInstance;

let cachedSharpFactory: SharpFactory | null | undefined;

async function getNodeSharp(): Promise<SharpFactory | null> {
  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    return null;
  }
  if (cachedSharpFactory !== undefined) {
    return cachedSharpFactory;
  }
  try {
    // Runtime-only dynamic import prevents Vite client bundler from trying to inline sharp native binaries.
    const dynamicImport = new Function('mod', 'return import(mod)') as (
      mod: string
    ) => Promise<{ default?: SharpFactory }>;
    const mod = await dynamicImport('sharp');
    cachedSharpFactory = mod.default ?? (mod as unknown as SharpFactory);
    return cachedSharpFactory;
  } catch {
    cachedSharpFactory = null;
    return null;
  }
}

export function uint8ToBase64DataUrl(bytes: Uint8Array, mimeType: string): string {
  if (typeof Buffer !== 'undefined') {
    return `data:${mimeType};base64,${Buffer.from(bytes).toString('base64')}`;
  }
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return `data:${mimeType};base64,${btoa(binary)}`;
}

export function dataUrlToUint8Array(dataUrl: string): {
  bytes: Uint8Array;
  mimeType: string;
} {
  const match = dataUrl.match(/^data:([^;,]+);base64,(.+)$/);
  if (!match) {
    throw new Error('Expected base64 data URL.');
  }
  const mimeType = match[1] || 'image/png';
  const b64 = match[2];
  if (typeof Buffer !== 'undefined') {
    return {
      bytes: new Uint8Array(Buffer.from(b64, 'base64')),
      mimeType,
    };
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) {
    out[i] = bin.charCodeAt(i);
  }
  return { bytes: out, mimeType };
}

function rgbaToGrayscale(rgba: Uint8ClampedArray | Uint8Array, width: number, height: number): Uint8Array {
  const gray = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < gray.length; i += 1, p += 4) {
    // White composite over alpha so transparent PNGs never become black backgrounds
    const a = rgba[p + 3] / 255;
    const r = rgba[p] * a + 255 * (1 - a);
    const g = rgba[p + 1] * a + 255 * (1 - a);
    const b = rgba[p + 2] * a + 255 * (1 - a);
    gray[i] = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
  }
  return gray;
}

function grayToRgba(gray: Uint8Array): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(gray.length * 4);
  for (let i = 0, p = 0; i < gray.length; i += 1, p += 4) {
    const v = gray[i];
    rgba[p] = v;
    rgba[p + 1] = v;
    rgba[p + 2] = v;
    rgba[p + 3] = 255;
  }
  return rgba;
}

/** Computes percentiles, shadow variance across a coarse grid, sharpness, and blankness. */
export function analyzeGrayscaleQuality(
  gray: Uint8Array,
  width: number,
  height: number
): ImageQualityAnalysis {
  const hist = new Uint32Array(256);
  const total = Math.max(1, gray.length);
  const step = total > 800_000 ? 2 : 1;
  let sampled = 0;
  for (let i = 0; i < gray.length; i += step) {
    hist[gray[i]] += 1;
    sampled += 1;
  }
  const percentile = (q: number): number => {
    const target = Math.max(1, Math.floor(sampled * q));
    let acc = 0;
    for (let v = 0; v < 256; v += 1) {
      acc += hist[v];
      if (acc >= target) return v;
    }
    return 255;
  };

  const p5 = percentile(0.05);
  const p50 = percentile(0.5);
  const p95 = percentile(0.95);
  const p995 = percentile(0.995);
  const contrastSpread = Math.max(0, p95 - p5);

  // Tile local brightness across an 8x8 grid in the inner 80% of the page
  const gridMeans: number[] = [];
  const xStart = Math.floor(width * 0.1);
  const xEnd = Math.max(xStart + 8, Math.floor(width * 0.9));
  const yStart = Math.floor(height * 0.1);
  const yEnd = Math.max(yStart + 8, Math.floor(height * 0.9));
  const tileW = Math.max(4, Math.floor((xEnd - xStart) / 8));
  const tileH = Math.max(4, Math.floor((yEnd - yStart) / 8));

  for (let gy = 0; gy < 8; gy += 1) {
    for (let gx = 0; gx < 8; gx += 1) {
      let sum = 0;
      let count = 0;
      const tx0 = xStart + gx * tileW;
      const ty0 = yStart + gy * tileH;
      for (let y = ty0; y < Math.min(yEnd, ty0 + tileH); y += 2) {
        const rowOff = y * width;
        for (let x = tx0; x < Math.min(xEnd, tx0 + tileW); x += 2) {
          sum += gray[rowOff + x];
          count += 1;
        }
      }
      if (count > 0) gridMeans.push(sum / count);
    }
  }
  const tileAvg =
    gridMeans.length > 0 ? gridMeans.reduce((a, b) => a + b, 0) / gridMeans.length : p50;
  const shadowVariance =
    gridMeans.length > 1
      ? Math.sqrt(
          gridMeans.reduce((acc, m) => acc + (m - tileAvg) * (m - tileAvg), 0) /
            gridMeans.length
        )
      : 0;

  // Edge/stroke sharpness metric & foreground ink density on inner region
  let gradSum = 0;
  let gradSamples = 0;
  let inkPixels = 0;
  const inkCutoff = Math.max(15, tileAvg - Math.max(22, shadowVariance * 0.8));
  const strideY = height > 1200 ? 2 : 1;
  const strideX = width > 1200 ? 2 : 1;
  for (let y = yStart + 1; y < yEnd - 1; y += strideY) {
    const rowOff = y * width;
    for (let x = xStart + 1; x < xEnd - 1; x += strideX) {
      const c = gray[rowOff + x];
      const gxDiff = Math.abs(gray[rowOff + x + 1] - gray[rowOff + x - 1]);
      const gyDiff = Math.abs(gray[(y + 1) * width + x] - gray[(y - 1) * width + x]);
      const mag = gxDiff + gyDiff;
      if (mag > 18) {
        gradSum += mag;
      }
      if (c < inkCutoff) {
        inkPixels += 1;
      }
      gradSamples += 1;
    }
  }
  const sharpnessScore = gradSamples > 0 ? Number((gradSum / gradSamples).toFixed(2)) : 0;
  const blankRatio = gradSamples > 0 ? Number((inkPixels / gradSamples).toFixed(5)) : 0;

  // Measure dark border margin around the perimeter (desk / table framing a white page)
  let borderDark = 0;
  let borderSamples = 0;
  const bandY = Math.max(2, Math.floor(height * 0.06));
  const bandX = Math.max(2, Math.floor(width * 0.06));
  for (let y = 0; y < height; y += Math.max(1, Math.floor(height / 120))) {
    for (let x = 0; x < width; x += Math.max(1, Math.floor(width / 120))) {
      const inOuter =
        y < bandY || y >= height - bandY || x < bandX || x >= width - bandX;
      if (!inOuter) continue;
      if (gray[y * width + x] < Math.min(120, Math.max(55, p50 - 55))) {
        borderDark += 1;
      }
      borderSamples += 1;
    }
  }
  const darkBorderFraction = borderSamples > 0 ? borderDark / borderSamples : 0;

  const isLowResolution = width < 1200 || height < 1000;
  const isVeryLarge = width > 2800 || height > 3600;
  const hasStrongShadows = shadowVariance >= 22;
  const isUnevenLighting = shadowVariance >= 13 || darkBorderFraction >= 0.25;
  const isBlurry = sharpnessScore < 9.5;
  const isInvertedPolarity = p50 < 95 && p995 > 155 && p995 - p50 > 55;
  const isLikelyBlank = !isInvertedPolarity && blankRatio < 0.0012 && contrastSpread < 25;

  // Faded printing: visible strokes exist, but darkest ink percentile is shallow/pale
  const isFadedPrinting = !isLikelyBlank && p5 > 118 && contrastSpread < 92;

  // Cropped edge text: foreground ink strokes touching within 3px of page frame borders
  let borderInkHits = 0;
  let borderTotalChecks = 0;
  const edgeCut = Math.max(20, Math.min(135, p50 - 48));
  if (width >= 40 && height >= 40) {
    const marginPx = 3;
    for (let x = marginPx; x < width - marginPx; x += Math.max(1, Math.floor(width / 180))) {
      if (gray[marginPx * width + x] < edgeCut) borderInkHits += 1;
      if (gray[(height - 1 - marginPx) * width + x] < edgeCut) borderInkHits += 1;
      borderTotalChecks += 2;
    }
    for (let y = marginPx; y < height - marginPx; y += Math.max(1, Math.floor(height / 180))) {
      if (gray[y * width + marginPx] < edgeCut) borderInkHits += 1;
      if (gray[y * width + (width - 1 - marginPx)] < edgeCut) borderInkHits += 1;
      borderTotalChecks += 2;
    }
  }
  const borderInkRatio = borderTotalChecks > 0 ? borderInkHits / borderTotalChecks : 0;
  const hasCroppedEdgeText = borderInkRatio > 0.025 && borderInkRatio < 0.42 && darkBorderFraction < 0.22;

  // Stains / marks & unreadable degraded tiles on inner 8x8 grid
  let stainTiles = 0;
  let unreadableRegionsCount = 0;
  for (let gy = 0; gy < 8; gy += 1) {
    for (let gx = 0; gx < 8; gx += 1) {
      const tx0 = xStart + gx * tileW;
      const ty0 = yStart + gy * tileH;
      const tx1 = Math.min(xEnd - 1, tx0 + tileW);
      const ty1 = Math.min(yEnd - 1, ty0 + tileH);
      let tSum = 0;
      let tGrad = 0;
      let tCount = 0;
      let midDarkCount = 0;
      for (let y = ty0 + 1; y < ty1; y += 2) {
        const off = y * width;
        for (let x = tx0 + 1; x < tx1; x += 2) {
          const c = gray[off + x];
          tSum += c;
          if (c < p50 - 24 && c > p5 + 22) midDarkCount += 1;
          const mag =
            Math.abs(gray[off + x + 1] - gray[off + x - 1]) +
            Math.abs(gray[(y + 1) * width + x] - gray[(y - 1) * width + x]);
          tGrad += mag;
          tCount += 1;
        }
      }
      if (tCount === 0) continue;
      const tMean = tSum / tCount;
      const meanGrad = tGrad / tCount;
      const stainFrac = midDarkCount / tCount;
      if (tMean < tileAvg - 22 && meanGrad < 12 && stainFrac > 0.28) {
        stainTiles += 1;
      }
      if (tMean < 105 && meanGrad < 8 && contrastSpread > 35) {
        unreadableRegionsCount += 1;
      }
    }
  }
  const hasStainsOrMarks = stainTiles >= 2;

  // Fold lines / creases: continuous subtle-to-medium vertical or horizontal shadow/ridge band
  let hasFoldLinesOrCreases = false;
  if (width >= 100 && height >= 100) {
    let creaseRows = 0;
    for (let y = Math.floor(height * 0.15); y < Math.floor(height * 0.85); y += 3) {
      let rowSum = 0;
      let bandDrop = 0;
      const off = y * width;
      for (let x = xStart; x < xEnd; x += 4) {
        rowSum += gray[off + x];
        if (gray[off + x] < tileAvg - 14 && gray[off + x] > 75) bandDrop += 1;
      }
      const n = Math.max(1, Math.floor((xEnd - xStart) / 4));
      if (rowSum / n < tileAvg - 12 && bandDrop / n > 0.62) {
        creaseRows += 1;
      }
    }
    let creaseCols = 0;
    for (let x = Math.floor(width * 0.15); x < Math.floor(width * 0.85); x += 3) {
      let colSum = 0;
      let bandDrop = 0;
      for (let y = yStart; y < yEnd; y += 4) {
        const val = gray[y * width + x];
        colSum += val;
        if (val < tileAvg - 14 && val > 75) bandDrop += 1;
      }
      const n = Math.max(1, Math.floor((yEnd - yStart) / 4));
      if (colSum / n < tileAvg - 12 && bandDrop / n > 0.62) {
        creaseCols += 1;
      }
    }
    hasFoldLinesOrCreases = creaseRows >= 2 || creaseCols >= 2;
  }

  // Torn / damaged outer corners or missing sheet chunks when inner paper is bright
  let darkCorners = 0;
  const cornerSz = Math.max(8, Math.floor(Math.min(width, height) * 0.06));
  const checkCornerMean = (cx0: number, cy0: number) => {
    let s = 0;
    let c = 0;
    for (let y = cy0; y < Math.min(height, cy0 + cornerSz); y += 2) {
      for (let x = cx0; x < Math.min(width, cx0 + cornerSz); x += 2) {
        s += gray[y * width + x];
        c += 1;
      }
    }
    return c > 0 ? s / c : 255;
  };
  const cornerMeans = [
    checkCornerMean(0, 0),
    checkCornerMean(Math.max(0, width - cornerSz), 0),
    checkCornerMean(0, Math.max(0, height - cornerSz)),
    checkCornerMean(Math.max(0, width - cornerSz), Math.max(0, height - cornerSz)),
  ];
  for (const cm of cornerMeans) {
    if (cm < tileAvg - 65) darkCorners += 1;
  }
  const isTornOrDamaged =
    tileAvg > 155 &&
    darkBorderFraction < 0.25 &&
    darkCorners >= 1 &&
    darkCorners <= 2 &&
    Math.max(...cornerMeans) - Math.min(...cornerMeans) > 65;

  const isIncompleteCapture =
    hasCroppedEdgeText || (darkCorners >= 2 && darkBorderFraction >= 0.35 && borderInkRatio > 0.04);

  const actionableWarnings: string[] = [];
  if (isLowResolution) {
    actionableWarnings.push(`Low resolution (${width}x${height}px) — re-capture closer or at higher DPI if small subscripts are unclear.`);
  }
  if (isBlurry) {
    actionableWarnings.push('Image blur detected; check small numbers, punctuation, and mathematical symbols.');
  }
  if (isFadedPrinting) {
    actionableWarnings.push('Faded printing or light ink detected; verify faint text lines.');
  }
  if (hasStrongShadows) {
    actionableWarnings.push('Strong shadow gradients detected across the page.');
  } else if (isUnevenLighting) {
    actionableWarnings.push('Uneven lighting detected; adaptive illumination correction applied.');
  }
  if (hasStainsOrMarks) {
    actionableWarnings.push('Stains, smudges, or dark blotch marks detected on the sheet.');
  }
  if (hasFoldLinesOrCreases) {
    actionableWarnings.push('Paper fold lines or creases detected across text area.');
  }
  if (isTornOrDamaged) {
    actionableWarnings.push('Possible torn corner or damaged page margin detected.');
  }
  if (hasCroppedEdgeText || isIncompleteCapture) {
    actionableWarnings.push('Text or sheet edges touch the frame boundary — page capture may be cropped or incomplete.');
  }
  if (unreadableRegionsCount > 0) {
    actionableWarnings.push(`${unreadableRegionsCount} heavily degraded/unreadable image region(s) flagged for review.`);
  }
  if (isLikelyBlank) {
    actionableWarnings.push('Page appears blank or nearly empty.');
  }

  if (isInvertedPolarity) {
    actionableWarnings.push('Dark-background / negative scan polarity detected; auto-inverted to dark ink on white paper.');
  }

  let qualityScore = 92;
  if (isLikelyBlank) {
    qualityScore = 8;
  } else {
    if (isLowResolution) qualityScore -= 16;
    if (isBlurry) qualityScore -= Math.min(24, Math.round((9.5 - sharpnessScore) * 3));
    if (isFadedPrinting) qualityScore -= 14;
    if (hasStrongShadows) qualityScore -= 14;
    else if (isUnevenLighting) qualityScore -= 8;
    if (hasStainsOrMarks) qualityScore -= 8;
    if (hasFoldLinesOrCreases) qualityScore -= 8;
    if (isTornOrDamaged) qualityScore -= 10;
    if (isIncompleteCapture) qualityScore -= 12;
    qualityScore -= Math.min(20, unreadableRegionsCount * 5);
    qualityScore = Math.max(12, Math.min(99, qualityScore));
  }

  return {
    width,
    height,
    qualityScore,
    isInvertedPolarity,
    contrastSpread,
    contrastScore: contrastSpread,
    medianIntensity: p50,
    shadowVariance: Number(shadowVariance.toFixed(2)),
    sharpnessScore,
    darkBorderFraction: Number(darkBorderFraction.toFixed(2)),
    blankRatio,
    isLowResolution,
    isVeryLarge,
    isUnevenLighting,
    isBlurry,
    isLikelyBlank,
    isTornOrDamaged,
    isFadedPrinting,
    hasStrongShadows,
    hasStainsOrMarks,
    excessiveRotationDeg: 0,
    hasCroppedEdgeText,
    hasFoldLinesOrCreases,
    isIncompleteCapture,
    unreadableRegionsCount,
    actionableWarnings,
  };
}

/**
 * Detects a 4-corner quadrilateral paper document sheet framed by a darker/textured surface
 * (supports skewed, rotated, and trapezoidal camera photos).
 */
export function detectDocumentQuad(
  gray: Uint8Array,
  width: number,
  height: number
): DocumentQuadResult {
  const fallback: DocumentQuadResult = {
    detected: false,
    corners: [
      { x: 0, y: 0 },
      { x: width - 1, y: 0 },
      { x: width - 1, y: height - 1 },
      { x: 0, y: height - 1 },
    ],
    targetWidth: width,
    targetHeight: height,
  };

  if (width < 180 || height < 180) return fallback;

  // Estimate inner sheet brightness using 75th percentile (immune to sparse-text OR central figures)
  const innerSamples: number[] = [];
  for (let y = Math.floor(height * 0.2); y < Math.floor(height * 0.8); y += 4) {
    const off = y * width;
    for (let x = Math.floor(width * 0.2); x < Math.floor(width * 0.8); x += 4) {
      innerSamples.push(gray[off + x]);
    }
  }
  innerSamples.sort((a, b) => a - b);
  const innerBright =
    innerSamples.length > 0
      ? innerSamples[Math.min(innerSamples.length - 1, Math.floor(innerSamples.length * 0.75))]
      : 210;
  if (innerBright < 130) return fallback;

  // Outer perimeter ring check: only run 4-corner perspective warp when border contains dark background
  let borderDark = 0;
  let borderTotal = 0;
  const borderSamples: number[] = [];
  const ringY = Math.max(3, Math.floor(height * 0.04));
  const ringX = Math.max(3, Math.floor(width * 0.04));
  const borderThresh = Math.max(70, Math.min(148, innerBright - 48));
  for (let y = 0; y < height; y += Math.max(2, Math.floor(height / 90))) {
    for (let x = 0; x < width; x += Math.max(2, Math.floor(width / 90))) {
      if (y < ringY || y >= height - ringY || x < ringX || x >= width - ringX) {
        const px = gray[y * width + x];
        if (px < borderThresh) {
          borderDark += 1;
          borderSamples.push(px);
        }
        borderTotal += 1;
      }
    }
  }
  if (borderTotal === 0 || borderDark / borderTotal < 0.28) {
    return fallback;
  }
  borderSamples.sort((a, b) => a - b);
  const deskEst =
    borderSamples.length > 0 ? borderSamples[Math.floor(borderSamples.length * 0.5)] : 64;

  // Downsample to ~220px grid for fast flood-fill connected component + coarse hull extraction
  const scale = Math.min(1, 220 / Math.max(width, height));
  const sw = Math.max(48, Math.round(width * scale));
  const sh = Math.max(48, Math.round(height * scale));
  const small = new Uint8Array(sw * sh);
  for (let sy = 0; sy < sh; sy += 1) {
    const oy = Math.min(height - 1, Math.round((sy * (height - 1)) / Math.max(1, sh - 1)));
    const rowOff = oy * width;
    for (let sx = 0; sx < sw; sx += 1) {
      const ox = Math.min(width - 1, Math.round((sx * (width - 1)) / Math.max(1, sw - 1)));
      small[sy * sw + sx] = gray[rowOff + ox];
    }
  }

  // Build binary paper sheet mask & flood-fill from bright sheet seed
  const sheetThresh = Math.max(
    90,
    Math.min(165, Math.round((innerBright + deskEst) * 0.52))
  );
  const mask = new Uint8Array(sw * sh);
  for (let i = 0; i < mask.length; i += 1) {
    if (small[i] >= sheetThresh) mask[i] = 1;
  }

  // Find a bright paper seed near center (supports sparse sheets with only 5 lines or center diagrams)
  let seedX = Math.floor(sw / 2);
  let seedY = Math.floor(sh / 2);
  if (mask[seedY * sw + seedX] === 0) {
    let found = false;
    for (let r = 1; r <= Math.max(18, Math.floor(sw * 0.25)) && !found; r += 1) {
      for (let dy = -r; dy <= r && !found; dy += 1) {
        for (let dx = -r; dx <= r && !found; dx += 1) {
          const nx = seedX + dx;
          const ny = seedY + dy;
          if (nx >= 0 && nx < sw && ny >= 0 && ny < sh && mask[ny * sw + nx] === 1) {
            seedX = nx;
            seedY = ny;
            found = true;
          }
        }
      }
    }
    if (!found) return fallback;
  }

  const visited = new Uint8Array(sw * sh);
  const queue = new Int32Array(sw * sh);
  let head = 0;
  let tail = 0;
  const startIdx = seedY * sw + seedX;
  visited[startIdx] = 1;
  queue[tail++] = startIdx;

  // Include dark ink strokes/diagrams inside paper by 1..2 px morphological bridging
  while (head < tail) {
    const idx = queue[head++];
    const x = idx % sw;
    const y = Math.floor(idx / sw);
    const dirs: Array<[number, number]> = [
      [-1, 0],
      [1, 0],
      [0, -1],
      [0, 1],
    ];
    for (const [dx, dy] of dirs) {
      const nx = x + dx;
      const ny = y + dy;
      if (nx < 0 || nx >= sw || ny < 0 || ny >= sh) continue;
      const n = ny * sw + nx;
      if (visited[n]) continue;
      if (mask[n] === 1) {
        visited[n] = 1;
        queue[tail++] = n;
      } else {
        for (const step of [2, 3]) {
          const nnx = x + dx * step;
          const nny = y + dy * step;
          if (nnx >= 0 && nnx < sw && nny >= 0 && nny < sh) {
            const nn = nny * sw + nnx;
            if (mask[nn] === 1 && !visited[nn]) {
              visited[n] = 1;
              visited[nn] = 1;
              queue[tail++] = nn;
              break;
            }
          }
        }
      }
    }
  }

  const areaFrac = tail / (sw * sh);
  if (areaFrac < 0.16 || areaFrac > 0.94) return fallback;

  // Coarse extremal corners on the downsampled mask
  let minSum = Infinity;
  let maxSum = -Infinity;
  let minDiff = Infinity;
  let maxDiff = -Infinity;
  let tl: QuadPoint = { x: 0, y: 0 };
  let br: QuadPoint = { x: sw - 1, y: sh - 1 };
  let bl: QuadPoint = { x: 0, y: sh - 1 };
  let tr: QuadPoint = { x: sw - 1, y: 0 };

  for (let y = 0; y < sh; y += 1) {
    for (let x = 0; x < sw; x += 1) {
      if (!visited[y * sw + x]) continue;
      const isEdge =
        x === 0 ||
        x === sw - 1 ||
        y === 0 ||
        y === sh - 1 ||
        !visited[y * sw + (x - 1)] ||
        !visited[y * sw + (x + 1)] ||
        !visited[(y - 1) * sw + x] ||
        !visited[(y + 1) * sw + x];
      if (!isEdge) continue;
      const sum = x + y;
      const diff = x - y;
      if (sum < minSum) {
        minSum = sum;
        tl = { x, y };
      }
      if (sum > maxSum) {
        maxSum = sum;
        br = { x, y };
      }
      if (diff > maxDiff) {
        maxDiff = diff;
        tr = { x, y };
      }
      if (diff < minDiff) {
        minDiff = diff;
        bl = { x, y };
      }
    }
  }

  const toOrig = (pt: QuadPoint): QuadPoint => ({
    x: Math.max(0, Math.min(width - 1, (pt.x * (width - 1)) / Math.max(1, sw - 1))),
    y: Math.max(0, Math.min(height - 1, (pt.y * (height - 1)) / Math.max(1, sh - 1))),
  });

  let oTl = toOrig(tl);
  let oTr = toOrig(tr);
  let oBr = toOrig(br);
  let oBl = toOrig(bl);

  // Full-resolution sub-pixel edge-line refinement: fit each quad edge along its bright->dark transition
  // and intersect adjacent lines inset by 1.5px inside the paper so dark desk borders never bleed in.
  const coarseCx = (oTl.x + oTr.x + oBr.x + oBl.x) * 0.25;
  const coarseCy = (oTl.y + oTr.y + oBr.y + oBl.y) * 0.25;
  const sampleGray = (fx: number, fy: number): number => {
    const x = Math.max(0, Math.min(width - 1, Math.round(fx)));
    const y = Math.max(0, Math.min(height - 1, Math.round(fy)));
    return gray[y * width + x];
  };

  interface FittedLine {
    // Represented as horizontal (y = m*x + q) or vertical (x = m*y + q)
    kind: 'horizontal' | 'vertical';
    m: number;
    q: number;
  }

  const fitEdgeLine = (
    p0: QuadPoint,
    p1: QuadPoint,
    kind: 'horizontal' | 'vertical'
  ): FittedLine | null => {
    const ex = p1.x - p0.x;
    const ey = p1.y - p0.y;
    const elen = Math.hypot(ex, ey);
    if (elen < 40) return null;
    let nx = -ey / elen;
    let ny = ex / elen;
    const mx = (p0.x + p1.x) * 0.5;
    const my = (p0.y + p1.y) * 0.5;
    // Ensure normal (nx, ny) points outward away from quad centroid
    if (nx * (mx - coarseCx) + ny * (my - coarseCy) < 0) {
      nx = -nx;
      ny = -ny;
    }

    const hits: QuadPoint[] = [];
    const stations = 32;
    const maxRay = 22;
    for (let si = 0; si < stations; si += 1) {
      const t = 0.1 + (0.8 * si) / (stations - 1);
      const bx = p0.x + t * ex;
      const by = p0.y + t * ey;
      // Estimate local bright/dark extremes along ray
      const innerVals: number[] = [];
      const outerVals: number[] = [];
      for (let d = -maxRay; d <= -10; d += 2) {
        const px = bx + d * nx;
        const py = by + d * ny;
        if (px >= 0 && px < width && py >= 0 && py < height) innerVals.push(sampleGray(px, py));
      }
      for (let d = 10; d <= maxRay; d += 2) {
        const px = bx + d * nx;
        const py = by + d * ny;
        if (px >= 0 && px < width && py >= 0 && py < height) outerVals.push(sampleGray(px, py));
      }
      if (innerVals.length < 3 || outerVals.length < 3) continue;
      innerVals.sort((a, b) => a - b);
      outerVals.sort((a, b) => a - b);
      const localPaper = innerVals[Math.floor(innerVals.length * 0.7)];
      const localDesk = outerVals[Math.floor(outerVals.length * 0.35)];
      if (localPaper - localDesk < 32) continue;
      const mid = (localPaper + localDesk) * 0.5;

      let prevV = sampleGray(bx - maxRay * nx, by - maxRay * ny);
      for (let d = -maxRay + 1; d <= maxRay; d += 1) {
        const curV = sampleGray(bx + d * nx, by + d * ny);
        if (prevV >= mid && curV < mid) {
          // Verify it stays below mid on the outward side (skip interior ink specks)
          const outCheck = sampleGray(bx + (d + 4) * nx, by + (d + 4) * ny);
          if (outCheck < mid + 10) {
            const frac = (prevV - mid) / Math.max(1e-3, prevV - curV);
            // Step 1.5px inward inside paper edge so bilinear sampling stays cleanly off dark desk
            const dPaper = d - 1 + frac - 1.5;
            hits.push({ x: bx + dPaper * nx, y: by + dPaper * ny });
            break;
          }
        }
        prevV = curV;
      }
    }

    if (hits.length < 8) return null;

    const ols = (pts: QuadPoint[]): { m: number; q: number } | null => {
      const n = pts.length;
      let sx = 0;
      let sy = 0;
      let sxx = 0;
      let sxy = 0;
      for (const pt of pts) {
        const ind = kind === 'horizontal' ? pt.x : pt.y;
        const dep = kind === 'horizontal' ? pt.y : pt.x;
        sx += ind;
        sy += dep;
        sxx += ind * ind;
        sxy += ind * dep;
      }
      const denom = n * sxx - sx * sx;
      if (Math.abs(denom) < 1e-6) return null;
      const m = (n * sxy - sx * sy) / denom;
      const q = (sy - m * sx) / n;
      return { m, q };
    };

    const fit1 = ols(hits);
    if (!fit1) return null;
    // Trim outliers (> 2.5px residual) and re-fit
    const inliers = hits.filter((pt) => {
      const ind = kind === 'horizontal' ? pt.x : pt.y;
      const dep = kind === 'horizontal' ? pt.y : pt.x;
      return Math.abs(dep - (fit1.m * ind + fit1.q)) <= 2.5;
    });
    const fit2 = inliers.length >= 8 ? ols(inliers) : fit1;
    if (!fit2) return null;
    return { kind, m: fit2.m, q: fit2.q };
  };

  const intersectHV = (hLine: FittedLine, vLine: FittedLine): QuadPoint | null => {
    // y = mh*x + qh, x = mv*y + qv => y = mh*(mv*y + qv) + qh => y*(1 - mh*mv) = mh*qv + qh
    const denom = 1 - hLine.m * vLine.m;
    if (Math.abs(denom) < 1e-4) return null;
    const y = (hLine.m * vLine.q + hLine.q) / denom;
    const x = vLine.m * y + vLine.q;
    if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
    return { x, y };
  };

  const topLine = fitEdgeLine(oTl, oTr, 'horizontal');
  const rightLine = fitEdgeLine(oTr, oBr, 'vertical');
  const botLine = fitEdgeLine(oBr, oBl, 'horizontal');
  const leftLine = fitEdgeLine(oBl, oTl, 'vertical');

  let refined = false;
  if (topLine && rightLine && botLine && leftLine) {
    const rTl = intersectHV(topLine, leftLine);
    const rTr = intersectHV(topLine, rightLine);
    const rBr = intersectHV(botLine, rightLine);
    const rBl = intersectHV(botLine, leftLine);
    if (
      rTl && rTr && rBr && rBl &&
      [rTl, rTr, rBr, rBl].every(
        (p) => p.x >= -4 && p.x <= width + 3 && p.y >= -4 && p.y <= height + 3
      )
    ) {
      const clampPt = (p: QuadPoint): QuadPoint => ({
        x: Math.max(0, Math.min(width - 1, Math.round(p.x * 100) / 100)),
        y: Math.max(0, Math.min(height - 1, Math.round(p.y * 100) / 100)),
      });
      oTl = clampPt(rTl);
      oTr = clampPt(rTr);
      oBr = clampPt(rBr);
      oBl = clampPt(rBl);
      refined = true;
    }
  }

  if (!refined) {
    // Fallback when edge fitting didn't find all 4 edges cleanly: inset slightly inward rather than outward into desk
    const insetIn = (pt: QuadPoint): QuadPoint => ({
      x: Math.max(0, Math.min(width - 1, Math.round(pt.x + (pt.x < coarseCx ? 2 : -2)))),
      y: Math.max(0, Math.min(height - 1, Math.round(pt.y + (pt.y < coarseCy ? 2 : -2)))),
    });
    oTl = insetIn(oTl);
    oTr = insetIn(oTr);
    oBr = insetIn(oBr);
    oBl = insetIn(oBl);
  }

  // Verify convex quad geometry & reasonable dimensions
  const dist = (a: QuadPoint, b: QuadPoint) => Math.hypot(a.x - b.x, a.y - b.y);
  const topW = dist(oTl, oTr);
  const botW = dist(oBl, oBr);
  const leftH = dist(oTl, oBl);
  const rightH = dist(oTr, oBr);
  if (
    topW < width * 0.25 ||
    botW < width * 0.25 ||
    leftH < height * 0.25 ||
    rightH < height * 0.25
  ) {
    return fallback;
  }

  // Polygon shoelace area check
  const poly = [oTl, oTr, oBr, oBl];
  let shoelace = 0;
  for (let i = 0; i < 4; i += 1) {
    const next = poly[(i + 1) % 4];
    shoelace += poly[i].x * next.y - next.x * poly[i].y;
  }
  const quadArea = Math.abs(shoelace) / 2;
  const quadFrac = quadArea / (width * height);
  if (quadFrac < 0.16 || quadFrac > 0.94) {
    return fallback;
  }

  // Ensure all 4 cross products have consistent sign (strictly convex quad)
  let sign = 0;
  for (let i = 0; i < 4; i += 1) {
    const a = poly[i];
    const b = poly[(i + 1) % 4];
    const c = poly[(i + 2) % 4];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(cross) < 1e-3) return fallback;
    const curSign = cross > 0 ? 1 : -1;
    if (sign === 0) sign = curSign;
    else if (sign !== curSign) return fallback;
  }

  const targetWidth = Math.max(64, Math.round(Math.max(topW, botW)));
  const targetHeight = Math.max(64, Math.round(Math.max(leftH, rightH)));

  return {
    detected: true,
    corners: [oTl, oTr, oBr, oBl],
    targetWidth,
    targetHeight,
  };
}

/** Solves an 8x8 linear system Ax = b via Gaussian elimination with partial pivoting. */
function solveLinearSystem8(A: number[][], b: number[]): number[] | null {
  const n = 8;
  const M = A.map((row, idx) => [...row, b[idx]]);
  for (let col = 0; col < n; col += 1) {
    let pivotRow = col;
    let maxVal = Math.abs(M[col][col]);
    for (let r = col + 1; r < n; r += 1) {
      const val = Math.abs(M[r][col]);
      if (val > maxVal) {
        maxVal = val;
        pivotRow = r;
      }
    }
    if (maxVal < 1e-10) return null;
    if (pivotRow !== col) {
      const tmp = M[col];
      M[col] = M[pivotRow];
      M[pivotRow] = tmp;
    }
    const diag = M[col][col];
    for (let k = col; k <= n; k += 1) {
      M[col][k] /= diag;
    }
    for (let r = 0; r < n; r += 1) {
      if (r === col) continue;
      const factor = M[r][col];
      if (Math.abs(factor) < 1e-12) continue;
      for (let k = col; k <= n; k += 1) {
        M[r][k] -= factor * M[col][k];
      }
    }
  }
  return M.map((row) => row[n]);
}

/**
 * Rectifies a 4-corner perspective quadrilateral `[TL, TR, BR, BL]` into a rectangular
 * orthographic grayscale buffer using exact projective homography + bilinear sampling.
 */
export function warpPerspectiveGrayscale(
  gray: Uint8Array,
  width: number,
  height: number,
  corners: [QuadPoint, QuadPoint, QuadPoint, QuadPoint],
  targetWidth: number,
  targetHeight: number,
  fillValue = 250
): RawGrayBuffer {
  const dstPts: [QuadPoint, QuadPoint, QuadPoint, QuadPoint] = [
    { x: 0, y: 0 },
    { x: targetWidth - 1, y: 0 },
    { x: targetWidth - 1, y: targetHeight - 1 },
    { x: 0, y: targetHeight - 1 },
  ];

  // Solve homography H mapping dst (u,v) -> src (x,y) for inverse bilinear lookup
  const A: number[][] = [];
  const b: number[] = [];
  for (let i = 0; i < 4; i += 1) {
    const { x: u, y: v } = dstPts[i];
    const { x, y } = corners[i];
    A.push([u, v, 1, 0, 0, 0, -x * u, -x * v]);
    b.push(x);
    A.push([0, 0, 0, u, v, 1, -y * u, -y * v]);
    b.push(y);
  }

  const h = solveLinearSystem8(A, b);
  if (!h) {
    return resizeGrayscaleBilinear(gray, width, height, targetWidth, targetHeight);
  }
  const [h0, h1, h2, h3, h4, h5, h6, h7] = h;
  const out = new Uint8Array(targetWidth * targetHeight);
  out.fill(fillValue);

  for (let v = 0; v < targetHeight; v += 1) {
    const outOff = v * targetWidth;
    for (let u = 0; u < targetWidth; u += 1) {
      const denom = h6 * u + h7 * v + 1;
      if (Math.abs(denom) < 1e-8) continue;
      const sx = (h0 * u + h1 * v + h2) / denom;
      const sy = (h3 * u + h4 * v + h5) / denom;
      if (sx < 0 || sx >= width - 1 || sy < 0 || sy >= height - 1) continue;
      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const fx = sx - x0;
      const fy = sy - y0;
      const r0 = y0 * width;
      const r1 = (y0 + 1) * width;
      const topVal = gray[r0 + x0] * (1 - fx) + gray[r0 + x0 + 1] * fx;
      const botVal = gray[r1 + x0] * (1 - fx) + gray[r1 + x0 + 1] * fx;
      out[outOff + u] = Math.round(topVal * (1 - fy) + botVal * fy);
    }
  }

  return { gray: out, width: targetWidth, height: targetHeight };
}

/**
 * Detects a bright document sheet framed by a darker table/desk surface.
 * Only trims margins when outer rows/columns are substantially darker than inner content,
 * so normal white-margin scans are left untouched.
 */
export function detectDocumentCropBox(
  gray: Uint8Array,
  width: number,
  height: number
): { left: number; top: number; width: number; height: number; cropped: boolean } {
  if (width < 120 || height < 120) {
    return { left: 0, top: 0, width, height, cropped: false };
  }
  // Check center region median to make sure document is predominantly bright paper
  let innerSum = 0;
  let innerCount = 0;
  for (let y = Math.floor(height * 0.25); y < Math.floor(height * 0.75); y += 2) {
    const off = y * width;
    for (let x = Math.floor(width * 0.25); x < Math.floor(width * 0.75); x += 2) {
      innerSum += gray[off + x];
      innerCount += 1;
    }
  }
  const innerMean = innerCount > 0 ? innerSum / innerCount : 200;
  if (innerMean < 135) {
    return { left: 0, top: 0, width, height, cropped: false };
  }

  const brightThresh = Math.max(95, Math.min(138, innerMean - 55));
  const rowFrac = new Float32Array(height);
  for (let y = 0; y < height; y += 1) {
    let bright = 0;
    const off = y * width;
    for (let x = 0; x < width; x += 2) {
      if (gray[off + x] >= brightThresh) bright += 1;
    }
    rowFrac[y] = bright / Math.ceil(width / 2);
  }

  let top = 0;
  let bottom = height - 1;
  while (top < height - 40 && rowFrac[top] < 0.35) top += 1;
  while (bottom > top + 40 && rowFrac[bottom] < 0.35) bottom -= 1;

  const colFrac = new Float32Array(width);
  const spanH = Math.max(1, Math.ceil((bottom - top + 1) / 2));
  for (let x = 0; x < width; x += 1) {
    let bright = 0;
    for (let y = top; y <= bottom; y += 2) {
      if (gray[y * width + x] >= brightThresh) bright += 1;
    }
    colFrac[x] = bright / spanH;
  }

  let left = 0;
  let right = width - 1;
  while (left < width - 40 && colFrac[left] < 0.35) left += 1;
  while (right > left + 40 && colFrac[right] < 0.35) right -= 1;

  // Add slight safety margin outward if trimmed so edge characters are never sliced
  if (top > 4) top = Math.max(0, top - 4);
  if (bottom < height - 5) bottom = Math.min(height - 1, bottom + 4);
  if (left > 4) left = Math.max(0, left - 4);
  if (right < width - 5) right = Math.min(width - 1, right + 4);

  const cw = right - left + 1;
  const ch = bottom - top + 1;
  const trimmedPixels = width * height - cw * ch;
  const trimmedFraction = trimmedPixels / (width * height);

  if (trimmedFraction < 0.06 || cw < width * 0.4 || ch < height * 0.3) {
    return { left: 0, top: 0, width, height, cropped: false };
  }
  return { left, top, width: cw, height: ch, cropped: true };
}

/**
 * Estimates page tilt (-22 to +22 degrees) via two-stage coarse + fine 0.25° gradient projection search.
 */
export function estimateSkewAngle(
  gray: Uint8Array,
  width: number,
  height: number
): number {
  if (width < 120 || height < 120) return 0;
  const step = Math.max(1, Math.floor(Math.max(width, height) / 420));
  const stepX = step;
  const stepY = step;
  const sw = Math.max(32, Math.floor(width / stepX));
  const sh = Math.max(32, Math.floor(height / stepY));
  const small = new Uint8Array(sw * sh);
  for (let sy = 0; sy < sh; sy += 1) {
    const oy = Math.min(height - 1, sy * stepY);
    for (let sx = 0; sx < sw; sx += 1) {
      small[sy * sw + sx] = gray[oy * width + Math.min(width - 1, sx * stepX)];
    }
  }

  const edges = new Uint8Array(sw * sh);
  for (let y = 1; y < sh - 1; y += 1) {
    for (let x = 1; x < sw - 1; x += 1) {
      const d = Math.abs(small[(y + 1) * sw + x] - small[(y - 1) * sw + x]);
      if (d > 16) edges[y * sw + x] = d;
    }
  }

  const y0 = Math.floor(sh * 0.08);
  const y1 = Math.floor(sh * 0.92);
  const x0 = Math.floor(sw * 0.08);
  const x1 = Math.floor(sw * 0.92);

  const scoreAngle = (deg: number): number => {
    const tan = Math.tan((deg * Math.PI) / 180);
    const bins = new Float64Array(sh);
    for (let y = y0; y < y1; y += 1) {
      for (let x = x0; x < x1; x += 1) {
        const edge = edges[y * sw + x];
        if (edge === 0) continue;
        const py = Math.round(y - (x - sw / 2) * tan);
        if (py >= 0 && py < sh) {
          bins[py] += edge;
        }
      }
    }
    let score = 0;
    for (let i = 0; i < sh; i += 1) {
      score += bins[i] * bins[i];
    }
    return score;
  };

  const zeroScore = scoreAngle(0);
  let coarseDeg = 0;
  let coarseScore = zeroScore;

  // Coarse 1° search over [-14, +14] plus 2° outer sweep across [±16, ±22]
  const angles: number[] = [];
  for (let d = -22; d <= -16; d += 2) angles.push(d);
  for (let d = -14; d <= 14; d += 1) {
    if (d !== 0) angles.push(d);
  }
  for (let d = 16; d <= 22; d += 2) angles.push(d);

  for (const deg of angles) {
    const score = scoreAngle(deg);
    if (score > coarseScore) {
      coarseScore = score;
      coarseDeg = deg;
    }
  }

  let bestDeg = coarseDeg;
  let bestScore = coarseScore;
  const fineRadius = Math.abs(coarseDeg) > 14 ? 2.0 : 1.25;
  for (
    let deg = Math.max(-22.5, coarseDeg - fineRadius);
    deg <= Math.min(22.5, coarseDeg + fineRadius);
    deg += 0.25
  ) {
    const score = scoreAngle(deg);
    if (score > bestScore) {
      bestScore = score;
      bestDeg = Number(deg.toFixed(2));
    }
  }

  if (Math.abs(bestDeg) < 0.5 || bestScore < zeroScore * 1.04) {
    return 0;
  }
  return bestDeg;
}

export function cropGrayscale(
  gray: Uint8Array,
  width: number,
  height: number,
  box: { left: number; top: number; width: number; height: number }
): RawGrayBuffer {
  const out = new Uint8Array(box.width * box.height);
  for (let y = 0; y < box.height; y += 1) {
    const srcOff = (box.top + y) * width + box.left;
    out.set(gray.subarray(srcOff, srcOff + box.width), y * box.width);
  }
  return { gray: out, width: box.width, height: box.height };
}

export function resizeGrayscaleBilinear(
  gray: Uint8Array,
  width: number,
  height: number,
  targetWidth: number,
  targetHeight: number
): RawGrayBuffer {
  if (width === targetWidth && height === targetHeight) {
    return { gray: gray.slice(), width, height };
  }
  const out = new Uint8Array(targetWidth * targetHeight);
  const scaleX = width / targetWidth;
  const scaleY = height / targetHeight;
  for (let y = 0; y < targetHeight; y += 1) {
    const sy = Math.min(height - 1.0001, y * scaleY);
    const y0 = Math.floor(sy);
    const y1 = Math.min(height - 1, y0 + 1);
    const fy = sy - y0;
    const row0 = y0 * width;
    const row1 = y1 * width;
    const outRow = y * targetWidth;
    for (let x = 0; x < targetWidth; x += 1) {
      const sx = Math.min(width - 1.0001, x * scaleX);
      const x0 = Math.floor(sx);
      const x1 = Math.min(width - 1, x0 + 1);
      const fx = sx - x0;
      const topVal = gray[row0 + x0] * (1 - fx) + gray[row0 + x1] * fx;
      const botVal = gray[row1 + x0] * (1 - fx) + gray[row1 + x1] * fx;
      out[outRow + x] = Math.round(topVal * (1 - fy) + botVal * fy);
    }
  }
  return { gray: out, width: targetWidth, height: targetHeight };
}

export function rotateGrayscaleArbitrary(
  gray: Uint8Array,
  width: number,
  height: number,
  angleDeg: number,
  fillValue = 245
): RawGrayBuffer {
  if (Math.abs(angleDeg) < 0.25) {
    return { gray: gray.slice(), width, height };
  }
  const rad = (angleDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const cx = (width - 1) / 2;
  const cy = (height - 1) / 2;
  const out = new Uint8Array(width * height);
  out.fill(fillValue);
  for (let y = 0; y < height; y += 1) {
    const dy = y - cy;
    const outOff = y * width;
    for (let x = 0; x < width; x += 1) {
      const dx = x - cx;
      const sx = cos * dx + sin * dy + cx;
      const sy = -sin * dx + cos * dy + cy;
      if (sx < 0 || sx >= width - 1 || sy < 0 || sy >= height - 1) continue;
      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const fx = sx - x0;
      const fy = sy - y0;
      const r0 = y0 * width;
      const r1 = (y0 + 1) * width;
      const topVal = gray[r0 + x0] * (1 - fx) + gray[r0 + x0 + 1] * fx;
      const botVal = gray[r1 + x0] * (1 - fx) + gray[r1 + x0 + 1] * fx;
      out[outOff + x] = Math.round(topVal * (1 - fy) + botVal * fy);
    }
  }
  return { gray: out, width, height };
}

export function rotateGrayscaleQuarterTurns(
  gray: Uint8Array,
  width: number,
  height: number,
  quarterTurns: 1 | 2 | 3
): RawGrayBuffer {
  if (quarterTurns === 2) {
    const out = new Uint8Array(width * height);
    for (let i = 0; i < gray.length; i += 1) {
      out[i] = gray[gray.length - 1 - i];
    }
    return { gray: out, width, height };
  }
  const outW = height;
  const outH = width;
  const out = new Uint8Array(outW * outH);
  if (quarterTurns === 1) {
    // 90 degrees clockwise
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        out[x * outW + (outW - 1 - y)] = gray[y * width + x];
      }
    }
  } else {
    // 270 degrees clockwise (90 CCW)
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        out[(outH - 1 - x) * outW + y] = gray[y * width + x];
      }
    }
  }
  return { gray: out, width: outW, height: outH };
}

function cropRgba(
  rgba: Uint8ClampedArray,
  width: number,
  box: { left: number; top: number; width: number; height: number }
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(box.width * box.height * 4);
  for (let y = 0; y < box.height; y += 1) {
    const srcOff = ((box.top + y) * width + box.left) * 4;
    out.set(rgba.subarray(srcOff, srcOff + box.width * 4), y * box.width * 4);
  }
  return out;
}

function resizeRgbaBilinear(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  targetWidth: number,
  targetHeight: number
): Uint8ClampedArray {
  if (width === targetWidth && height === targetHeight) return rgba.slice();
  const out = new Uint8ClampedArray(targetWidth * targetHeight * 4);
  const scaleX = width / targetWidth;
  const scaleY = height / targetHeight;
  for (let y = 0; y < targetHeight; y += 1) {
    const sy = Math.min(height - 1.0001, y * scaleY);
    const y0 = Math.floor(sy);
    const y1 = Math.min(height - 1, y0 + 1);
    const fy = sy - y0;
    const row0 = y0 * width;
    const row1 = y1 * width;
    const outRow = y * targetWidth;
    for (let x = 0; x < targetWidth; x += 1) {
      const sx = Math.min(width - 1.0001, x * scaleX);
      const x0 = Math.floor(sx);
      const x1 = Math.min(width - 1, x0 + 1);
      const fx = sx - x0;
      const p00 = (row0 + x0) * 4;
      const p01 = (row0 + x1) * 4;
      const p10 = (row1 + x0) * 4;
      const p11 = (row1 + x1) * 4;
      const d = (outRow + x) * 4;
      for (let c = 0; c < 3; c += 1) {
        const topV = rgba[p00 + c] * (1 - fx) + rgba[p01 + c] * fx;
        const botV = rgba[p10 + c] * (1 - fx) + rgba[p11 + c] * fx;
        out[d + c] = Math.round(topV * (1 - fy) + botV * fy);
      }
      out[d + 3] = 255;
    }
  }
  return out;
}

function rotateRgbaQuarterTurns(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  quarterTurns: 1 | 2 | 3
): { rgba: Uint8ClampedArray; width: number; height: number } {
  const out = new Uint8ClampedArray(width * height * 4);
  if (quarterTurns === 2) {
    const n = width * height;
    for (let i = 0; i < n; i += 1) {
      const src = (n - 1 - i) * 4;
      const dst = i * 4;
      out[dst] = rgba[src];
      out[dst + 1] = rgba[src + 1];
      out[dst + 2] = rgba[src + 2];
      out[dst + 3] = rgba[src + 3];
    }
    return { rgba: out, width, height };
  }
  const outW = height;
  const outH = width;
  if (quarterTurns === 1) {
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const src = (y * width + x) * 4;
        const dst = (x * outW + (outW - 1 - y)) * 4;
        out[dst] = rgba[src];
        out[dst + 1] = rgba[src + 1];
        out[dst + 2] = rgba[src + 2];
        out[dst + 3] = rgba[src + 3];
      }
    }
  } else {
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const src = (y * width + x) * 4;
        const dst = ((outH - 1 - x) * outW + y) * 4;
        out[dst] = rgba[src];
        out[dst + 1] = rgba[src + 1];
        out[dst + 2] = rgba[src + 2];
        out[dst + 3] = rgba[src + 3];
      }
    }
  }
  return { rgba: out, width: outW, height: outH };
}

function warpPerspectiveRgba(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  corners: [QuadPoint, QuadPoint, QuadPoint, QuadPoint],
  targetWidth: number,
  targetHeight: number,
  fillValue = 250
): Uint8ClampedArray {
  const dstPts: [QuadPoint, QuadPoint, QuadPoint, QuadPoint] = [
    { x: 0, y: 0 },
    { x: targetWidth - 1, y: 0 },
    { x: targetWidth - 1, y: targetHeight - 1 },
    { x: 0, y: targetHeight - 1 },
  ];
  const A: number[][] = [];
  const b: number[] = [];
  for (let i = 0; i < 4; i += 1) {
    const { x: u, y: v } = dstPts[i];
    const { x, y } = corners[i];
    A.push([u, v, 1, 0, 0, 0, -x * u, -x * v]);
    b.push(x);
    A.push([0, 0, 0, u, v, 1, -y * u, -y * v]);
    b.push(y);
  }
  const h = solveLinearSystem8(A, b);
  if (!h) return resizeRgbaBilinear(rgba, width, height, targetWidth, targetHeight);
  const [h0, h1, h2, h3, h4, h5, h6, h7] = h;
  const out = new Uint8ClampedArray(targetWidth * targetHeight * 4);
  for (let i = 0; i < out.length; i += 4) {
    out[i] = fillValue;
    out[i + 1] = fillValue;
    out[i + 2] = fillValue;
    out[i + 3] = 255;
  }
  for (let v = 0; v < targetHeight; v += 1) {
    const outOff = v * targetWidth;
    for (let u = 0; u < targetWidth; u += 1) {
      const denom = h6 * u + h7 * v + 1;
      if (Math.abs(denom) < 1e-8) continue;
      const sx = (h0 * u + h1 * v + h2) / denom;
      const sy = (h3 * u + h4 * v + h5) / denom;
      if (sx < 0 || sx >= width - 1 || sy < 0 || sy >= height - 1) continue;
      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const fx = sx - x0;
      const fy = sy - y0;
      const p00 = (y0 * width + x0) * 4;
      const p01 = (y0 * width + x0 + 1) * 4;
      const p10 = ((y0 + 1) * width + x0) * 4;
      const p11 = ((y0 + 1) * width + x0 + 1) * 4;
      const d = (outOff + u) * 4;
      for (let c = 0; c < 3; c += 1) {
        const topV = rgba[p00 + c] * (1 - fx) + rgba[p01 + c] * fx;
        const botV = rgba[p10 + c] * (1 - fx) + rgba[p11 + c] * fx;
        out[d + c] = Math.round(topV * (1 - fy) + botV * fy);
      }
      out[d + 3] = 255;
    }
  }
  return out;
}

function rotateRgbaArbitrary(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  angleDeg: number,
  fillValue = 245
): Uint8ClampedArray {
  if (Math.abs(angleDeg) < 0.25) return rgba.slice();
  const rad = (angleDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const cx = (width - 1) / 2;
  const cy = (height - 1) / 2;
  const out = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < out.length; i += 4) {
    out[i] = fillValue;
    out[i + 1] = fillValue;
    out[i + 2] = fillValue;
    out[i + 3] = 255;
  }
  for (let y = 0; y < height; y += 1) {
    const dy = y - cy;
    const outOff = y * width;
    for (let x = 0; x < width; x += 1) {
      const dx = x - cx;
      const sx = cos * dx + sin * dy + cx;
      const sy = -sin * dx + cos * dy + cy;
      if (sx < 0 || sx >= width - 1 || sy < 0 || sy >= height - 1) continue;
      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const fx = sx - x0;
      const fy = sy - y0;
      const p00 = (y0 * width + x0) * 4;
      const p01 = (y0 * width + x0 + 1) * 4;
      const p10 = ((y0 + 1) * width + x0) * 4;
      const p11 = ((y0 + 1) * width + x0 + 1) * 4;
      const d = (outOff + x) * 4;
      for (let c = 0; c < 3; c += 1) {
        const topV = rgba[p00 + c] * (1 - fx) + rgba[p01 + c] * fx;
        const botV = rgba[p10 + c] * (1 - fx) + rgba[p11 + c] * fx;
        out[d + c] = Math.round(topV * (1 - fy) + botV * fy);
      }
      out[d + 3] = 255;
    }
  }
  return out;
}

/** 3x3 Unsharp mask enhancement that sharpens text strokes without heavy ringing. */
export function applyUnsharpMask(
  gray: Uint8Array,
  width: number,
  height: number,
  amount = 0.75
): Uint8Array {
  if (width < 3 || height < 3 || amount <= 0) return gray.slice();
  const out = new Uint8Array(gray.length);
  out.set(gray);
  for (let y = 1; y < height - 1; y += 1) {
    const r0 = (y - 1) * width;
    const r1 = y * width;
    const r2 = (y + 1) * width;
    for (let x = 1; x < width - 1; x += 1) {
      const blur =
        (gray[r0 + x - 1] +
          2 * gray[r0 + x] +
          gray[r0 + x + 1] +
          2 * gray[r1 + x - 1] +
          4 * gray[r1 + x] +
          2 * gray[r1 + x + 1] +
          gray[r2 + x - 1] +
          2 * gray[r2 + x] +
          gray[r2 + x + 1]) /
        16;
      const val = gray[r1 + x] + amount * (gray[r1 + x] - blur);
      out[r1 + x] = val <= 0 ? 0 : val >= 255 ? 255 : Math.round(val);
    }
  }
  return out;
}

/** Gentle percentile contrast normalization for clean digital scans/screenshots. */
export function applyPercentileContrastStretch(
  gray: Uint8Array,
  lowPercentile = 0.01,
  highPercentile = 0.96
): Uint8Array {
  const hist = new Uint32Array(256);
  for (let i = 0; i < gray.length; i += 1) hist[gray[i]] += 1;
  const findP = (q: number): number => {
    const target = Math.max(1, Math.floor(gray.length * q));
    let acc = 0;
    for (let v = 0; v < 256; v += 1) {
      acc += hist[v];
      if (acc >= target) return v;
    }
    return 255;
  };
  const p50 = findP(0.5);
  let lo = findP(lowPercentile);
  let hi = findP(highPercentile);
  if (p50 >= 110 && p50 - lo < 28) {
    lo = Math.min(lo, findP(0.001));
    hi = Math.max(hi, p50);
  }
  if (hi - lo < 12) {
    return gray.slice();
  }
  hi = Math.max(lo + 20, hi);
  const span = hi - lo;
  const out = new Uint8Array(gray.length);
  for (let i = 0; i < gray.length; i += 1) {
    const scaled = ((gray[i] - lo) * 255) / span;
    out[i] = scaled <= 0 ? 0 : scaled >= 255 ? 255 : Math.round(scaled);
  }
  return out;
}

/**
 * Anti-aliased Soft Sauvola local normalization:
 * Neutralizes paper creases, camera flash falloff, and uneven shadows while keeping
 * smooth anti-aliased grayscale ink strokes so small low-res glyphs stay intact.
 */
export function applySoftSauvolaNormalization(
  gray: Uint8Array,
  width: number,
  height: number,
  options?: { halfWin?: number; k?: number }
): Uint8Array {
  const halfWin = options?.halfWin ?? Math.max(12, Math.min(24, Math.round(width / 110)));
  const k = options?.k ?? 0.055;
  const rowPitch = width + 1;
  const S = new Float64Array(rowPitch * (height + 1));
  const S2 = new Float64Array(rowPitch * (height + 1));

  for (let y = 1; y <= height; y += 1) {
    let rs = 0;
    let rs2 = 0;
    const srcRow = (y - 1) * width;
    const prevRow = (y - 1) * rowPitch;
    const curRow = y * rowPitch;
    for (let x = 1; x <= width; x += 1) {
      const p = gray[srcRow + x - 1];
      rs += p;
      rs2 += p * p;
      S[curRow + x] = S[prevRow + x] + rs;
      S2[curRow + x] = S2[prevRow + x] + rs2;
    }
  }

  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    const y0 = y > halfWin ? y - halfWin : 0;
    const y1 = y + halfWin < height ? y + halfWin : height - 1;
    const rTop = y0 * rowPitch;
    const rBot = (y1 + 1) * rowPitch;
    const outOff = y * width;
    for (let x = 0; x < width; x += 1) {
      const x0 = x > halfWin ? x - halfWin : 0;
      const x1 = x + halfWin < width ? x + halfWin : width - 1;
      const area = (y1 - y0 + 1) * (x1 - x0 + 1);
      const sum = S[rBot + x1 + 1] - S[rTop + x1 + 1] - S[rBot + x0] + S[rTop + x0];
      const sum2 = S2[rBot + x1 + 1] - S2[rTop + x1 + 1] - S2[rBot + x0] + S2[rTop + x0];
      const mean = sum / area;
      const variance = sum2 / area - mean * mean;
      const std = variance > 0 ? Math.sqrt(variance) : 0;
      const px = gray[outOff + x];
      const thresh = mean * (1 + k * (std / 128 - 1));
      // Push paper background smoothly to clean white while suppressing faint crease specks
      const bgCutoff = thresh + 4;
      if (px >= bgCutoff) {
        out[outOff + x] = 255;
      } else {
        const darkness = (bgCutoff - px) / Math.max(18, std + 12);
        const v = Math.round(255 - darkness * 255);
        out[outOff + x] = v < 0 ? 0 : v > 255 ? 255 : v;
      }
    }
  }
  return out;
}

/**
 * Estimates smooth background paper illumination on a coarse grid using local upper-percentile
 * (paper surface estimate immune to dark text strokes) and divides uneven shadows/creases
 * smoothly before character contrast enhancement so tiny symbols and decimals remain intact.
 */
export function normalizeShadowIllumination(
  gray: Uint8Array,
  width: number,
  height: number
): Uint8Array {
  if (width < 64 || height < 64) return gray.slice();
  const cell = Math.max(12, Math.round(Math.min(width, height) / 36));
  const gw = Math.max(4, Math.ceil(width / cell));
  const gh = Math.max(4, Math.ceil(height / cell));
  const coarseBg = new Float32Array(gw * gh);

  for (let gy = 0; gy < gh; gy += 1) {
    const y0 = gy * cell;
    const y1 = Math.min(height, y0 + cell);
    for (let gx = 0; gx < gw; gx += 1) {
      const x0 = gx * cell;
      const x1 = Math.min(width, x0 + cell);
      const samples: number[] = [];
      for (let y = y0; y < y1; y += 2) {
        const off = y * width;
        for (let x = x0; x < x1; x += 2) {
          samples.push(gray[off + x]);
        }
      }
      if (samples.length === 0) {
        coarseBg[gy * gw + gx] = 240;
      } else {
        samples.sort((a, b) => a - b);
        // 85th percentile estimates clean paper background even over dense text blocks
        const p85 = samples[Math.min(samples.length - 1, Math.floor(samples.length * 0.85))];
        coarseBg[gy * gw + gx] = Math.max(48, p85);
      }
    }
  }

  // Smooth 3x3 average pass over coarse grid to prevent block seams across creases
  const smoothBg = new Float32Array(gw * gh);
  for (let gy = 0; gy < gh; gy += 1) {
    for (let gx = 0; gx < gw; gx += 1) {
      let sum = 0;
      let cnt = 0;
      for (let dy = -1; dy <= 1; dy += 1) {
        const ny = Math.max(0, Math.min(gh - 1, gy + dy));
        for (let dx = -1; dx <= 1; dx += 1) {
          const nx = Math.max(0, Math.min(gw - 1, gx + dx));
          sum += coarseBg[ny * gw + nx];
          cnt += 1;
        }
      }
      smoothBg[gy * gw + gx] = sum / cnt;
    }
  }

  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    const fyGrid = (y + 0.5) / cell - 0.5;
    const gy0 = Math.max(0, Math.min(gh - 1, Math.floor(fyGrid)));
    const gy1 = Math.max(0, Math.min(gh - 1, gy0 + 1));
    const ty = Math.max(0, Math.min(1, fyGrid - gy0));
    const rowOff = y * width;
    for (let x = 0; x < width; x += 1) {
      const fxGrid = (x + 0.5) / cell - 0.5;
      const gx0 = Math.max(0, Math.min(gw - 1, Math.floor(fxGrid)));
      const gx1 = Math.max(0, Math.min(gw - 1, gx0 + 1));
      const tx = Math.max(0, Math.min(1, fxGrid - gx0));
      const topBg = smoothBg[gy0 * gw + gx0] * (1 - tx) + smoothBg[gy0 * gw + gx1] * tx;
      const botBg = smoothBg[gy1 * gw + gx0] * (1 - tx) + smoothBg[gy1 * gw + gx1] * tx;
      const localBg = Math.max(40, topBg * (1 - ty) + botBg * ty);
      const val = (gray[rowOff + x] * 248) / localBg;
      out[rowOff + x] = val <= 0 ? 0 : val >= 255 ? 255 : Math.round(val);
    }
  }
  return out;
}



export interface LocalBackgroundGrid {
  cols: number;
  rows: number;
  cellWidth: number;
  cellHeight: number;
  background: Float32Array;
}

/** Estimates local paper brightness from tile percentiles, robust to sparse text and hard shadows. */
export function estimateLocalBackgroundGrid(
  gray: Uint8Array,
  width: number,
  height: number,
  options?: { columns?: number; rows?: number; percentile?: number }
): LocalBackgroundGrid {
  const cols = Math.max(2, Math.min(width, options?.columns ?? 24));
  const rows = Math.max(2, Math.min(height, options?.rows ?? 24));
  const cellWidth = width / cols;
  const cellHeight = height / rows;
  const background = new Float32Array(cols * rows);
  const percentile = Math.max(0.55, Math.min(0.98, options?.percentile ?? 0.85));
  for (let gy = 0; gy < rows; gy += 1) {
    const y0 = Math.floor(gy * cellHeight);
    const y1 = Math.min(height, Math.max(y0 + 1, Math.floor((gy + 1) * cellHeight)));
    for (let gx = 0; gx < cols; gx += 1) {
      const x0 = Math.floor(gx * cellWidth);
      const x1 = Math.min(width, Math.max(x0 + 1, Math.floor((gx + 1) * cellWidth)));
      const hist = new Uint32Array(256);
      let count = 0;
      for (let y = y0; y < y1; y += 2) {
        const off = y * width;
        for (let x = x0; x < x1; x += 2) {
          hist[gray[off + x]] += 1;
          count += 1;
        }
      }
      const target = Math.max(1, Math.floor(count * percentile));
      let acc = 0, value = 255;
      for (let v = 0; v < 256; v += 1) {
        acc += hist[v];
        if (acc >= target) { value = v; break; }
      }
      background[gy * cols + gx] = value;
    }
  }
  // Smooth the estimated background, not the source image, to avoid local threshold seams.
  const smoothed = new Float32Array(background.length);
  for (let gy = 0; gy < rows; gy += 1) {
    for (let gx = 0; gx < cols; gx += 1) {
      let sum = 0, count = 0;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          const y = Math.max(0, Math.min(rows - 1, gy + dy));
          const x = Math.max(0, Math.min(cols - 1, gx + dx));
          sum += background[y * cols + x];
          count += 1;
        }
      }
      smoothed[gy * cols + gx] = sum / count;
    }
  }
  return { cols, rows, cellWidth, cellHeight, background: smoothed };
}

/** Samples the smooth local paper background field at pixel coordinates. */
export function sampleLocalBackground(grid: LocalBackgroundGrid, x: number, y: number): number {
  const fx = Math.max(0, Math.min(grid.cols - 1, x / grid.cellWidth - 0.5));
  const fy = Math.max(0, Math.min(grid.rows - 1, y / grid.cellHeight - 0.5));
  const x0 = Math.floor(fx), y0 = Math.floor(fy);
  const x1 = Math.min(grid.cols - 1, x0 + 1), y1 = Math.min(grid.rows - 1, y0 + 1);
  const tx = fx - x0, ty = fy - y0;
  const a = grid.background[y0 * grid.cols + x0] * (1 - tx) +
    grid.background[y0 * grid.cols + x1] * tx;
  const b = grid.background[y1 * grid.cols + x0] * (1 - tx) +
    grid.background[y1 * grid.cols + x1] * tx;
  return a * (1 - ty) + b * ty;
}

/** Converts local background estimates into an ink threshold at a given pixel. */
export function sampleLocalInkThreshold(
  grid: LocalBackgroundGrid,
  x: number,
  y: number,
  options?: { offset?: number; min?: number; max?: number }
): number {
  const threshold = sampleLocalBackground(grid, x, y) - (options?.offset ?? 26);
  return Math.max(options?.min ?? 55, Math.min(options?.max ?? 215, threshold));
}

/** Global Otsu thresholding contender. Kept as a separate OCR candidate, never forced on every page. */
export function applyOtsuBinarization(gray: Uint8Array, width: number, height: number): Uint8Array {
  if (width < 1 || height < 1 || gray.length < width * height) return gray.slice();
  const hist = new Uint32Array(256);
  for (let i = 0; i < width * height; i += 1) hist[gray[i]] += 1;
  const total = width * height;
  let sumAll = 0;
  for (let t = 0; t < 256; t += 1) sumAll += t * hist[t];
  let backgroundWeight = 0;
  let backgroundSum = 0;
  let bestVariance = -1;
  let threshold = 127;
  for (let t = 0; t < 256; t += 1) {
    backgroundWeight += hist[t];
    if (backgroundWeight === 0) continue;
    const foregroundWeight = total - backgroundWeight;
    if (foregroundWeight === 0) break;
    backgroundSum += t * hist[t];
    const meanBackground = backgroundSum / backgroundWeight;
    const meanForeground = (sumAll - backgroundSum) / foregroundWeight;
    const delta = meanBackground - meanForeground;
    const variance = backgroundWeight * foregroundWeight * delta * delta;
    if (variance > bestVariance) {
      bestVariance = variance;
      threshold = t;
    }
  }
  const out = new Uint8Array(width * height);
  for (let i = 0; i < out.length; i += 1) out[i] = gray[i] >= threshold ? 255 : 0;
  return out;
}

/**
 * Wolf local thresholding using low-memory tile statistics and bilinear interpolation.
 * A soft transition band preserves anti-aliased thin strokes better than hard local cuts.
 */
export function applyWolfBinarization(
  gray: Uint8Array,
  width: number,
  height: number,
  options?: { cellSize?: number; k?: number; transition?: number }
): Uint8Array {
  if (width < 16 || height < 16 || gray.length < width * height) return gray.slice();
  const cell = Math.max(12, options?.cellSize ?? Math.round(Math.min(width, height) / 32));
  const gw = Math.max(2, Math.ceil(width / cell));
  const gh = Math.max(2, Math.ceil(height / cell));
  const meanGrid = new Float32Array(gw * gh);
  const stdGrid = new Float32Array(gw * gh);
  const hist = new Uint32Array(256);
  let globalMin = 255;
  for (let i = 0; i < width * height; i += 2) {
    const v = gray[i];
    hist[v] += 1;
  }
  const sampleCount = hist.reduce((sum, n) => sum + n, 0);
  const minTarget = Math.max(1, Math.floor(sampleCount * 0.02));
  let cumulative = 0;
  for (let v = 0; v < 256; v += 1) {
    cumulative += hist[v];
    if (cumulative >= minTarget) { globalMin = v; break; }
  }
  let maxStd = 1;
  for (let gy = 0; gy < gh; gy += 1) {
    const y0 = gy * cell, y1 = Math.min(height, y0 + cell);
    for (let gx = 0; gx < gw; gx += 1) {
      const x0 = gx * cell, x1 = Math.min(width, x0 + cell);
      let sum = 0, sum2 = 0, count = 0;
      for (let y = y0; y < y1; y += 2) {
        const off = y * width;
        for (let x = x0; x < x1; x += 2) {
          const value = gray[off + x];
          sum += value; sum2 += value * value; count += 1;
        }
      }
      const n = Math.max(1, count);
      const mean = sum / n;
      const variance = Math.max(0, sum2 / n - mean * mean);
      const std = Math.sqrt(variance);
      const idx = gy * gw + gx;
      meanGrid[idx] = mean;
      stdGrid[idx] = std;
      maxStd = Math.max(maxStd, std);
    }
  }
  const k = options?.k ?? 0.5;
  const transition = Math.max(1, options?.transition ?? 7);
  const sampleGrid = (grid: Float32Array, x: number, y: number): number => {
    const fx = Math.max(0, Math.min(gw - 1, x / cell - 0.5));
    const fy = Math.max(0, Math.min(gh - 1, y / cell - 0.5));
    const x0 = Math.floor(fx), y0 = Math.floor(fy);
    const x1 = Math.min(gw - 1, x0 + 1), y1 = Math.min(gh - 1, y0 + 1);
    const tx = fx - x0, ty = fy - y0;
    const a = grid[y0 * gw + x0] * (1 - tx) + grid[y0 * gw + x1] * tx;
    const b = grid[y1 * gw + x0] * (1 - tx) + grid[y1 * gw + x1] * tx;
    return a * (1 - ty) + b * ty;
  };
  const out = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      const mean = sampleGrid(meanGrid, x, y);
      const std = sampleGrid(stdGrid, x, y);
      const threshold = mean + k * (std / maxStd - 1) * (mean - globalMin);
      const delta = gray[row + x] - threshold;
      out[row + x] = delta >= transition ? 255 : delta <= -transition ? 0 : Math.round(127.5 + (delta * 127.5) / transition);
    }
  }
  return out;
}


export interface CurvedPageDewarpResult {
  gray: Uint8Array;
  offsetsByTile: number[];
  tileWidth: number;
  corrected: boolean;
  confidence: number;
}

/**
 * Estimates page-curvature displacement by correlating horizontal ink projections in
 * vertical strips against the whole-page line profile. The low-resolution displacement
 * field is smoothed before resampling so character strokes are not locally warped.
 */
export function dewarpCurvedTextRows(
  gray: Uint8Array,
  width: number,
  height: number
): CurvedPageDewarpResult {
  const unchanged = (): CurvedPageDewarpResult => ({
    gray: gray.slice(), offsetsByTile: [], tileWidth: 0, corrected: false, confidence: 0,
  });
  if (width < 320 || height < 240 || gray.length < width * height) return unchanged();

  const tileWidth = Math.max(24, Math.round(width / 24));
  const tileCount = Math.max(4, Math.ceil(width / tileWidth));
  const profiles = Array.from({ length: tileCount }, () => new Float32Array(height));
  const global = new Float32Array(height);
  let sum = 0, count = 0;
  const hist = new Uint32Array(256);
  for (let i = 0; i < width * height; i += 4) {
    hist[gray[i]] += 1;
    sum += gray[i];
    count += 1;
  }
  let cumulative = 0;
  const target = Math.max(1, Math.floor(count * 0.5));
  let median = 240;
  for (let v = 0; v < 256; v += 1) {
    cumulative += hist[v];
    if (cumulative >= target) { median = v; break; }
  }
  const threshold = Math.max(55, Math.min(205, median - 42));
  const xStep = width > 1800 ? 3 : 2;
  const yStep = height > 2600 ? 3 : 2;
  for (let x = 0; x < width; x += xStep) {
    const tile = Math.min(tileCount - 1, Math.floor(x / tileWidth));
    for (let y = 0; y < height; y += yStep) {
      if (gray[y * width + x] < threshold) {
        profiles[tile][y] += 1;
        global[y] += 1;
      }
    }
  }

  const smoothProfile = (profile: Float32Array): Float32Array => {
    const out = new Float32Array(height);
    for (let y = 0; y < height; y += 1) {
      let v = 0, n = 0;
      for (let k = -2; k <= 2; k += 1) {
        const yy = y + k;
        if (yy < 0 || yy >= height) continue;
        v += profile[yy];
        n += 1;
      }
      out[y] = v / Math.max(1, n);
    }
    return out;
  };
  const globalSmooth = smoothProfile(global);
  const maxShift = Math.max(6, Math.min(36, Math.round(height * 0.025)));
  const offsets = new Array<number>(tileCount).fill(0);
  const confidences: number[] = [];
  for (let tile = 0; tile < tileCount; tile += 1) {
    const local = smoothProfile(profiles[tile]);
    let inkMass = 0;
    let localEnergy = 0;
    for (let y = Math.round(height * 0.08); y < Math.round(height * 0.92); y += 1) {
      inkMass += local[y];
      localEnergy += local[y] * local[y];
    }
    if (inkMass < 5 || localEnergy < 2) continue;

    let bestShift = 0;
    let bestCorrelation = -1;
    let zeroCorrelation = 0;
    for (let shift = -maxShift; shift <= maxShift; shift += 1) {
      let cross = 0, localPower = 0, globalPower = 0;
      const yStart = Math.max(Math.round(height * 0.08), maxShift);
      const yEnd = Math.min(Math.round(height * 0.92), height - maxShift);
      for (let y = yStart; y < yEnd; y += 2) {
        const a = local[y];
        const b = globalSmooth[y - shift];
        cross += a * b;
        localPower += a * a;
        globalPower += b * b;
      }
      const correlation = cross / Math.max(1e-6, Math.sqrt(localPower * globalPower));
      if (shift === 0) zeroCorrelation = correlation;
      if (correlation > bestCorrelation + 1e-6 ||
        (Math.abs(correlation - bestCorrelation) <= 1e-6 && Math.abs(shift) < Math.abs(bestShift))) {
        bestCorrelation = correlation;
        bestShift = shift;
      }
    }
    if (bestShift !== 0 && bestCorrelation > Math.max(0.12, zeroCorrelation * 1.025)) {
      offsets[tile] = bestShift;
      confidences.push(bestCorrelation);
    }
  }

  const active = offsets.filter((value) => value !== 0);
  if (active.length < Math.max(3, Math.floor(tileCount * 0.35))) return unchanged();
  const activeRange = Math.max(...active) - Math.min(...active);
  if (activeRange < 4) return unchanged();

  // Fill inactive strips from the nearest reliable estimate, then smooth the mesh.
  for (let i = 0; i < tileCount; i += 1) {
    if (offsets[i] !== 0) continue;
    let nearest = -1;
    for (let radius = 1; radius < tileCount && nearest < 0; radius += 1) {
      if (i - radius >= 0 && offsets[i - radius] !== 0) nearest = i - radius;
      else if (i + radius < tileCount && offsets[i + radius] !== 0) nearest = i + radius;
    }
    if (nearest >= 0) offsets[i] = offsets[nearest];
  }
  const smoothed = offsets.map((value, i) => {
    const a = offsets[Math.max(0, i - 1)];
    const b = offsets[Math.min(tileCount - 1, i + 1)];
    return (a + value * 2 + b) / 4;
  });
  const meanShift = smoothed.reduce((a, b) => a + b, 0) / smoothed.length;
  const centered = smoothed.map((value) => value - meanShift);
  if (Math.max(...centered) - Math.min(...centered) < 3) return unchanged();

  const out = new Uint8Array(width * height);
  for (let x = 0; x < width; x += 1) {
    const gx = Math.max(0, Math.min(tileCount - 1, x / tileWidth - 0.5));
    const ix = Math.floor(gx);
    const jx = Math.min(tileCount - 1, ix + 1);
    const tx = gx - ix;
    const shift = centered[ix] * (1 - tx) + centered[jx] * tx;
    for (let y = 0; y < height; y += 1) {
      const sy = y + shift;
      if (sy < 0 || sy >= height - 1) {
        out[y * width + x] = 255;
        continue;
      }
      const y0 = Math.floor(sy), y1 = Math.min(height - 1, y0 + 1), fy = sy - y0;
      const top = gray[y0 * width + x], bottom = gray[y1 * width + x];
      out[y * width + x] = Math.round(top * (1 - fy) + bottom * fy);
    }
  }
  return {
    gray: out,
    offsetsByTile: centered,
    tileWidth,
    corrected: true,
    confidence: confidences.reduce((a, b) => a + b, 0) / Math.max(1, confidences.length),
  };
}

/** Applies the estimated grayscale dewarp field to the aligned RGBA page image. */
function dewarpRgbaRows(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  offsetsByTile: number[],
  tileWidth: number,
  fill = 250
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(rgba.length);
  const tileCount = offsetsByTile.length;
  for (let x = 0; x < width; x += 1) {
    const gx = Math.max(0, Math.min(tileCount - 1, x / tileWidth - 0.5));
    const ix = Math.floor(gx), jx = Math.min(tileCount - 1, ix + 1), tx = gx - ix;
    const shift = offsetsByTile[ix] * (1 - tx) + offsetsByTile[jx] * tx;
    for (let y = 0; y < height; y += 1) {
      const sy = y + shift;
      const dst = (y * width + x) * 4;
      if (sy < 0 || sy >= height - 1) {
        out[dst] = fill; out[dst + 1] = fill; out[dst + 2] = fill; out[dst + 3] = 255;
        continue;
      }
      const y0 = Math.floor(sy), y1 = Math.min(height - 1, y0 + 1), fy = sy - y0;
      const a = (y0 * width + x) * 4, b = (y1 * width + x) * 4;
      for (let c = 0; c < 4; c += 1) out[dst + c] = Math.round(rgba[a + c] * (1 - fy) + rgba[b + c] * fy);
    }
  }
  return out;
}

export function selectPreprocessingStrategy(
  quality: ImageQualityAnalysis,
  override?: PreprocessingStrategy
): PreprocessingStrategy {
  if (override) return override;
  if (quality.isBlurry && !quality.isUnevenLighting) {
    return 'deblur_contrast';
  }
  if (quality.isUnevenLighting || quality.contrastSpread < 95 || quality.isLowResolution) {
    return 'soft_sauvola_enhanced';
  }
  return 'clean_digital';
}

async function encodeGrayBrowser(
  gray: Uint8Array,
  width: number,
  height: number,
  format: 'image/png' | 'image/jpeg',
  quality = 0.9
): Promise<{ dataUrl: string; bytes: Uint8Array }> {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas 2D context unavailable.');
  const rgba = grayToRgba(gray);
  const imgData = ctx.createImageData(width, height);
  imgData.data.set(rgba);
  ctx.putImageData(imgData, 0, 0);
  const dataUrl =
    format === 'image/png' ? canvas.toDataURL('image/png') : canvas.toDataURL('image/jpeg', quality);
  return {
    dataUrl,
    bytes: dataUrlToUint8Array(dataUrl).bytes,
  };
}

function exifOrientationToDeg(orientation?: number): number {
  switch (orientation) {
    case 3:
    case 4:
      return 180;
    case 5:
    case 6:
      return 90;
    case 7:
    case 8:
      return 270;
    default:
      return 0;
  }
}

/**
 * Inspects encoded PNG/JPEG/WebP image dimensions synchronously from header bytes
 * without full pixel decode so tiny (< 8px) crops can be skipped before calling OCR.
 */
export function inspectEncodedImageDimensions(
  source: Uint8Array | Buffer | string
): { width: number; height: number } | null {
  let bytes: Uint8Array;
  if (typeof source === 'string') {
    if (!source.startsWith('data:image/')) return null;
    try {
      bytes = dataUrlToUint8Array(source).bytes;
    } catch {
      return null;
    }
  } else {
    bytes = source instanceof Uint8Array ? source : new Uint8Array(source);
  }
  if (bytes.length < 12) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A + IHDR chunk (width @ 16, height @ 20)
  if (
    bytes.length >= 24 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    const width =
      ((bytes[16] << 24) | (bytes[17] << 16) | (bytes[18] << 8) | bytes[19]) >>> 0;
    const height =
      ((bytes[20] << 24) | (bytes[21] << 16) | (bytes[22] << 8) | bytes[23]) >>> 0;
    return width > 0 && height > 0 ? { width, height } : null;
  }

  // WebP: RIFF .... WEBP
  if (
    bytes.length >= 30 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    const chunk = String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);
    if (chunk === 'VP8X') {
      const width = (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16)) + 1;
      const height = (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16)) + 1;
      return { width, height };
    }
    if (chunk === 'VP8 ') {
      const width = (bytes[26] | (bytes[27] << 8)) & 0x3fff;
      const height = (bytes[28] | (bytes[29] << 8)) & 0x3fff;
      return width > 0 && height > 0 ? { width, height } : null;
    }
    if (chunk === 'VP8L') {
      const b0 = bytes[21];
      const b1 = bytes[22];
      const b2 = bytes[23];
      const b3 = bytes[24];
      const width = (((b1 & 0x3f) << 8) | b0) + 1;
      const height = (((b3 & 0x0f) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)) + 1;
      return { width, height };
    }
  }

  // JPEG: FF D8 ... SOF0..SOF3 / SOF5..SOF7 / SOF9..SOF11
  if (bytes[0] === 0xff && bytes[1] === 0xd8) {
    let i = 2;
    while (i + 9 < bytes.length) {
      if (bytes[i] !== 0xff) {
        i += 1;
        continue;
      }
      const marker = bytes[i + 1];
      if (marker === 0xd8 || marker === 0xd9 || marker === 0x00) {
        i += 2;
        continue;
      }
      const segLen = (bytes[i + 2] << 8) | bytes[i + 3];
      if (segLen < 2) break;
      const isSof =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb);
      if (isSof && i + 9 < bytes.length) {
        const height = (bytes[i + 5] << 8) | bytes[i + 6];
        const width = (bytes[i + 7] << 8) | bytes[i + 8];
        return width > 0 && height > 0 ? { width, height } : null;
      }
      i += 2 + segLen;
    }
  }

  return null;
}

/** Returns true when an OCR crop/input is too small (< 8px on either axis) to send to Tesseract. */
export function isOcrInputTooSmall(width: number, height: number): boolean {
  return !Number.isFinite(width) || !Number.isFinite(height) || width < 8 || height < 8;
}

/**
 * Shared coordinate mapper converting a bounding box from OCR/detector space into canonical
 * page space (rectified, deskewed, <= 1800px long edge).
 *
 * Undoes OCR upscaling and any relative rotation around the OCR center, applies crop offset
 * and page-space deskew rotation around the rectified center, then scales to pageWidth x pageHeight.
 */
export function mapOcrBoxToPageSpace(
  box: { x: number; y: number; width: number; height: number },
  tx: OcrToPageSpaceTransform
): { x: number; y: number; width: number; height: number };
export function mapOcrBoxToPageSpace(
  box: { x0: number; y0: number; x1: number; y1: number },
  tx: OcrToPageSpaceTransform
): { x: number; y: number; width: number; height: number };
export function mapOcrBoxToPageSpace(
  box:
    | { x: number; y: number; width: number; height: number }
    | { x0: number; y0: number; x1: number; y1: number },
  tx: OcrToPageSpaceTransform
): { x: number; y: number; width: number; height: number } {
  const x = 'x' in box ? box.x : box.x0;
  const y = 'y' in box ? box.y : box.y0;
  const w = 'width' in box ? box.width : Math.max(0, box.x1 - box.x0);
  const h = 'height' in box ? box.height : Math.max(0, box.y1 - box.y0);

  const ocrW = Math.max(1, tx.ocrWidth);
  const ocrH = Math.max(1, tx.ocrHeight);
  const rectW = Math.max(1, tx.rectifiedWidth ?? ocrW);
  const rectH = Math.max(1, tx.rectifiedHeight ?? ocrH);
  const pageW = Math.max(1, tx.pageWidth);
  const pageH = Math.max(1, tx.pageHeight);

  const upscaleX = ocrW / rectW;
  const upscaleY = ocrH / rectH;
  const pageScaleX = pageW / rectW;
  const pageScaleY = pageH / rectH;

  const ocrRotDeg = tx.ocrRotationDeg ?? 0;
  const pageRotDeg = tx.pageRotationDeg ?? 0;
  const cropOffX = tx.cropOffsetX ?? 0;
  const cropOffY = tx.cropOffsetY ?? 0;

  const round1 = (n: number) => Math.round(n * 10) / 10;

  // Fast exact axis-aligned transform when OCR frame and page-space frame share orientation
  if (Math.abs(ocrRotDeg - pageRotDeg) < 1e-4) {
    const sx = (pageW / ocrW);
    const sy = (pageH / ocrH);
    return {
      x: round1(x * sx + cropOffX * pageScaleX),
      y: round1(y * sy + cropOffY * pageScaleY),
      width: Math.max(0, round1(w * sx)),
      height: Math.max(0, round1(h * sy)),
    };
  }

  const rotatePt = (px: number, py: number, cx: number, cy: number, deg: number): [number, number] => {
    if (Math.abs(deg) < 1e-6) return [px, py];
    const rad = (deg * Math.PI) / 180;
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    const dx = px - cx;
    const dy = py - cy;
    return [c * dx - s * dy + cx, s * dx + c * dy + cy];
  };

  const ocrCx = (ocrW - 1) / 2;
  const ocrCy = (ocrH - 1) / 2;
  const rectCx = (rectW - 1) / 2;
  const rectCy = (rectH - 1) / 2;

  const corners: Array<[number, number]> = [
    [x, y],
    [x + w, y],
    [x + w, y + h],
    [x, y + h],
  ];

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const [cx0, cy0] of corners) {
    const [ux, uy] = rotatePt(cx0, cy0, ocrCx, ocrCy, -ocrRotDeg);
    const rx = ux / upscaleX + cropOffX;
    const ry = uy / upscaleY + cropOffY;
    const [dx, dy] = rotatePt(rx, ry, rectCx, rectCy, pageRotDeg);
    const fx = dx * pageScaleX;
    const fy = dy * pageScaleY;
    if (fx < minX) minX = fx;
    if (fy < minY) minY = fy;
    if (fx > maxX) maxX = fx;
    if (fy > maxY) maxY = fy;
  }

  return {
    x: round1(minX),
    y: round1(minY),
    width: Math.max(0, round1(maxX - minX)),
    height: Math.max(0, round1(maxY - minY)),
  };
}

/**
 * Compresses a colour RGBA buffer (canonical page space) into WebP (long edge <= 1800 px,
 * quality ~0.82), falling back to JPEG or PNG when WebP encoding is unavailable.
 */
export async function encodeRgbaCompressedDataUrl(params: {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
  maxLongEdge?: number;
  quality?: number;
}): Promise<{
  dataUrl: string;
  bytes: Uint8Array;
  mimeType: 'image/webp' | 'image/jpeg' | 'image/png';
  width: number;
  height: number;
}> {
  const maxEdge = params.maxLongEdge ?? 1800;
  const quality = params.quality ?? 0.82;
  const qInt = Math.max(10, Math.min(100, Math.round(quality * 100)));
  const longEdge = Math.max(params.width, params.height);
  const scale = longEdge > maxEdge ? maxEdge / longEdge : 1;
  const targetW = Math.max(1, Math.round(params.width * scale));
  const targetH = Math.max(1, Math.round(params.height * scale));

  const sharpFn = await getNodeSharp();
  if (sharpFn) {
    const pipeline = sharpFn(Buffer.from(params.rgba), {
      raw: { width: params.width, height: params.height, channels: 4 },
    });
    const resized =
      targetW !== params.width || targetH !== params.height
        ? pipeline.resize({ width: targetW, height: targetH, kernel: 'lanczos3' })
        : pipeline;
    try {
      const webpBuf = await resized.webp({ quality: qInt }).toBuffer();
      const bytes = new Uint8Array(webpBuf);
      return {
        dataUrl: uint8ToBase64DataUrl(bytes, 'image/webp'),
        bytes,
        mimeType: 'image/webp',
        width: targetW,
        height: targetH,
      };
    } catch {
      try {
        const pipe2 = sharpFn(Buffer.from(params.rgba), {
          raw: { width: params.width, height: params.height, channels: 4 },
        });
        const res2 =
          targetW !== params.width || targetH !== params.height
            ? pipe2.resize({ width: targetW, height: targetH, kernel: 'lanczos3' })
            : pipe2;
        const jpgBuf = await res2.jpeg({ quality: qInt, mozjpeg: true }).toBuffer();
        const bytes = new Uint8Array(jpgBuf);
        return {
          dataUrl: uint8ToBase64DataUrl(bytes, 'image/jpeg'),
          bytes,
          mimeType: 'image/jpeg',
          width: targetW,
          height: targetH,
        };
      } catch {
        const pipe3 = sharpFn(Buffer.from(params.rgba), {
          raw: { width: params.width, height: params.height, channels: 4 },
        });
        const res3 =
          targetW !== params.width || targetH !== params.height
            ? pipe3.resize({ width: targetW, height: targetH, kernel: 'lanczos3' })
            : pipe3;
        const pngBuf = await res3.png({ compressionLevel: 6 }).toBuffer();
        const bytes = new Uint8Array(pngBuf);
        return {
          dataUrl: uint8ToBase64DataUrl(bytes, 'image/png'),
          bytes,
          mimeType: 'image/png',
          width: targetW,
          height: targetH,
        };
      }
    }
  }

  if (typeof document !== 'undefined') {
    const srcCanvas = document.createElement('canvas');
    srcCanvas.width = params.width;
    srcCanvas.height = params.height;
    const srcCtx = srcCanvas.getContext('2d');
    if (!srcCtx) throw new Error('Canvas 2D context unavailable.');
    const imgData = srcCtx.createImageData(params.width, params.height);
    imgData.data.set(params.rgba);
    srcCtx.putImageData(imgData, 0, 0);

    let outCanvas = srcCanvas;
    if (targetW !== params.width || targetH !== params.height) {
      outCanvas = document.createElement('canvas');
      outCanvas.width = targetW;
      outCanvas.height = targetH;
      const outCtx = outCanvas.getContext('2d');
      if (outCtx) {
        outCtx.drawImage(srcCanvas, 0, 0, targetW, targetH);
      }
    }

    const webpUrl = outCanvas.toDataURL('image/webp', quality);
    if (webpUrl.startsWith('data:image/webp')) {
      return {
        dataUrl: webpUrl,
        bytes: dataUrlToUint8Array(webpUrl).bytes,
        mimeType: 'image/webp',
        width: targetW,
        height: targetH,
      };
    }
    const jpegUrl = outCanvas.toDataURL('image/jpeg', quality);
    if (jpegUrl.startsWith('data:image/jpeg')) {
      return {
        dataUrl: jpegUrl,
        bytes: dataUrlToUint8Array(jpegUrl).bytes,
        mimeType: 'image/jpeg',
        width: targetW,
        height: targetH,
      };
    }
    const pngUrl = outCanvas.toDataURL('image/png');
    return {
      dataUrl: pngUrl,
      bytes: dataUrlToUint8Array(pngUrl).bytes,
      mimeType: 'image/png',
      width: targetW,
      height: targetH,
    };
  }

  throw new Error('Neither sharp (Node) nor Canvas (browser) is available to encode page-space image.');
}

/** Decodes PNG/JPEG/WEBP bytes to RGBA + upright grayscale in Node (Sharp) or Browser (Canvas). */
export async function decodeBytesToRgbaAndGray(
  bytes: Uint8Array,
  mimeType = 'image/png'
): Promise<{
  rgba: Uint8ClampedArray;
  gray: Uint8Array;
  width: number;
  height: number;
  exifOrientationDeg: number;
  qrMatches: string[];
}> {
  const sharpFn = await getNodeSharp();
  if (sharpFn) {
    let exifOrientationDeg = 0;
    try {
      const meta = await sharpFn(bytes).metadata();
      exifOrientationDeg = exifOrientationToDeg(meta.orientation);
    } catch {
      exifOrientationDeg = 0;
    }
    const { data, info } = await sharpFn(bytes)
      .rotate()
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const width = info.width;
    const height = info.height;
    const clamped = new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength);
    const qrMatches: string[] = [];
    try {
      const qr = jsQR(clamped, width, height, { inversionAttempts: 'dontInvert' });
      if (qr?.data) qrMatches.push(qr.data);
    } catch {
      // Ignore QR error
    }
    return {
      rgba: clamped,
      gray: rgbaToGrayscale(clamped, width, height),
      width,
      height,
      exifOrientationDeg,
      qrMatches,
    };
  }
  if (typeof document !== 'undefined') {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const blob = new Blob([copy.buffer], { type: mimeType });
    const objectUrl = URL.createObjectURL(blob);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('Failed to decode uploaded image.'));
        el.src = objectUrl;
      });
      const width = img.naturalWidth || img.width;
      const height = img.naturalHeight || img.height;
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('Canvas 2D context unavailable.');
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(img, 0, 0, width, height);
      const imgData = ctx.getImageData(0, 0, width, height);
      const qrMatches: string[] = [];
      try {
        const qr = jsQR(imgData.data, width, height, { inversionAttempts: 'dontInvert' });
        if (qr?.data) qrMatches.push(qr.data);
      } catch {
        // Ignore
      }
      return {
        rgba: imgData.data,
        gray: rgbaToGrayscale(imgData.data, width, height),
        width,
        height,
        exifOrientationDeg: 0,
        qrMatches,
      };
    } finally {
      URL.revokeObjectURL(objectUrl);
    }
  }
  throw new Error('Neither sharp (Node) nor Canvas (browser) is available to decode images.');
}

/** Decodes PNG/JPEG/WEBP bytes to upright single-channel grayscale in Node (Sharp) or Browser (Canvas). */
export async function decodeBytesToGrayscale(
  bytes: Uint8Array,
  mimeType = 'image/png'
): Promise<{ gray: Uint8Array; width: number; height: number; qrMatches: string[] }> {
  const decoded = await decodeBytesToRgbaAndGray(bytes, mimeType);
  return {
    gray: decoded.gray,
    width: decoded.width,
    height: decoded.height,
    qrMatches: decoded.qrMatches,
  };
}

/** Encodes a grayscale buffer into a lossless PNG data URL + bytes in Node or Browser. */
export async function encodeGrayToPngDataUrl(
  gray: Uint8Array,
  width: number,
  height: number
): Promise<{ dataUrl: string; bytes: Uint8Array }> {
  const sharpFn = await getNodeSharp();
  if (sharpFn) {
    const pngBuf = await sharpFn(Buffer.from(gray), {
      raw: { width, height, channels: 1 },
    })
      .toColorspace('b-w')
      .png({ compressionLevel: 6 })
      .toBuffer();
    const bytes = new Uint8Array(pngBuf);
    return {
      dataUrl: uint8ToBase64DataUrl(bytes, 'image/png'),
      bytes,
    };
  }
  if (typeof document !== 'undefined') {
    return encodeGrayBrowser(gray, width, height, 'image/png');
  }
  throw new Error('Neither sharp (Node) nor Canvas (browser) is available to encode PNG images.');
}

/**
 * Image preprocessing chain & coordinate-stage contract:
 *
 *   raw image -> EXIF orientation -> quad/crop -> deskew -> upscale -> OCR
 *
 * Stage fields in `PreprocessedImageResult`:
 *   - `originalWidth`, `originalHeight` (plus `rawRgba`, `rawGray`): raw decoded image dimensions
 *     after EXIF orientation.
 *   - `pageSpaceWidth`, `pageSpaceHeight`, `pageSpaceRgba`, `originalPreviewDataUrl`: canonical
 *     "page space" colour image after EXIF/quarter-turn orientation, 4-pt perspective warp or
 *     crop, and deskew (`-skewDeg`), BEFORE upscaling/illumination/sharpening/thresholding,
 *     compressed as WebP (JPEG/PNG fallback) with long edge capped at 1800 px and quality ~0.82.
 *   - `orientedRgba`: colour RGBA buffer aligned to `width` x `height` (OCR pixel grid) for color
 *     crop extraction by visual detectors before coordinates are mapped into page space.
 *   - `width`, `height`, `ocrGray`, `ocrDataUrl`, `ocrBytes`: OCR pixel space (upscaled + deskewed
 *     + shadow-normalized / sharpened / Sauvola grayscale sent to Tesseract).
 *   - `previewDataUrl`: compact grayscale OCR-stage thumbnail (distinct from `originalPreviewDataUrl`).
 *   - `ocrToPageTransform`: exact geometry converting boxes from OCR space (`width` x `height`)
 *     to canonical page space (`pageSpaceWidth` x `pageSpaceHeight`) via `mapOcrBoxToPageSpace`.
 */
export async function preprocessImageForOcr(input: {
  bytes?: Uint8Array;
  imageDataUrl?: string;
  mimeType?: string;
  strategyOverride?: PreprocessingStrategy;
  quarterTurns?: 0 | 1 | 2 | 3;
  fastPageSpaceOnly?: boolean;
}): Promise<PreprocessedImageResult> {
  const sourceDecoded = input.bytes
    ? { bytes: input.bytes, mimeType: input.mimeType || 'image/png' }
    : input.imageDataUrl
      ? dataUrlToUint8Array(input.imageDataUrl)
      : null;

  if (!sourceDecoded) {
    throw new Error('No image bytes or data URL provided to image preprocessor.');
  }

  let width = 0;
  let height = 0;
  let gray: Uint8Array;
  let rawRgba: Uint8ClampedArray | undefined;
  let orientedRgba: Uint8ClampedArray | undefined;
  let rawGrayCopy: Uint8Array | undefined;
  let qrMatches: string[] = [];

  const decoded = await decodeBytesToRgbaAndGray(sourceDecoded.bytes, sourceDecoded.mimeType);
  width = decoded.width;
  height = decoded.height;
  gray = decoded.gray;
  rawRgba = decoded.rgba;
  orientedRgba = decoded.rgba.slice();
  rawGrayCopy = decoded.gray.slice();
  qrMatches = decoded.qrMatches;

  const originalWidth = width;
  const originalHeight = height;
  const quarterTurnDeg = (input.quarterTurns ?? 0) * 90;
  const orientationAppliedDeg = (decoded.exifOrientationDeg + quarterTurnDeg) % 360;
  const appliedSteps: string[] = [];

  if (input.quarterTurns && input.quarterTurns > 0) {
    if (orientedRgba) {
      orientedRgba = rotateRgbaQuarterTurns(orientedRgba, width, height, input.quarterTurns).rgba;
    }
    const rot = rotateGrayscaleQuarterTurns(gray, width, height, input.quarterTurns);
    gray = rot.gray;
    width = rot.width;
    height = rot.height;
    appliedSteps.push(`rotate_${input.quarterTurns * 90}deg`);
  }

  const preQuality = analyzeGrayscaleQuality(gray, width, height);
  if (preQuality.isInvertedPolarity) {
    for (let i = 0; i < gray.length; i += 1) {
      gray[i] = 255 - gray[i];
    }
    appliedSteps.push('invert_dark_polarity');
  }

  // 1. Detect 4-corner quadrilateral perspective boundary first; fallback to rectangular crop
  let perspectiveCorrected = false;
  let quadCorners: [QuadPoint, QuadPoint, QuadPoint, QuadPoint] | undefined;
  const quad = detectDocumentQuad(gray, width, height);
  if (quad.detected) {
    if (orientedRgba) {
      orientedRgba = warpPerspectiveRgba(
        orientedRgba,
        width,
        height,
        quad.corners,
        quad.targetWidth,
        quad.targetHeight,
        250
      );
    }
    const warped = warpPerspectiveGrayscale(
      gray,
      width,
      height,
      quad.corners,
      quad.targetWidth,
      quad.targetHeight,
      250
    );
    gray = warped.gray;
    width = warped.width;
    height = warped.height;
    perspectiveCorrected = true;
    quadCorners = quad.corners;
    appliedSteps.push('perspective_warp_4pt');
  } else {
    const cropBox = detectDocumentCropBox(gray, width, height);
    if (cropBox.cropped) {
      if (orientedRgba) {
        orientedRgba = cropRgba(orientedRgba, width, cropBox);
      }
      const cropped = cropGrayscale(gray, width, height, cropBox);
      gray = cropped.gray;
      width = cropped.width;
      height = cropped.height;
      appliedSteps.push('document_boundary_crop');
    }
  }

  // Estimate global skew first. A rotated flat page can mimic curvature in row projections,
  // so run non-linear dewarping only when the page is already close to level.
  const preDewarpSkewDeg = estimateSkewAngle(gray, width, height);
  if (Math.abs(preDewarpSkewDeg) < 0.8) {
    const curveDewarp = dewarpCurvedTextRows(gray, width, height);
    if (curveDewarp.corrected) {
      gray = curveDewarp.gray;
      if (orientedRgba) {
        orientedRgba = dewarpRgbaRows(
          orientedRgba, width, height, curveDewarp.offsetsByTile, curveDewarp.tileWidth
        );
      }
      appliedSteps.push(`curved_text_row_dewarp_${curveDewarp.confidence.toFixed(2)}`);
    }
  }

  const rectifiedWidth = width;
  const rectifiedHeight = height;

  const qualityMetrics = analyzeGrayscaleQuality(gray, width, height);
  // Preserve border/tear/stain/polarity inspection from pre-crop sheet analysis
  qualityMetrics.darkBorderFraction = preQuality.darkBorderFraction;
  if (preQuality.isInvertedPolarity) {
    qualityMetrics.isInvertedPolarity = true;
    qualityMetrics.actionableWarnings.push(...preQuality.actionableWarnings.filter((w) => /polarity/i.test(w)));
  }
  if (preQuality.isTornOrDamaged) qualityMetrics.isTornOrDamaged = true;
  if (preQuality.isIncompleteCapture && !perspectiveCorrected) {
    qualityMetrics.isIncompleteCapture = true;
  }

  // 2. Estimate skew on rectified native grid BEFORE upscaling (supports up to ±22 degrees)
  const skewDeg = preDewarpSkewDeg;
  const deskewAppliedDeg = Math.abs(skewDeg) >= 0.5 ? -skewDeg : 0;
  const deskewFill = Math.min(250, Math.max(200, qualityMetrics.medianIntensity));
  qualityMetrics.skewAngleDeg = skewDeg;
  if (Math.abs(skewDeg) >= 4.5) {
    qualityMetrics.excessiveRotationDeg = skewDeg;
    qualityMetrics.actionableWarnings.push(
      `Excessive tilt/rotation (${skewDeg.toFixed(1)}°) detected; verify alignment after deskew.`
    );
  }
  qualityMetrics.actionableWarnings = Array.from(new Set(qualityMetrics.actionableWarnings));

  // Build canonical page space BEFORE upscaling, sharpening, shadow removal, or thresholding.
  // Page space keeps colour, applies deskew (-skewDeg), and caps long edge at 1800 px (WebP q=0.82).
  let pageSpaceRgbaFull: Uint8ClampedArray | undefined = orientedRgba
    ? deskewAppliedDeg !== 0
      ? rotateRgbaArbitrary(orientedRgba, rectifiedWidth, rectifiedHeight, deskewAppliedDeg, deskewFill)
      : orientedRgba.slice()
    : undefined;

  let pageSpaceRgba = pageSpaceRgbaFull;
  let pageSpaceWidth = rectifiedWidth;
  let pageSpaceHeight = rectifiedHeight;
  let pageSpaceDataUrl: string | undefined;
  let pageSpaceMimeType: 'image/webp' | 'image/jpeg' | 'image/png' | undefined;

  const sharpFn = await getNodeSharp();

  if (pageSpaceRgbaFull) {
    const encodedPageSpace = await encodeRgbaCompressedDataUrl({
      rgba: pageSpaceRgbaFull,
      width: rectifiedWidth,
      height: rectifiedHeight,
      maxLongEdge: input.fastPageSpaceOnly ? 1440 : 1800,
      quality: input.fastPageSpaceOnly ? 0.78 : 0.82,
    });
    pageSpaceDataUrl = encodedPageSpace.dataUrl;
    pageSpaceMimeType = encodedPageSpace.mimeType;
    pageSpaceWidth = encodedPageSpace.width;
    pageSpaceHeight = encodedPageSpace.height;

    if (pageSpaceWidth !== rectifiedWidth || pageSpaceHeight !== rectifiedHeight) {
      if (sharpFn) {
        const scaledPage = await sharpFn(Buffer.from(pageSpaceRgbaFull), {
          raw: { width: rectifiedWidth, height: rectifiedHeight, channels: 4 },
        })
          .resize({ width: pageSpaceWidth, height: pageSpaceHeight, kernel: 'lanczos3' })
          .raw()
          .toBuffer();
        pageSpaceRgba = new Uint8ClampedArray(
          scaledPage.buffer,
          scaledPage.byteOffset,
          scaledPage.byteLength
        );
      } else {
        pageSpaceRgba = resizeRgbaBilinear(
          pageSpaceRgbaFull,
          rectifiedWidth,
          rectifiedHeight,
          pageSpaceWidth,
          pageSpaceHeight
        );
      }
    }
  }

  const pageSpaceGray =
    pageSpaceRgba && pageSpaceRgba.length === pageSpaceWidth * pageSpaceHeight * 4
      ? rgbaToGrayscale(pageSpaceRgba, pageSpaceWidth, pageSpaceHeight)
      : undefined;

  if (input.fastPageSpaceOnly && pageSpaceDataUrl) {
    const strategy = selectPreprocessingStrategy(qualityMetrics, input.strategyOverride);
    const totalRotationDeg = Math.round((orientationAppliedDeg + deskewAppliedDeg) * 100) / 100;
    const fastSteps = [...appliedSteps, 'page_space_fast'];
    return {
      ocrDataUrl: pageSpaceDataUrl,
      previewDataUrl: '',
      originalPreviewDataUrl: pageSpaceDataUrl,
      rawRgba,
      pageSpaceRgba,
      pageSpaceGray,
      pageSpaceWidth,
      pageSpaceHeight,
      pageSpaceMimeType,
      rectifiedWidth,
      rectifiedHeight,
      orientationAppliedDeg,
      deskewAngleDeg: deskewAppliedDeg,
      totalRotationDeg,
      ocrToPageTransform: {
        ocrWidth: pageSpaceWidth,
        ocrHeight: pageSpaceHeight,
        pageWidth: pageSpaceWidth,
        pageHeight: pageSpaceHeight,
        rectifiedWidth,
        rectifiedHeight,
        ocrRotationDeg: deskewAppliedDeg,
        pageRotationDeg: deskewAppliedDeg,
        cropOffsetX: 0,
        cropOffsetY: 0,
      },
      rawGray: rawGrayCopy,
      width: pageSpaceWidth,
      height: pageSpaceHeight,
      originalWidth,
      originalHeight,
      strategy,
      appliedSteps: fastSteps,
      qualityMetrics,
      isLikelyBlank: qualityMetrics.isLikelyBlank,
      qrMatches,
      perspectiveCorrected,
      quadCorners,
      isPageSpaceOnly: true,
    };
  }

  // 3. Adaptive resolution scaling for OCR BEFORE sub-pixel rotation so thin strokes are never blurred first
  const maxAllowedWidth = 2600;
  const maxAllowedHeight = 3500;
  let targetWidth = width;
  let targetHeight = height;
  if (width < 1500) {
    const scaleFactor = Math.min(
      4.5,
      2200 / Math.max(1, width),
      maxAllowedWidth / Math.max(1, width),
      maxAllowedHeight / Math.max(1, height)
    );
    if (scaleFactor > 1.01) {
      targetWidth = Math.max(width, Math.round(width * scaleFactor));
      targetHeight = Math.max(height, Math.round(height * scaleFactor));
      if (targetWidth > width || targetHeight > height) {
        appliedSteps.push(`upscale_${(targetWidth / width).toFixed(1)}x`);
      }
    }
  } else if (width > maxAllowedWidth || height > maxAllowedHeight) {
    const down = Math.min(maxAllowedWidth / width, maxAllowedHeight / height);
    targetWidth = Math.max(1, Math.round(width * down));
    targetHeight = Math.max(1, Math.round(height * down));
    appliedSteps.push('cap_large_resolution');
  }

  if (targetWidth !== width || targetHeight !== height) {
    if (orientedRgba) {
      if (sharpFn) {
        const resRgba = await sharpFn(Buffer.from(orientedRgba), {
          raw: { width, height, channels: 4 },
        })
          .resize({ width: targetWidth, height: targetHeight, kernel: 'lanczos3' })
          .raw()
          .toBuffer();
        orientedRgba = new Uint8ClampedArray(resRgba.buffer, resRgba.byteOffset, resRgba.byteLength);
      } else {
        orientedRgba = resizeRgbaBilinear(orientedRgba, width, height, targetWidth, targetHeight);
      }
    }
    if (sharpFn) {
      const resized = await sharpFn(Buffer.from(gray), {
        raw: { width, height, channels: 1 },
      })
        .resize({ width: targetWidth, height: targetHeight, kernel: 'lanczos3' })
        .toColorspace('b-w')
        .raw()
        .toBuffer({ resolveWithObject: true });
      width = resized.info.width;
      height = resized.info.height;
      const ch = resized.info.channels || 1;
      if (ch === 1) {
        gray = new Uint8Array(resized.data);
      } else {
        const single = new Uint8Array(width * height);
        for (let i = 0; i < single.length; i += 1) single[i] = resized.data[i * ch];
        gray = single;
      }
    } else {
      const resized = resizeGrayscaleBilinear(gray, width, height, targetWidth, targetHeight);
      gray = resized.gray;
      width = resized.width;
      height = resized.height;
    }
  }

  // 4. Deskew tilted lines on the upscaled OCR canvas to keep thin strokes crisp
  if (deskewAppliedDeg !== 0) {
    if (orientedRgba) {
      orientedRgba = rotateRgbaArbitrary(orientedRgba, width, height, deskewAppliedDeg, deskewFill);
    }
    const deskewed = rotateGrayscaleArbitrary(gray, width, height, deskewAppliedDeg, deskewFill);
    gray = deskewed.gray;
    appliedSteps.push(`deskew_${skewDeg > 0 ? '-' : '+'}${Math.abs(skewDeg).toFixed(1)}deg`);
  }

  // 5. Flatten uneven lighting / flash falloff / fold shadows cleanly before local contrast enhancement
  if (qualityMetrics.isUnevenLighting || qualityMetrics.shadowVariance >= 9) {
    gray = normalizeShadowIllumination(gray, width, height);
    appliedSteps.push('illumination_divide');
  }

  // 6. Adaptive enhancement selection based on measured image quality
  const strategy = selectPreprocessingStrategy(qualityMetrics, input.strategyOverride);
  let ocrGray: Uint8Array;
  let previewGray: Uint8Array;

  if (strategy === 'soft_sauvola_enhanced') {
    const sharpened = applyUnsharpMask(gray, width, height, qualityMetrics.isBlurry ? 1.15 : 0.7);
    appliedSteps.push(qualityMetrics.isBlurry ? 'unsharp_deblur' : 'mild_sharpen');
    ocrGray = applySoftSauvolaNormalization(sharpened, width, height, {
      halfWin: Math.max(14, Math.min(22, Math.round(width / 115))),
      k: qualityMetrics.isLowResolution ? 0.05 : 0.065,
    });
    appliedSteps.push('soft_sauvola_shadow_removal');
    previewGray = ocrGray;
  } else if (strategy === 'deblur_contrast') {
    const deblurred = applyUnsharpMask(gray, width, height, 1.35);
    appliedSteps.push('strong_unsharp_deblur');
    ocrGray = applyPercentileContrastStretch(deblurred, 0.015, 0.96);
    appliedSteps.push('adaptive_contrast_stretch');
    previewGray = ocrGray;
  } else if (strategy === 'adaptive_otsu') {
    ocrGray = applyOtsuBinarization(gray, width, height);
    appliedSteps.push('otsu_global_binarization');
    previewGray = ocrGray;
  } else if (strategy === 'adaptive_wolf') {
    ocrGray = applyWolfBinarization(gray, width, height);
    appliedSteps.push('wolf_local_binarization');
    previewGray = ocrGray;
  } else {
    ocrGray = applyPercentileContrastStretch(gray, 0.005, 0.98);
    ocrGray = applyUnsharpMask(ocrGray, width, height, 0.45);
    appliedSteps.push('grayscale_contrast_clean', 'light_sharpen');
    previewGray = ocrGray;
  }

  // 7. Encode PNG lossless for OCR & compact OCR-stage grayscale preview JPEG (<= 1280px wide)
  let ocrDataUrl: string;
  let ocrBytes: Uint8Array;
  let previewDataUrl: string;

  const previewTargetW = Math.min(1280, width);
  const previewTargetH = Math.max(1, Math.round((height * previewTargetW) / Math.max(1, width)));

  if (sharpFn) {
    const pngBuf = await sharpFn(Buffer.from(ocrGray), {
      raw: { width, height, channels: 1 },
    })
      .toColorspace('b-w')
      .png({ compressionLevel: 6 })
      .toBuffer();
    ocrBytes = new Uint8Array(pngBuf);
    ocrDataUrl = uint8ToBase64DataUrl(ocrBytes, 'image/png');

    const prevBuf = await sharpFn(Buffer.from(previewGray), {
      raw: { width, height, channels: 1 },
    })
      .resize({ width: previewTargetW, height: previewTargetH })
      .jpeg({ quality: 86, mozjpeg: true })
      .toBuffer();
    previewDataUrl = uint8ToBase64DataUrl(new Uint8Array(prevBuf), 'image/jpeg');
  } else {
    const ocrEnc = await encodeGrayBrowser(ocrGray, width, height, 'image/png');
    ocrDataUrl = ocrEnc.dataUrl;
    ocrBytes = ocrEnc.bytes;
    const prevScaled =
      previewTargetW < width
        ? resizeGrayscaleBilinear(previewGray, width, height, previewTargetW, previewTargetH)
        : { gray: previewGray, width, height };
    const prevEnc = await encodeGrayBrowser(
      prevScaled.gray,
      prevScaled.width,
      prevScaled.height,
      'image/jpeg',
      0.86
    );
    previewDataUrl = prevEnc.dataUrl;
  }

  const totalRotationDeg = Math.round((orientationAppliedDeg + deskewAppliedDeg) * 100) / 100;
  const ocrToPageTransform: OcrToPageSpaceTransform = {
    ocrWidth: width,
    ocrHeight: height,
    pageWidth: pageSpaceWidth,
    pageHeight: pageSpaceHeight,
    rectifiedWidth,
    rectifiedHeight,
    ocrRotationDeg: deskewAppliedDeg,
    pageRotationDeg: deskewAppliedDeg,
    cropOffsetX: 0,
    cropOffsetY: 0,
  };

  return {
    ocrDataUrl,
    previewDataUrl,
    originalPreviewDataUrl: pageSpaceDataUrl,
    ocrBytes,
    ocrGray,
    rawRgba,
    orientedRgba,
    pageSpaceRgba,
    pageSpaceGray,
    pageSpaceWidth,
    pageSpaceHeight,
    pageSpaceMimeType,
    rectifiedWidth,
    rectifiedHeight,
    orientationAppliedDeg,
    deskewAngleDeg: deskewAppliedDeg,
    totalRotationDeg,
    ocrToPageTransform,
    rawGray: rawGrayCopy,
    width,
    height,
    originalWidth,
    originalHeight,
    strategy,
    appliedSteps,
    qualityMetrics,
    isLikelyBlank: qualityMetrics.isLikelyBlank,
    qrMatches,
    perspectiveCorrected,
    quadCorners,
  };
}

/**
 * Crops a rectangular visual region from an aligned RGBA (preferred for color fidelity)
 * or grayscale image buffer into a crisp PNG data URL.
 */
export async function cropImageRegionToPngDataUrl(input: {
  gray?: Uint8Array;
  rgba?: Uint8ClampedArray;
  width: number;
  height: number;
  bbox: { x: number; y: number; width: number; height: number };
  paddingPx?: number;
}): Promise<string | undefined> {
  const pad = input.paddingPx ?? 4;
  const x0 = Math.max(0, Math.floor(input.bbox.x - pad));
  const y0 = Math.max(0, Math.floor(input.bbox.y - pad));
  const x1 = Math.min(input.width, Math.ceil(input.bbox.x + input.bbox.width + pad));
  const y1 = Math.min(input.height, Math.ceil(input.bbox.y + input.bbox.height + pad));
  const cw = x1 - x0;
  const ch = y1 - y0;
  if (cw < 4 || ch < 4) return undefined;

  const sharpFn = await getNodeSharp();
  if (input.rgba && input.rgba.length === input.width * input.height * 4) {
    const cropped = cropRgba(input.rgba, input.width, { left: x0, top: y0, width: cw, height: ch });
    if (sharpFn) {
      const buf = await sharpFn(Buffer.from(cropped), {
        raw: { width: cw, height: ch, channels: 4 },
      })
        .png({ compressionLevel: 6 })
        .toBuffer();
      return uint8ToBase64DataUrl(new Uint8Array(buf), 'image/png');
    }
    if (typeof document !== 'undefined') {
      const c = document.createElement('canvas');
      c.width = cw;
      c.height = ch;
      const ctx = c.getContext('2d');
      if (!ctx) return undefined;
      const imgData = ctx.createImageData(cw, ch);
      imgData.data.set(cropped);
      ctx.putImageData(imgData, 0, 0);
      return c.toDataURL('image/png');
    }
    return undefined;
  }

  if (input.gray && input.gray.length === input.width * input.height) {
    const cropped = cropGrayscale(input.gray, input.width, input.height, {
      left: x0,
      top: y0,
      width: cw,
      height: ch,
    });
    const enc = await encodeGrayToPngDataUrl(cropped.gray, cw, ch);
    return enc.dataUrl;
  }
  return undefined;
}

/**
 * Detects non-table geometric horizontal rules, double rules, and vertical column dividers
 * from a binary/clean grayscale page so visual separators are faithfully preserved.
 */
export function detectGeometricRulesAndBorders(
  gray: Uint8Array,
  width: number,
  height: number,
  excludeBboxes: Array<{ x: number; y: number; width: number; height: number }> = []
): PageShapeElement[] {
  if (width < 120 || height < 120 || gray.length < width * height) return [];
  const shapes: PageShapeElement[] = [];
  const darkThresh = 148;
  const marginX = Math.max(8, Math.round(width * 0.02));
  const marginY = Math.max(8, Math.round(height * 0.015));

  const overlapsExcluded = (bx: number, by: number, bw: number, bh: number): boolean => {
    for (const ex of excludeBboxes) {
      const ox = Math.min(bx + bw, ex.x + ex.width + 6) - Math.max(bx, ex.x - 6);
      const oy = Math.min(by + bh, ex.y + ex.height + 6) - Math.max(by, ex.y - 6);
      if (ox > 0 && oy > 0) return true;
    }
    return false;
  };

  // Horizontal rules (single or twin divider lines spanning >= 18% of width, 1..9px thick)
  const minHRun = Math.max(80, Math.round(width * 0.18));
  const rawHRuns: Array<{ x: number; y: number; w: number; h: number }> = [];
  for (let y = marginY; y < height - marginY; y += 1) {
    let runStart = -1;
    const rowOff = y * width;
    for (let x = marginX; x < width - marginX; x += 1) {
      const isDark = gray[rowOff + x] < darkThresh;
      if (isDark) {
        if (runStart < 0) runStart = x;
      } else if (runStart >= 0) {
        const len = x - runStart;
        if (len >= minHRun) {
          rawHRuns.push({ x: runStart, y, w: len, h: 1 });
        }
        runStart = -1;
      }
    }
    if (runStart >= 0) {
      const len = width - marginX - runStart;
      if (len >= minHRun) rawHRuns.push({ x: runStart, y, w: len, h: 1 });
    }
  }

  // Merge adjacent scanlines into clean horizontal rules
  const mergedH: Array<{ x: number; y: number; w: number; h: number }> = [];
  for (const r of rawHRuns) {
    const prev = mergedH[mergedH.length - 1];
    if (
      prev &&
      r.y - (prev.y + prev.h) <= 2 &&
      Math.min(prev.x + prev.w, r.x + r.w) - Math.max(prev.x, r.x) > Math.min(prev.w, r.w) * 0.7
    ) {
      const nx0 = Math.min(prev.x, r.x);
      const nx1 = Math.max(prev.x + prev.w, r.x + r.w);
      prev.x = nx0;
      prev.w = nx1 - nx0;
      prev.h = r.y - prev.y + 1;
    } else {
      mergedH.push({ ...r });
    }
  }

  // Filter out thick filled bars (> 10px) & table overlaps, and merge close pairs into double_rule
  const validH = mergedH.filter((r) => r.h <= 10 && !overlapsExcluded(r.x, r.y, r.w, r.h));
  for (let i = 0; i < validH.length; i += 1) {
    const cur = validH[i];
    const nxt = validH[i + 1];
    if (
      nxt &&
      nxt.y - (cur.y + cur.h) >= 2 &&
      nxt.y - (cur.y + cur.h) <= 14 &&
      Math.abs(cur.x - nxt.x) < 25 &&
      Math.abs(cur.w - nxt.w) < 40
    ) {
      shapes.push({
        id: `shape-drule-${shapes.length + 1}`,
        kind: 'double_rule',
        bbox: {
          x: Math.min(cur.x, nxt.x),
          y: cur.y,
          width: Math.max(cur.w, nxt.w),
          height: nxt.y + nxt.h - cur.y,
        },
        strokeWidth: Math.max(1, Math.min(3, cur.h)),
      });
      i += 1;
    } else {
      shapes.push({
        id: `shape-hline-${shapes.length + 1}`,
        kind: 'hline',
        bbox: { x: cur.x, y: cur.y, width: cur.w, height: Math.max(1, cur.h) },
        strokeWidth: Math.max(1, Math.min(4, cur.h)),
      });
    }
  }

  // Vertical column / margin rules spanning >= 16% of page height
  const minVRun = Math.max(90, Math.round(height * 0.16));
  const rawVRuns: Array<{ x: number; y: number; w: number; h: number }> = [];
  for (let x = marginX; x < width - marginX; x += 2) {
    let runStart = -1;
    for (let y = marginY; y < height - marginY; y += 1) {
      const isDark = gray[y * width + x] < darkThresh;
      if (isDark) {
        if (runStart < 0) runStart = y;
      } else if (runStart >= 0) {
        const len = y - runStart;
        if (len >= minVRun) rawVRuns.push({ x, y: runStart, w: 2, h: len });
        runStart = -1;
      }
    }
    if (runStart >= 0) {
      const len = height - marginY - runStart;
      if (len >= minVRun) rawVRuns.push({ x, y: runStart, w: 2, h: len });
    }
  }
  const mergedV: Array<{ x: number; y: number; w: number; h: number }> = [];
  for (const r of rawVRuns) {
    const prev = mergedV[mergedV.length - 1];
    if (
      prev &&
      r.x - (prev.x + prev.w) <= 3 &&
      Math.min(prev.y + prev.h, r.y + r.h) - Math.max(prev.y, r.y) > Math.min(prev.h, r.h) * 0.75
    ) {
      const ny0 = Math.min(prev.y, r.y);
      const ny1 = Math.max(prev.y + prev.h, r.y + r.h);
      prev.w = r.x - prev.x + r.w;
      prev.y = ny0;
      prev.h = ny1 - ny0;
    } else {
      mergedV.push({ ...r });
    }
  }
  for (const v of mergedV) {
    if (v.w <= 10 && !overlapsExcluded(v.x, v.y, v.w, v.h)) {
      shapes.push({
        id: `shape-vline-${shapes.length + 1}`,
        kind: 'vline',
        bbox: { x: v.x, y: v.y, width: Math.max(1, v.w), height: v.h },
        strokeWidth: Math.max(1, Math.min(4, v.w)),
      });
    }
  }

  return shapes.slice(0, 40);
}
