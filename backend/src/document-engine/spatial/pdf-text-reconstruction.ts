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
    if (!source || source.pageNumber !== pageNumber || !Number.isSafeInteger(source.sourceIndex) ||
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
    if (diagnostics.length < LIMITS.MAX_VALIDATION_DIAGNOSTICS) {
      diagnostics.push({ code, sourceIndex, ...(lineId === undefined ? {} : { lineId }) });
    } else {
      omittedDiagnosticCount++;
    }
  };

  const groups = new Map<number, MeasuredTextItem[]>();
  const markerGroups = new Map<number, MeasuredBaseline[]>();
  const markers: MeasuredBaseline[] = [];
  const unassigned: { item: NormalizedPdfTextItem; reason: UnassignedPdfTextReason }[] = [];
  let previousIndex = -1;
  for (const item of [...page.textItems].sort((first, second) => first.source.sourceIndex - second.source.sourceIndex)) {
    const sourceIndex = item.source.sourceIndex;
    if (sourceIndex === previousIndex) {
      throw new PdfTextReconstructionError('INVALID_ITEM');
    }
    previousIndex = sourceIndex;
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
  const assignedMarkers = new Set<MeasuredBaseline>();
  for (const [angle, items] of [...groups].sort(([a], [b]) => a - b)) {
    const groupLines = reconstructTextLines(
      items, markerGroups.get(angle) ?? [], assignedMarkers, bucketFrame(angle), pageNumber, report,
    );
    for (const line of groupLines) {
      lines.push(line);
    }
    for (const block of reconstructTextBlocks(groupLines, pageNumber, report)) {
      blocks.push(block);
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
    unassigned: unassigned.sort((a, b) => a.item.source.sourceIndex - b.item.source.sourceIndex),
    lines: lines.sort((first, second) => first.sourceIndex - second.sourceIndex).map(entry => entry.line),
    blocks: blocks.sort((first, second) => first.sourceIndex - second.sourceIndex).map(entry => entry.block),
  };
}
