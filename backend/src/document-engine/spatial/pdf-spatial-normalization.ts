import type { BoundingBox, DocumentAffineTransform, DocumentDimensions, DocumentPageGeometry } from '../contracts/index.ts';
import { documentPageGeometrySchema } from '../validators/document-geometry.schema.ts';
import { DOCUMENT_VALIDATION_LIMITS as LIMITS } from '../validators/document-validation-limits.ts';
import { MAX_PDF_SPATIAL_RECORDS } from './pdf-spatial-limits.ts';
import {
  PdfSpatialNormalizationError,
  type NormalizedPdfSpatialDocument,
  type NormalizedPdfSpatialPage,
  type NormalizedPdfTextBounds,
  type NormalizedPdfTextItem,
  type SpatialPoint,
} from './pdf-spatial-normalization.types.ts';
import type { PdfSpatialDocument, PdfSpatialFontStyle, PdfSpatialPage, PdfSpatialTextItem } from './pdf-spatial.types.ts';
import { composeAffine, determinant, finitePoint, isFiniteAffine, transformPoint, transformVector, unitVector } from './spatial-affine.ts';
import { getTextVisibility } from './spatial-visibility.ts';

// Ordem dos vértices da origem PDF: inferior esquerdo, inferior direito,
// superior direito e superior esquerdo.
const normalizedCorners = {
  0: [[0, 1], [1, 1], [1, 0], [0, 0]],
  90: [[0, 0], [0, 1], [1, 1], [1, 0]],
  180: [[1, 0], [0, 0], [0, 1], [1, 1]],
  270: [[1, 1], [1, 0], [0, 0], [0, 1]],
} as const;

type PageGeometry = Pick<NormalizedPdfSpatialPage, 'geometry' | 'pdfUserToNormalizedTransform'>;

function positive(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function matchingDimension(actual: number, expected: number): boolean {
  return positive(actual) && positive(expected) &&
    Math.abs(actual - expected) / Math.max(actual, expected) <= LIMITS.GEOMETRY_EPSILON;
}

function normalizePageGeometry(page: PdfSpatialPage): PageGeometry {
  const { userSpace, physicalDimensions, viewport, rotation } = page;
  if (
    (rotation !== 0 && rotation !== 90 && rotation !== 180 && rotation !== 270) ||
    !userSpace || !physicalDimensions || !viewport ||
    userSpace.unit !== 'PDF_USER_UNIT' || physicalDimensions.unit !== 'PDF_POINT' ||
    viewport.unit !== 'PDFJS_VIEWPORT_UNIT' || viewport.scale !== 1 ||
    !Array.isArray(userSpace.bounds) || userSpace.bounds.length !== 4 ||
    !positive(userSpace.userUnit) || !isFiniteAffine(viewport.transform)
  ) {
    throw new PdfSpatialNormalizationError('INVALID_PAGE_GEOMETRY');
  }
  const [minX, minY, maxX, maxY] = userSpace.bounds;
  const { userUnit } = userSpace;
  const width = maxX - minX;
  const height = maxY - minY;
  const swapAxes = rotation === 90 || rotation === 270;
  if (
    !matchingDimension(userSpace.width, width) || !matchingDimension(userSpace.height, height) ||
    !matchingDimension(physicalDimensions.width, width * userUnit) ||
    !matchingDimension(physicalDimensions.height, height * userUnit) ||
    !matchingDimension(viewport.width, swapAxes ? physicalDimensions.height : physicalDimensions.width) ||
    !matchingDimension(viewport.height, swapAxes ? physicalDimensions.width : physicalDimensions.height)
  ) {
    throw new PdfSpatialNormalizationError('INVALID_PAGE_GEOMETRY');
  }

  // O viewport já incorpora UserUnit, rotação, translação e inversão de Y.
  const pdfUserToNormalizedTransform = composeAffine(
    [1 / viewport.width, 0, 0, 1 / viewport.height, 0, 0],
    viewport.transform,
  );
  const [a, b, c, d, e, f] = pdfUserToNormalizedTransform;
  const geometry: DocumentPageGeometry = {
    originalDimensions: { ...physicalDimensions },
    orientedDimensions: { unit: 'PDF_POINT', width: viewport.width, height: viewport.height },
    rotation,
    // A entrada do contrato já está em pontos físicos. Só os termos
    // lineares mudam ao converter esses pontos de volta para unidades PDF.
    sourceToNormalizedTransform: [a / userUnit, b / userUnit, c / userUnit, d / userUnit, e, f],
  };
  if (!documentPageGeometrySchema.safeParse(geometry).success) {
    throw new PdfSpatialNormalizationError('INVALID_PAGE_GEOMETRY');
  }

  const corners = [
    { x: minX, y: minY }, { x: maxX, y: minY },
    { x: maxX, y: maxY }, { x: minX, y: maxY },
  ];
  corners.forEach((corner, index) => {
    const [x, y] = normalizedCorners[rotation][index];
    const raw = transformPoint(pdfUserToNormalizedTransform, corner);
    const physical = transformPoint(geometry.sourceToNormalizedTransform, {
      x: corner.x * userUnit,
      y: corner.y * userUnit,
    });
    if ([raw, physical].some(point =>
      Math.abs(point.x - x) > LIMITS.GEOMETRY_EPSILON ||
      Math.abs(point.y - y) > LIMITS.GEOMETRY_EPSILON)) {
      throw new PdfSpatialNormalizationError('INVALID_PAGE_GEOMETRY');
    }
  });
  return { geometry, pdfUserToNormalizedTransform };
}

function add(first: SpatialPoint, second: SpatialPoint): SpatialPoint {
  return finitePoint(first.x + second.x, first.y + second.y);
}

function along(axis: SpatialPoint, length: number): SpatialPoint {
  return finitePoint(axis.x * length, axis.y * length);
}

function normalizeTextItem(
  item: PdfSpatialTextItem,
  fontStyle: PdfSpatialFontStyle | null,
  rawToNormalized: DocumentAffineTransform,
  viewport: DocumentAffineTransform,
): NormalizedPdfTextItem {
  const [a, b, c, d, x, y] = item.transform;
  const position = transformPoint(rawToNormalized, { x, y });
  const horizontalAxis = unitVector({ x: a, y: b });
  const verticalAxis = unitVector({ x: c, y: d });
  const vertical = item.direction === 'ttb' || fontStyle?.vertical === true;
  const advanceAxis = vertical
    ? verticalAxis && { x: -verticalAxis.x, y: -verticalAxis.y }
    : horizontalAxis;
  const viewportDirection = advanceAxis && unitVector(transformVector(viewport, advanceAxis));
  const orientation = viewportDirection && {
    viewportAngle: Math.atan2(viewportDirection.y, viewportDirection.x),
  };
  // O PDF.js já fornece o avanço horizontal em unidades escaladas do PDF.
  // Só a direção da coluna [a,b] é usada para orientar esse comprimento.
  const advance = !vertical && horizontalAxis && item.width > 0
    ? transformVector(rawToNormalized, along(horizontalAxis, item.width))
    : null;
  const endpoint = advance && add(position, advance);
  const baseline = endpoint && (endpoint.x !== position.x || endpoint.y !== position.y)
    ? { start: position, end: endpoint }
    : null;
  const shared = { source: item, fontStyle, position, baseline, orientation };

  if (item.width === 0 || item.height === 0 ||
      !horizontalAxis || !verticalAxis || determinant(horizontalAxis, verticalAxis) === 0) {
    return { ...shared, bounds: { kind: 'DEGENERATE' } };
  }
  if (vertical) {
    // A captura não contém o deslocamento transversal da origem de cada glifo vertical.
    return { ...shared, bounds: { kind: 'UNAVAILABLE', reason: 'VERTICAL_METRICS' } };
  }
  const ascent = fontStyle?.ascent;
  const descent = fontStyle?.descent;
  if (ascent == null || descent == null || ascent < descent) {
    return { ...shared, bounds: { kind: 'UNAVAILABLE', reason: 'FONT_METRICS' } };
  }
  if (ascent === descent || !advance || !baseline) {
    return { ...shared, bounds: { kind: 'DEGENERATE' } };
  }

  // Para fontes horizontais o PDF.js usa a norma de [c,d] como altura.
  // As métricas da fonte são frações do em; a coluna só fornece direção.
  const bottomOffset = transformVector(rawToNormalized, along(verticalAxis, item.height * descent));
  const topOffset = transformVector(rawToNormalized, along(verticalAxis, item.height * ascent));
  const bottom = add(position, bottomOffset);
  const top = add(position, topOffset);
  return {
    ...shared,
    bounds: getTextVisibility([bottom, add(bottom, advance), add(top, advance), top]),
  };
}

function createBudget() {
  let records = 0;
  let characters = 0;
  return {
    addRecords(count: number) {
      records += count;
      if (records > MAX_PDF_SPATIAL_RECORDS) {
        throw new PdfSpatialNormalizationError('LIMIT_EXCEEDED');
      }
    },
    addCharacters(count: number) {
      characters += count;
      if (characters > LIMITS.MAX_AGGREGATE_TEXT_CHARS) {
        throw new PdfSpatialNormalizationError('LIMIT_EXCEEDED');
      }
    },
  };
}

function normalizePage(page: PdfSpatialPage, budget: ReturnType<typeof createBudget>): NormalizedPdfSpatialPage {
  if (!page || !Number.isSafeInteger(page.pageNumber) || page.pageNumber < 1 || page.pageNumber > LIMITS.MAX_PAGES ||
      !Array.isArray(page.textItems) || !Array.isArray(page.fontStyles)) {
    throw new PdfSpatialNormalizationError('INVALID_PAGE_GEOMETRY');
  }
  budget.addRecords(page.textItems.length + page.fontStyles.length);
  const geometry = normalizePageGeometry(page);
  const fontStyles = new Map<string, PdfSpatialFontStyle>();
  for (const style of page.fontStyles) {
    if (!style || typeof style.fontName !== 'string' || typeof style.fontFamily !== 'string' ||
        typeof style.vertical !== 'boolean' || fontStyles.has(style.fontName) ||
        (style.ascent !== null && !Number.isFinite(style.ascent)) ||
        (style.descent !== null && !Number.isFinite(style.descent))) {
      throw new PdfSpatialNormalizationError('INVALID_TEXT_GEOMETRY');
    }
    budget.addCharacters(style.fontName.length + style.fontFamily.length);
    fontStyles.set(style.fontName, style);
  }

  const textItems: NormalizedPdfTextItem[] = [];
  let previousIndex = -1;
  for (const item of page.textItems) {
    if (!item || item.pageNumber !== page.pageNumber ||
        !Number.isSafeInteger(item.sourceIndex) || item.sourceIndex <= previousIndex ||
        typeof item.text !== 'string' || typeof item.fontName !== 'string' || typeof item.hasEOL !== 'boolean' ||
        (item.direction !== 'ltr' && item.direction !== 'rtl' && item.direction !== 'ttb') ||
        !Number.isFinite(item.width) || item.width < 0 || !Number.isFinite(item.height) || item.height < 0 ||
        !isFiniteAffine(item.transform) || !Array.isArray(item.origin) || item.origin.length !== 2 ||
        item.origin[0] !== item.transform[4] || item.origin[1] !== item.transform[5]) {
      throw new PdfSpatialNormalizationError('INVALID_TEXT_GEOMETRY');
    }
    // Lacunas visíveis do índice correspondem aos marcadores da captura.
    budget.addRecords(item.sourceIndex - previousIndex - 1);
    previousIndex = item.sourceIndex;
    budget.addCharacters(item.text.length + item.fontName.length);
    textItems.push(normalizeTextItem(
      item, fontStyles.get(item.fontName) ?? null, geometry.pdfUserToNormalizedTransform, page.viewport.transform,
    ));
  }
  return { source: page, ...geometry, textItems };
}

/** Normaliza uma página isolada para consumo com retenção limitada. */
export function normalizePdfSpatialPage(page: PdfSpatialPage): NormalizedPdfSpatialPage {
  return normalizePage(page, createBudget());
}

function samePoint(actual: SpatialPoint | undefined, expected: SpatialPoint): boolean {
  return !!actual && Object.is(actual.x, expected.x) && Object.is(actual.y, expected.y);
}

function sameBox(actual: BoundingBox | null, expected: BoundingBox | null): boolean {
  if (expected === null) return actual === null;
  return !!actual && samePoint(actual, expected) &&
    Object.is(actual.width, expected.width) && Object.is(actual.height, expected.height);
}

function sameDimensions(actual: DocumentDimensions | undefined, expected: DocumentDimensions): boolean {
  return !!actual && actual.unit === expected.unit &&
    Object.is(actual.width, expected.width) && Object.is(actual.height, expected.height);
}

function sameTransform(actual: DocumentAffineTransform, expected: DocumentAffineTransform): boolean {
  return Array.isArray(actual) && actual.length === expected.length &&
    expected.every((value, index) => Object.is(actual[index], value));
}

function sameTextBounds(actual: NormalizedPdfTextBounds, expected: NormalizedPdfTextBounds): boolean {
  switch (expected.kind) {
    case 'DEGENERATE':
      return actual?.kind === expected.kind;
    case 'UNAVAILABLE':
      return actual?.kind === expected.kind && actual.reason === expected.reason;
    case 'APPROXIMATE': {
      if (actual?.kind !== expected.kind || actual.visibility !== expected.visibility ||
          actual.withinBoundaryTolerance !== expected.withinBoundaryTolerance ||
          !sameBox(actual.visibleBounds, expected.visibleBounds) || !actual.unclippedBounds ||
          !Array.isArray(actual.vertices) || actual.vertices.length !== expected.vertices.length) return false;
      const bounds = expected.unclippedBounds;
      return Object.is(actual.unclippedBounds.minX, bounds.minX) && Object.is(actual.unclippedBounds.minY, bounds.minY) &&
        Object.is(actual.unclippedBounds.maxX, bounds.maxX) && Object.is(actual.unclippedBounds.maxY, bounds.maxY) &&
        expected.vertices.every((point, index) => samePoint(actual.vertices[index], point));
    }
  }
}

function sameTextProjection(actual: NormalizedPdfTextItem, expected: NormalizedPdfTextItem): boolean {
  const { baseline, orientation } = expected;
  return actual.fontStyle === expected.fontStyle && samePoint(actual.position, expected.position) &&
    (baseline === null ? actual.baseline === null : !!actual.baseline &&
      samePoint(actual.baseline.start, baseline.start) && samePoint(actual.baseline.end, baseline.end)) &&
    (orientation === null ? actual.orientation === null : !!actual.orientation &&
      Object.is(actual.orientation.viewportAngle, orientation.viewportAngle)) &&
    sameTextBounds(actual.bounds, expected.bounds);
}

/** Confere valores derivados pela normalização da captura original, independente da projeção recebida. */
export function matchesCanonicalPdfSpatialPage(actual: NormalizedPdfSpatialPage, capture: PdfSpatialPage): boolean {
  if (actual.source !== capture || actual.textItems.length !== capture.textItems.length) return false;
  const expected = normalizePdfSpatialPage(capture);
  const geometry = expected.geometry;
  if (actual.geometry?.rotation !== geometry.rotation ||
      !sameDimensions(actual.geometry.originalDimensions, geometry.originalDimensions) ||
      !sameDimensions(actual.geometry.orientedDimensions, geometry.orientedDimensions) ||
      !sameTransform(actual.geometry.sourceToNormalizedTransform, geometry.sourceToNormalizedTransform) ||
      !sameTransform(actual.pdfUserToNormalizedTransform, expected.pdfUserToNormalizedTransform)) return false;

  const remaining = new Map(expected.textItems.map(item => [item.source, item]));
  for (const item of actual.textItems) {
    const original = item && remaining.get(item.source);
    if (!original || !sameTextProjection(item, original)) return false;
    remaining.delete(item.source);
  }
  return remaining.size === 0;
}

/** Normaliza o documento em ordem, aplicando também os limites no agregado. */
export function normalizePdfSpatialDocument(document: PdfSpatialDocument): NormalizedPdfSpatialDocument {
  if (!document || !Number.isSafeInteger(document.pageCount) || document.pageCount < 1 ||
      !Array.isArray(document.pages) || document.pageCount !== document.pages.length) {
    throw new PdfSpatialNormalizationError('INVALID_DOCUMENT');
  }
  if (document.pageCount > LIMITS.MAX_PAGES) {
    throw new PdfSpatialNormalizationError('LIMIT_EXCEEDED');
  }
  const budget = createBudget();
  const pages: NormalizedPdfSpatialPage[] = [];
  for (const page of document.pages) {
    if (!page || page.pageNumber !== pages.length + 1) {
      throw new PdfSpatialNormalizationError('INVALID_DOCUMENT');
    }
    pages.push(normalizePage(page, budget));
  }
  return { pageCount: document.pageCount, pages };
}
