import { createHash } from 'node:crypto';
import { createCanvas, type Canvas } from '@napi-rs/canvas';
import type { BoundingBox, DocumentVisualAsset } from '../contracts/index.ts';
import type { PdfSpatialPage } from './pdf-spatial.types.ts';
import type { PdfSpatialPageSource } from './pdf-spatial-page.ts';
import type { OcrSpatialPageResult } from '../../types/pdf-document.types.ts';

export const PDF_VISUAL_CAPTURE_LIMITS = Object.freeze({
  MAX_RENDER_DIMENSION: 2_400,
  MAX_RENDER_PIXELS: 4_000_000,
  MAX_ASSETS_PER_PAGE: 128,
  MAX_ASSETS_PER_DOCUMENT: 2_000,
  MAX_VECTOR_OPERATIONS_PER_PAGE: 100_000,
  MAX_ASSET_BYTES: 8 * 1024 * 1024,
  MAX_DOCUMENT_OUTPUT_BYTES: 64 * 1024 * 1024,
});

export class PdfVisualCaptureError extends Error {
  constructor(readonly code: 'RENDER_UNAVAILABLE' | 'RENDER_FAILED' | 'VISUAL_LIMIT' | 'CANCELLED') {
    super(`A captura visual do PDF falhou: ${code}.`);
    this.name = 'PdfVisualCaptureError';
  }
}

export interface CapturedPdfVisualAsset {
  readonly asset: DocumentVisualAsset;
  readonly bytes: Buffer;
}

export interface PdfVisualPageCaptureOptions {
  readonly sourceDocumentId: string;
  readonly documentChecksumSha256: string;
  readonly processingVersion: string;
  readonly maxAssetsPerPage?: number;
  readonly maxAssetBytes?: number;
  readonly maxDocumentOutputBytes?: number;
  readonly recognizeSpatialOcr?: (input: {
    readonly pageNumber: number; readonly width: number; readonly height: number; readonly contentBuffer: Buffer;
  }, signal: AbortSignal) => Promise<OcrSpatialPageResult>;
  readonly onAsset: (captured: CapturedPdfVisualAsset) => Promise<void>;
}

export interface PdfVisualPageCaptureResult {
  readonly assets: readonly DocumentVisualAsset[];
  readonly ocrTextItems: readonly import('./pdf-spatial.types.ts').PdfSpatialTextItem[];
}

function finiteBox(box: BoundingBox): BoundingBox | null {
  const x = Math.max(0, Math.min(1, box.x));
  const y = Math.max(0, Math.min(1, box.y));
  const right = Math.max(0, Math.min(1, box.x + box.width));
  const bottom = Math.max(0, Math.min(1, box.y + box.height));
  if (![x, y, right, bottom].every(Number.isFinite) || right <= x || bottom <= y) return null;
  return { x, y, width: right - x, height: bottom - y };
}

function normalizedCanvasBounds(values: ArrayLike<number>, offset: number): BoundingBox | null {
  const xs = [values[offset], values[offset + 2], values[offset + 4]];
  const ys = [values[offset + 1], values[offset + 3], values[offset + 5]];
  if (![...xs, ...ys].every(Number.isFinite)) return null;
  return finiteBox({ x: Math.min(...xs), y: Math.min(...ys),
    width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) });
}

function isBBoxReader(value: unknown): value is {
  length: number; isEmpty(index: number): boolean; minX(index: number): number; minY(index: number): number;
  maxX(index: number): number; maxY(index: number): number;
} {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return Number.isSafeInteger(candidate.length) && ['isEmpty', 'minX', 'minY', 'maxX', 'maxY']
    .every(key => typeof candidate[key] === 'function');
}

type PdfOperatorList = Awaited<ReturnType<NonNullable<PdfSpatialPageSource['getOperatorList']>>>;

async function vectorBounds(page: PdfSpatialPageSource, operators: PdfOperatorList, width: number, height: number): Promise<BoundingBox | null> {
  if (!isBBoxReader(page.recordedBBoxes)) return null;
  const { OPS } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const vectorOps = new Set<number>([
    OPS.stroke, OPS.closeStroke, OPS.fill, OPS.eoFill, OPS.fillStroke, OPS.eoFillStroke,
    OPS.closeFillStroke, OPS.closeEOFillStroke, OPS.shadingFill, OPS.constructPath,
  ].filter(Number.isSafeInteger));
  const reader = page.recordedBBoxes;
  const count = Math.min(reader.length, operators.fnArray.length);
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity;
  for (let index = 0; index < count; index++) {
    if (!vectorOps.has(operators.fnArray[index]) || reader.isEmpty(index)) continue;
    const x1 = reader.minX(index), y1 = reader.minY(index), x2 = reader.maxX(index), y2 = reader.maxY(index);
    if (![x1, y1, x2, y2].every(Number.isFinite) || x2 <= x1 || y2 <= y1) continue;
    left = Math.min(left, x1 / width);
    top = Math.min(top, y1 / height);
    right = Math.max(right, x2 / width);
    bottom = Math.max(bottom, y2 / height);
  }
  if (!Number.isFinite(left)) return null;
  return finiteBox({ x: left, y: top, width: right - left, height: bottom - top });
}

function renderScale(width: number, height: number): number {
  return Math.min(1,
    PDF_VISUAL_CAPTURE_LIMITS.MAX_RENDER_DIMENSION / Math.max(width, height),
    Math.sqrt(PDF_VISUAL_CAPTURE_LIMITS.MAX_RENDER_PIXELS / (width * height)));
}

function inversePoint(transform: readonly number[], x: number, y: number): readonly [number, number] {
  const [a, b, c, d, e, f] = transform;
  const determinant = a * d - b * c;
  if (!Number.isFinite(determinant) || Math.abs(determinant) < 1e-12) {
    throw new PdfVisualCaptureError('RENDER_FAILED');
  }
  const dx = x - e, dy = y - f;
  return [(d * dx - c * dy) / determinant, (-b * dx + a * dy) / determinant];
}

function ocrItems(result: OcrSpatialPageResult, spatial: PdfSpatialPage, scale: number, firstIndex: number) {
  return result.words.map((word, index) => {
    const width = word.boundingBox.width * spatial.viewport.width;
    const height = word.boundingBox.height * spatial.viewport.height;
    const x = word.boundingBox.x * spatial.viewport.width;
    const y = word.boundingBox.y * spatial.viewport.height;
    const p0 = inversePoint(spatial.viewport.transform, x, y);
    const px = inversePoint(spatial.viewport.transform, x + width, y);
    const py = inversePoint(spatial.viewport.transform, x, y + height);
    const itemWidth = width / scale, itemHeight = height / scale;
    return {
      pageNumber: result.pageNumber, sourceIndex: firstIndex + index, text: word.text, source: 'OCR' as const,
      confidence: word.confidence, direction: 'ltr' as const, hasEOL: false, fontName: 'OCR',
      width: itemWidth, height: itemHeight,
      transform: [((px[0] - p0[0]) / itemWidth), ((px[1] - p0[1]) / itemWidth),
        ((py[0] - p0[0]) / itemHeight), ((py[1] - p0[1]) / itemHeight), p0[0], p0[1]] as const,
      origin: p0,
    };
  });
}

function cropCanvas(source: Canvas, box: BoundingBox) {
  const left = Math.max(0, Math.floor(box.x * source.width));
  const top = Math.max(0, Math.floor(box.y * source.height));
  const right = Math.min(source.width, Math.ceil((box.x + box.width) * source.width));
  const bottom = Math.min(source.height, Math.ceil((box.y + box.height) * source.height));
  const width = right - left, height = bottom - top;
  if (width < 1 || height < 1 || width * height > PDF_VISUAL_CAPTURE_LIMITS.MAX_RENDER_PIXELS) {
    throw new PdfVisualCaptureError('VISUAL_LIMIT');
  }
  const output = createCanvas(width, height);
  const context = output.getContext('2d');
  context.drawImage(source as never, left, top, width, height, 0, 0, width, height);
  return { canvas: output, width, height, left, top };
}

/** Captura imagens e a extensão vetorial por página, na mesma tarefa PDF.js da captura espacial. */
export class PdfVisualPageCapture {
  private documentOutputBytes = 0;
  private documentAssetCount = 0;

  constructor(private readonly options: PdfVisualPageCaptureOptions) {}

  async capturePage(page: PdfSpatialPageSource, spatial: PdfSpatialPage, signal: AbortSignal): Promise<PdfVisualPageCaptureResult> {
    if (typeof page.render !== 'function') throw new PdfVisualCaptureError('RENDER_UNAVAILABLE');
    if (signal.aborted) throw new PdfVisualCaptureError('CANCELLED');
    const scale = renderScale(spatial.viewport.width, spatial.viewport.height);
    const viewport = page.getViewport({ scale });
    const width = Math.max(1, Math.ceil(viewport.width));
    const height = Math.max(1, Math.ceil(viewport.height));
    if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
        width > PDF_VISUAL_CAPTURE_LIMITS.MAX_RENDER_DIMENSION ||
        height > PDF_VISUAL_CAPTURE_LIMITS.MAX_RENDER_DIMENSION || width * height > PDF_VISUAL_CAPTURE_LIMITS.MAX_RENDER_PIXELS) {
      throw new PdfVisualCaptureError('VISUAL_LIMIT');
    }
    const canvas = createCanvas(width, height);
    try {
    const operators = page.getOperatorList ? await page.getOperatorList({ intent: 'display' }) : undefined;
    if (operators && operators.fnArray.length > PDF_VISUAL_CAPTURE_LIMITS.MAX_VECTOR_OPERATIONS_PER_PAGE) {
      canvas.width = 0; canvas.height = 0;
      throw new PdfVisualCaptureError('VISUAL_LIMIT');
    }
    const task = page.render({
      canvas: canvas as never,
      canvasContext: canvas.getContext('2d') as never,
      viewport: viewport as never,
      recordImages: true,
      recordOperations: true,
    });
    const cancel = () => task.cancel();
    signal.addEventListener('abort', cancel, { once: true });
    try {
      await task.promise;
    } catch (error) {
      if (signal.aborted) throw new PdfVisualCaptureError('CANCELLED');
      throw new PdfVisualCaptureError('RENDER_FAILED');
    } finally {
      signal.removeEventListener('abort', cancel);
    }

    const ocrTextItems: import('./pdf-spatial.types.ts').PdfSpatialTextItem[] = [];
    const digitalChars = spatial.textItems.filter(item => item.source === 'PDF_TEXT' && /\S/u.test(item.text))
      .reduce((count, item) => count + item.text.length, 0);
    if (this.options.recognizeSpatialOcr && digitalChars === 0) {
      const result = await this.options.recognizeSpatialOcr({
        pageNumber: spatial.pageNumber, width, height, contentBuffer: canvas.toBuffer('image/png'),
      }, signal);
      if (result.pageNumber !== spatial.pageNumber || result.width !== width || result.height !== height) {
        throw new PdfVisualCaptureError('RENDER_FAILED');
      }
      ocrTextItems.push(...ocrItems(result, spatial, scale, spatial.textItems.length));
    }

    const candidates: { box: BoundingBox; type: 'IMAGE' | 'UNKNOWN' }[] = [];
    const imageCoordinates = page.imageCoordinates;
    if (ArrayBuffer.isView(imageCoordinates) && 'length' in imageCoordinates &&
        typeof imageCoordinates.length === 'number' && imageCoordinates.length % 6 === 0) {
      const coordinates = imageCoordinates as unknown as ArrayLike<number>;
      for (let offset = 0; offset < coordinates.length; offset += 6) {
        const box = normalizedCanvasBounds(coordinates, offset);
        if (box) candidates.push({ box, type: 'IMAGE' });
      }
    }
    const vector = operators ? await vectorBounds(page, operators, width, height) : null;
    if (vector) candidates.push({ box: vector, type: 'UNKNOWN' });
    if (candidates.length === 0 && digitalChars < 10) {
      candidates.push({ box: { x: 0, y: 0, width: 1, height: 1 }, type: 'UNKNOWN' });
    }
    const pageAssetLimit = Math.min(this.options.maxAssetsPerPage ?? PDF_VISUAL_CAPTURE_LIMITS.MAX_ASSETS_PER_PAGE,
      PDF_VISUAL_CAPTURE_LIMITS.MAX_ASSETS_PER_PAGE);
    if (!Number.isSafeInteger(pageAssetLimit) || pageAssetLimit < 1 || candidates.length > pageAssetLimit ||
        this.documentAssetCount + candidates.length > PDF_VISUAL_CAPTURE_LIMITS.MAX_ASSETS_PER_DOCUMENT) {
      throw new PdfVisualCaptureError('VISUAL_LIMIT');
    }

    const captured: DocumentVisualAsset[] = [];
    for (const [index, candidate] of candidates.entries()) {
      if (signal.aborted) throw new PdfVisualCaptureError('CANCELLED');
      const cropped = cropCanvas(canvas, candidate.box);
      try {
      const bytes = cropped.canvas.toBuffer('image/png');
      const maxAssetBytes = Math.min(this.options.maxAssetBytes ?? PDF_VISUAL_CAPTURE_LIMITS.MAX_ASSET_BYTES,
        PDF_VISUAL_CAPTURE_LIMITS.MAX_ASSET_BYTES);
      const maxOutputBytes = Math.min(this.options.maxDocumentOutputBytes ?? PDF_VISUAL_CAPTURE_LIMITS.MAX_DOCUMENT_OUTPUT_BYTES,
        PDF_VISUAL_CAPTURE_LIMITS.MAX_DOCUMENT_OUTPUT_BYTES);
      if (!bytes.length || bytes.length > maxAssetBytes || this.documentOutputBytes + bytes.length > maxOutputBytes) {
        throw new PdfVisualCaptureError('VISUAL_LIMIT');
      }
      this.documentOutputBytes += bytes.length;
      const checksumSha256 = createHash('sha256').update(bytes).digest('hex');
      const pageNumber = spatial.pageNumber;
      const regionId = `visual-p${pageNumber}-${index + 1}-${checksumSha256.slice(0, 12)}`;
      const id = `asset-${createHash('sha256').update(`${this.options.sourceDocumentId}:${regionId}`).digest('hex').slice(0, 32)}`;
      const asset: DocumentVisualAsset = {
        id,
        source: { sourceDocumentId: this.options.sourceDocumentId, pageNumber, regionId, boundingBox: candidate.box },
        sourceToAssetTransform: [
          spatial.viewport.transform[0] * scale, spatial.viewport.transform[1] * scale,
          spatial.viewport.transform[2] * scale, spatial.viewport.transform[3] * scale,
          spatial.viewport.transform[4] * scale - cropped.left,
          spatial.viewport.transform[5] * scale - cropped.top,
        ],
        type: candidate.type,
        extractionMethod: candidate.box.width * candidate.box.height >= 0.98 ? 'FULL_PAGE_RENDER' : 'REGION_RENDER',
        mimeType: 'image/png', width: cropped.width, height: cropped.height, sizeBytes: bytes.length,
        checksumSha256, caption: null, textRepresentation: null,
      };
      await this.options.onAsset({ asset, bytes });
      captured.push(asset);
      this.documentAssetCount++;
      } finally {
      cropped.canvas.width = 0;
      cropped.canvas.height = 0;
      }
    }
    return { assets: captured, ocrTextItems };
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  }

  get outputBytes(): number { return this.documentOutputBytes; }
}
