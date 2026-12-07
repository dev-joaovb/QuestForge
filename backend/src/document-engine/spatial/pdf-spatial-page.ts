import type { PDFPageProxy, getTextContentParameters } from 'pdfjs-dist/types/src/display/api';

import type { DocumentAffineTransform } from '../contracts/index.ts';
import {
  PdfSpatialCaptureError,
  type PdfSpatialCaptureErrorCode,
  type PdfSpatialFontStyle,
  type PdfSpatialPage,
  type PdfSpatialTextItem,
} from './pdf-spatial.types.ts';

export type PdfSpatialPageSource = Pick<PDFPageProxy, 'pageNumber' | 'view' | 'rotate' | 'userUnit' | 'cleanup'> & {
  getViewport(options: { scale: number }): Pick<
    ReturnType<PDFPageProxy['getViewport']>,
    'width' | 'height' | 'transform'
  >;
  streamTextContent(options: getTextContentParameters): ReadableStream<unknown>;
  render?: PDFPageProxy['render'];
  getOperatorList?: PDFPageProxy['getOperatorList'];
  readonly imageCoordinates?: unknown;
  readonly recordedBBoxes?: unknown;
};

export interface PdfSpatialBudget {
  addRecords(count: number): void;
  addCharacters(count: number): void;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isPositive(value: unknown): value is number {
  return isFiniteNumber(value) && value > 0;
}

function readTransform(value: unknown, code: PdfSpatialCaptureErrorCode): DocumentAffineTransform {
  if (!Array.isArray(value) || value.length !== 6) {
    throw new PdfSpatialCaptureError(code);
  }
  const [a, b, c, d, e, f]: unknown[] = value;
  if (!isFiniteNumber(a) || !isFiniteNumber(b) || !isFiniteNumber(c) ||
      !isFiniteNumber(d) || !isFiniteNumber(e) || !isFiniteNumber(f)) {
    throw new PdfSpatialCaptureError(code);
  }
  return [a, b, c, d, e, f];
}

export function capturePageGeometry(
  page: PdfSpatialPageSource,
  requestedPage: number,
): Omit<PdfSpatialPage, 'textItems' | 'fontStyles'> {
  const { pageNumber, view, rotate: rotation, userUnit } = page;
  if (
    pageNumber !== requestedPage || !Array.isArray(view) || view.length !== 4 ||
    !isPositive(userUnit) ||
    (rotation !== 0 && rotation !== 90 && rotation !== 180 && rotation !== 270)
  ) {
    throw new PdfSpatialCaptureError('INVALID_PAGE_GEOMETRY');
  }

  const [xMin, yMin, xMax, yMax] = view;
  if (!isFiniteNumber(xMin) || !isFiniteNumber(yMin) || !isFiniteNumber(xMax) || !isFiniteNumber(yMax)) {
    throw new PdfSpatialCaptureError('INVALID_PAGE_GEOMETRY');
  }
  const width = xMax - xMin;
  const height = yMax - yMin;
  const physicalWidth = width * userUnit;
  const physicalHeight = height * userUnit;
  if (!isPositive(width) || !isPositive(height) || !isPositive(physicalWidth) || !isPositive(physicalHeight)) {
    throw new PdfSpatialCaptureError('INVALID_PAGE_GEOMETRY');
  }

  const viewport = page.getViewport({ scale: 1 });
  if (!viewport || !isPositive(viewport.width) || !isPositive(viewport.height)) {
    throw new PdfSpatialCaptureError('INVALID_PAGE_GEOMETRY');
  }

  return {
    pageNumber,
    rotation,
    userSpace: { unit: 'PDF_USER_UNIT', bounds: [xMin, yMin, xMax, yMax], width, height, userUnit },
    physicalDimensions: { unit: 'PDF_POINT', width: physicalWidth, height: physicalHeight },
    viewport: {
      unit: 'PDFJS_VIEWPORT_UNIT',
      scale: 1,
      width: viewport.width,
      height: viewport.height,
      transform: readTransform(viewport.transform, 'INVALID_PAGE_GEOMETRY'),
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function captureTextItem(
  input: unknown,
  pageNumber: number,
  sourceIndex: number,
  budget: PdfSpatialBudget,
): PdfSpatialTextItem | undefined {
  if (!isRecord(input)) {
    throw new PdfSpatialCaptureError('INVALID_TEXT_CONTENT');
  }
  const { str, dir, width, height, hasEOL, fontName, transform, type } = input;
  if (!('str' in input) &&
      (type === 'beginMarkedContent' || type === 'beginMarkedContentProps' || type === 'endMarkedContent')) {
    return undefined;
  }
  if (typeof str !== 'string' || (dir !== 'ltr' && dir !== 'rtl' && dir !== 'ttb') ||
      !isFiniteNumber(width) || width < 0 || !isFiniteNumber(height) || height < 0 ||
      typeof hasEOL !== 'boolean' || typeof fontName !== 'string') {
    throw new PdfSpatialCaptureError('INVALID_TEXT_CONTENT');
  }

  budget.addCharacters(str.length + fontName.length);
  const matrix = readTransform(transform, 'INVALID_TEXT_CONTENT');
  return {
    pageNumber,
    sourceIndex,
    text: str,
    source: 'PDF_TEXT',
    direction: dir,
    hasEOL,
    fontName,
    width,
    height,
    transform: matrix,
    origin: [matrix[4], matrix[5]],
  };
}

function fontMetric(value: unknown): number | null {
  // O PDF.js pode emitir NaN quando a fonte não informa a métrica.
  if (value === undefined || (typeof value === 'number' && Number.isNaN(value))) {
    return null;
  }
  if (!isFiniteNumber(value)) {
    throw new PdfSpatialCaptureError('INVALID_TEXT_CONTENT');
  }
  return value;
}

export function captureTextChunk(
  input: unknown,
  pageNumber: number,
  sourceIndex: number,
  textItems: PdfSpatialTextItem[],
  fontStyles: Map<string, PdfSpatialFontStyle>,
  budget: PdfSpatialBudget,
): number {
  if (!isRecord(input) || !Array.isArray(input.items) || !isRecord(input.styles)) {
    throw new PdfSpatialCaptureError('INVALID_TEXT_CONTENT');
  }

  budget.addRecords(input.items.length);
  for (const item of input.items) {
    const captured = captureTextItem(item, pageNumber, sourceIndex++, budget);
    if (captured) {
      textItems.push(captured);
    }
  }

  for (const fontName in input.styles) {
    if (!Object.hasOwn(input.styles, fontName)) {
      continue;
    }
    budget.addRecords(1);
    const style = input.styles[fontName];
    if (!isRecord(style) || typeof style.fontFamily !== 'string' || typeof style.vertical !== 'boolean') {
      throw new PdfSpatialCaptureError('INVALID_TEXT_CONTENT');
    }
    budget.addCharacters(fontName.length + style.fontFamily.length);
    fontStyles.set(fontName, {
      fontName,
      fontFamily: style.fontFamily,
      vertical: style.vertical,
      ascent: fontMetric(style.ascent),
      descent: fontMetric(style.descent),
    });
  }
  return sourceIndex;
}
