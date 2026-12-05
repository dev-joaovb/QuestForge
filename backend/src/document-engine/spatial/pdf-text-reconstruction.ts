import { DOCUMENT_VALIDATION_LIMITS as LIMITS } from '../validators/document-validation-limits.ts';
import { MAX_PDF_SPATIAL_RECORDS } from './pdf-spatial-limits.ts';
import type { NormalizedPdfSpatialPage, NormalizedPdfTextItem, SpatialPoint } from './pdf-spatial-normalization.types.ts';
import { reconstructTextBlocks } from './pdf-text-blocks.ts';
import { reconstructTextLines, type ReportReconstructionDiagnostic } from './pdf-text-lines.ts';
import {
  PdfTextReconstructionError,
  type PdfTextReconstructionDiagnostic,
  type ReconstructedPdfTextPage,
  type UnassignedPdfTextReason,
} from './pdf-text-reconstruction.types.ts';
import { angleBucket, bucketFrame, frameAt, offset, type MeasuredBaseline, type MeasuredTextItem } from './text-reconstruction-geometry.ts';

function positive(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function toMetric(point: SpatialPoint, width: number, height: number): SpatialPoint {
  return { x: point.x * width, y: point.y * height };
}

function representable({ x, y }: SpatialPoint): boolean {
  return Math.max(Math.abs(x), Math.abs(y)) <= Number.MAX_VALUE / 8;
}

function measureBaseline(item: NormalizedPdfTextItem, width: number, height: number): MeasuredBaseline | null {
  const { baseline } = item;
  const angle = item.orientation?.viewportAngle;
  if (!baseline || angle === undefined || !Number.isFinite(angle) || Math.abs(angle) > Math.PI) {
    return null;
  }
  const start = toMetric(baseline.start, width, height);
  const end = toMetric(baseline.end, width, height);
  if (!representable(start) || !representable(end)) {
    return null;
  }
  const frame = frameAt(angle);
  const advance = offset(end, start, frame.along);
  if (advance <= 0 || Math.abs(offset(end, start, frame.across)) > 0.04 * advance) {
    return null;
  }
  return { item, start, end, angle, frame };
}

function measureItem(
  item: NormalizedPdfTextItem, width: number, height: number, userUnit: number,
): MeasuredTextItem | UnassignedPdfTextReason {
  const { source, bounds, baseline } = item;
  if (bounds.kind === 'APPROXIMATE' && bounds.visibility === 'OUTSIDE') {
    return 'OUTSIDE_PAGE';
  }
  if (bounds.kind === 'APPROXIMATE' && bounds.visibility === 'TOUCHING') {
    return 'TOUCHING_PAGE';
  }
  if (!baseline || bounds.kind === 'DEGENERATE') {
    if (source.text === '') {
      return source.hasEOL ? 'UNATTACHED_EOL' : 'EMPTY_WITHOUT_GEOMETRY';
    }
    if (!source.text.trim()) {
      return 'WHITESPACE_WITHOUT_GEOMETRY';
    }
  }
  // A etapa anterior preserva a âncora e a orientação verticais, sem fornecer
  // uma linha de base que autorize agrupamento longitudinal.
  if (source.direction === 'ttb' || item.fontStyle?.vertical) {
    return 'VERTICAL_GEOMETRY';
  }
  if (bounds.kind === 'DEGENERATE') {
    return 'DEGENERATE_GEOMETRY';
  }
  const textHeight = source.height * userUnit;
  const metrics = measureBaseline(item, width, height);
  if (!metrics || !positive(textHeight) || textHeight > Number.MAX_VALUE / 8) {
    return 'GEOMETRY_UNAVAILABLE';
  }
  const vertices = bounds.kind === 'APPROXIMATE' ? bounds.vertices.map(point => toMetric(point, width, height)) : null;
  // Mantém as coordenadas das células e as diferenças representáveis em Number.
  for (const point of [metrics.start, metrics.end, ...(vertices ?? [])]) {
    const { x, y } = point;
    if (!representable(point) ||
        Math.max(Math.abs(x / textHeight), Math.abs(y / textHeight)) >= 2 ** 48) {
      return 'GEOMETRY_UNAVAILABLE';
    }
  }
  return { ...metrics, height: textHeight, vertices, direction: source.direction };
}

function orderBySourceIndex(items: readonly NormalizedPdfTextItem[]): NormalizedPdfTextItem[] {
  return [...items].sort((first, second) => first.source.sourceIndex - second.source.sourceIndex);
}

function coincidenceGeometry(item: NormalizedPdfTextItem): readonly number[] | null {
  const { source, bounds, position, baseline, fontStyle, orientation } = item;
  if (bounds.kind !== 'APPROXIMATE' || bounds.visibility !== 'INSIDE' ||
      bounds.withinBoundaryTolerance !== false || !bounds.visibleBounds || !position || !baseline?.start || !baseline.end ||
      !bounds.unclippedBounds || !Array.isArray(bounds.vertices) || bounds.vertices.length !== 4 ||
      !bounds.vertices[0] || !bounds.vertices[1] || !bounds.vertices[2] || !bounds.vertices[3] ||
      orientation?.viewportAngle !== 0 || !Array.isArray(source.transform) || source.transform.length !== 6 ||
      !Array.isArray(source.origin) || source.origin.length !== 2 ||
      !positive(source.transform[0]) || source.transform[1] !== 0 ||
      source.transform[2] !== 0 || !positive(source.transform[3]) ||
      !positive(source.width) || !positive(source.height) ||
      !fontStyle || fontStyle.vertical !== false || fontStyle.fontName !== source.fontName ||
      !fontStyle.fontName || !fontStyle.fontFamily || fontStyle.ascent === null || fontStyle.descent === null) {
    return null;
  }
  const { x, y, width, height } = bounds.visibleBounds;
  const { minX, minY, maxX, maxY } = bounds.unclippedBounds;
  if (!positive(width) || !positive(height) || maxX <= minX || maxY <= minY) {
    return null;
  }
  const values = [
    ...source.transform, ...source.origin, source.width, source.height,
    fontStyle.ascent, fontStyle.descent, position.x, position.y,
    baseline.start.x, baseline.start.y, baseline.end.x, baseline.end.y,
    ...bounds.vertices.flatMap(point => [point.x, point.y]),
    minX, minY, maxX, maxY, x, y, width, height,
  ];
  return values.every(Number.isFinite) ? values : null;
}

/**
 * A reconstrução e a validação de continuidade usam o mesmo critério.
 * Cada ocorrência redundante aponta diretamente ao primeiro item do grupo.
 * Uma lacuna na sequência pode representar conteúdo marcado não capturado.
 */
export function findCoincidentTextRepresentatives(
  page: NormalizedPdfSpatialPage,
  itemsBySource = orderBySourceIndex(page.textItems),
): ReadonlyMap<NormalizedPdfTextItem, NormalizedPdfTextItem> {
  const representatives = new Map<NormalizedPdfTextItem, NormalizedPdfTextItem>();
  if (!Array.isArray(page.source.textItems) || !Array.isArray(page.source.fontStyles)) return representatives;
  const { width, height } = page.geometry.orientedDimensions;
  const { pageNumber, userSpace } = page.source;
  let captured: Map<NormalizedPdfTextItem['source'], number> | undefined;
  let capturedStyles: ReadonlySet<NormalizedPdfTextItem['fontStyle']> | undefined;
  let previous: NormalizedPdfTextItem | undefined;
  let representative: { item: NormalizedPdfTextItem; geometry: readonly number[] } | undefined;
  for (const item of itemsBySource) {
    const adjacent = previous;
    previous = item;
    const { source } = item;
    if (adjacent && source.sourceIndex === adjacent.source.sourceIndex + 1 &&
        source.pageNumber === pageNumber && adjacent.source.pageNumber === pageNumber &&
        source.text === adjacent.source.text && /[^\s\p{Cf}]/u.test(source.text) &&
        !/[\p{Cc}\u2028\u2029]/u.test(source.text) &&
        !source.hasEOL && !adjacent.source.hasEOL && source.direction === adjacent.source.direction &&
        source.direction !== 'ttb' && source.fontName === adjacent.source.fontName &&
        item.fontStyle && item.fontStyle === adjacent.fontStyle) {
      captured ??= new Map(page.source.textItems.map((original, index) => [original, index]));
      capturedStyles ??= new Set(page.source.fontStyles);
      const capturedIndex = captured.get(adjacent.source);
      const geometry = coincidenceGeometry(item);
      const priorGeometry = representative?.geometry ?? coincidenceGeometry(adjacent);
      if (geometry && priorGeometry && geometry.length === priorGeometry.length &&
          geometry.every((value, index) => Object.is(value, priorGeometry[index])) &&
          capturedIndex !== undefined && captured.get(source) === capturedIndex + 1 &&
          capturedStyles.has(item.fontStyle) &&
          (representative || typeof measureItem(adjacent, width, height, userSpace.userUnit) !== 'string')) {
        representative ??= { item: adjacent, geometry: priorGeometry };
        representatives.set(item, representative.item);
        continue;
      }
    }
    representative = undefined;
  }
  return representatives;
}

function addToGroup<T>(groups: Map<number, T[]>, angle: number, value: T): void {
  const key = angleBucket(angle);
  const group = groups.get(key);
  if (group) {
    group.push(value);
  } else {
    groups.set(key, [value]);
  }
}

/**
 * Reconstrução local sobre a saída normalizada, em pontos físicos orientados.
 * Ordenações O(n log n), buscas limitadas por célula e memória O(n + texto).
 */
export function reconstructPdfSpatialTextPage(page: NormalizedPdfSpatialPage): ReconstructedPdfTextPage {
  return reconstructTextPage(page);
}

/** Reexecuta a materialização e os blocos necessários para validar o alcance da incerteza. */
export function replayPdfTextMaterialization(
  page: NormalizedPdfSpatialPage, represented: ReadonlySet<NormalizedPdfTextItem>,
  includeBlocks = false,
): Pick<ReconstructedPdfTextPage, 'lines' | 'blocks' | 'unassigned'> {
  return reconstructTextPage(page, represented, includeBlocks);
}

function reconstructTextPage(
  page: NormalizedPdfSpatialPage, represented?: ReadonlySet<NormalizedPdfTextItem>, includeBlocks = !represented,
): ReconstructedPdfTextPage {
  const pageNumber = page?.source?.pageNumber;
  const dimensions = page?.geometry?.orientedDimensions;
  const userUnit = page?.source?.userSpace?.userUnit;
  if (!Number.isSafeInteger(pageNumber) || pageNumber < 1 || pageNumber > LIMITS.MAX_PAGES ||
      !dimensions || dimensions.unit !== 'PDF_POINT' || !positive(dimensions.width) || !positive(dimensions.height) ||
      !positive(userUnit) || !Array.isArray(page.textItems)) {
    throw new PdfTextReconstructionError('INVALID_PAGE');
  }
  if (page.textItems.length > MAX_PDF_SPATIAL_RECORDS) {
    throw new PdfTextReconstructionError('LIMIT_EXCEEDED');
  }

  let characters = 0;
  for (const item of page.textItems) {
    const source = item?.source;
    if (!source || !item.bounds || source.pageNumber !== pageNumber || !Number.isSafeInteger(source.sourceIndex) ||
        source.sourceIndex < 0 || typeof source.text !== 'string' || typeof source.hasEOL !== 'boolean' ||
        (source.direction !== 'ltr' && source.direction !== 'rtl' && source.direction !== 'ttb')) {
      throw new PdfTextReconstructionError('INVALID_ITEM');
    }
    characters += source.text.length;
    if (characters > LIMITS.MAX_AGGREGATE_TEXT_CHARS || source.sourceIndex >= MAX_PDF_SPATIAL_RECORDS) {
      throw new PdfTextReconstructionError('LIMIT_EXCEEDED');
    }
  }

  const diagnostics: PdfTextReconstructionDiagnostic[] = [];
  let omittedDiagnosticCount = 0;
  const report: ReportReconstructionDiagnostic = (code, sourceIndex, lineId) => {
    if (represented) return;
    if (diagnostics.length < LIMITS.MAX_VALIDATION_DIAGNOSTICS) {
      diagnostics.push({ code, sourceIndex, ...(lineId === undefined ? {} : { lineId }) });
    } else {
      omittedDiagnosticCount++;
    }
  };

  const groups = new Map<number, MeasuredTextItem[]>();
  const markerGroups = new Map<number, MeasuredBaseline[]>();
  const markers: MeasuredBaseline[] = [];
  const barrierItems: NormalizedPdfTextItem[] = [];
  const unassigned: { item: NormalizedPdfTextItem; reason: UnassignedPdfTextReason }[] = [];
  const itemsBySource = orderBySourceIndex(page.textItems);
  const coincident = represented ? undefined : findCoincidentTextRepresentatives(page, itemsBySource);
  let previousIndex = -1;
  for (const item of itemsBySource) {
    const sourceIndex = item.source.sourceIndex;
    if (sourceIndex === previousIndex) {
      throw new PdfTextReconstructionError('INVALID_ITEM');
    }
    previousIndex = sourceIndex;
    if (represented?.has(item) || coincident?.has(item)) {
      continue;
    }
    barrierItems.push(item);
    // O PDF.js pode emitir um espaço com avanço real e altura zero.
    // Candidatos assim não ganham altura nem caixa em nenhuma etapa.
    const { source } = item;
    if (source.height === 0 && source.text.length > 0 && !source.text.trim() &&
        source.direction !== 'ttb' && !item.fontStyle?.vertical && item.baseline) {
      const marker = !source.hasEOL && measureBaseline(item, dimensions.width, dimensions.height);
      if (marker) {
        addToGroup(markerGroups, marker.angle, marker);
        markers.push(marker);
      } else {
        const reason = source.hasEOL ? 'UNATTACHED_EOL' : 'WHITESPACE_WITHOUT_GEOMETRY';
        unassigned.push({ item, reason });
        report(reason, sourceIndex);
      }
      continue;
    }
    const measured = measureItem(item, dimensions.width, dimensions.height, userUnit);
    if (typeof measured === 'string') {
      unassigned.push({ item, reason: measured });
      report(measured, sourceIndex);
      continue;
    }
    if (item.bounds.kind === 'UNAVAILABLE') {
      report('BASELINE_ONLY', sourceIndex);
    } else if (item.bounds.kind === 'APPROXIMATE' && item.bounds.visibility === 'PARTIAL') {
      report('PARTIALLY_VISIBLE', sourceIndex);
    }
    addToGroup(groups, measured.angle, measured);
  }

  const lines = [];
  const blocks = [];
  const lineGroups = [];
  const assignedMarkers = new Set<MeasuredBaseline>();
  for (const [angle, items] of [...groups].sort(([a], [b]) => a - b)) {
    const groupLines = reconstructTextLines(
      items, markerGroups.get(angle) ?? [], assignedMarkers, bucketFrame(angle), pageNumber, report, barrierItems, dimensions,
    );
    for (const line of groupLines) {
      lines.push(line);
    }
    lineGroups.push(groupLines);
  }
  if (includeBlocks || lines.some(({ line }) => line.association === 'INCONCLUSIVE_CORRIDOR')) {
    for (const groupLines of lineGroups) {
      for (const block of reconstructTextBlocks(groupLines, pageNumber, report)) {
        blocks.push(block);
      }
    }
  }
  for (const marker of markers) {
    if (!assignedMarkers.has(marker)) {
      const reason = 'UNATTACHED_WHITESPACE';
      unassigned.push({ item: marker.item, reason });
      report(reason, marker.item.source.sourceIndex);
    }
  }
  return {
    source: page, pageNumber, diagnostics, omittedDiagnosticCount,
    ...(coincident?.size ? { represented: Array.from(coincident, ([item, representative]) => ({ item, representative })) } : {}),
    unassigned: unassigned.sort((a, b) => a.item.source.sourceIndex - b.item.source.sourceIndex),
    lines: lines.sort((first, second) => first.sourceIndex - second.sourceIndex).map(entry => entry.line),
    blocks: blocks.sort((first, second) => first.sourceIndex - second.sourceIndex).map(entry => entry.block),
  };
}
