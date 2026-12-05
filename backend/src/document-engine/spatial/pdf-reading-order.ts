import { DOCUMENT_VALIDATION_LIMITS as LIMITS } from '../validators/document-validation-limits.ts';
import { MAX_PDF_SPATIAL_RECORDS } from './pdf-spatial-limits.ts';
import {
  acrossGutters, compactSingleRuns, compareBlockIds, findReadingRuns, hasIndependentLanes, stableColumnCount,
  type MeasuredReadingBlock, type ReadingRun,
} from './pdf-reading-bands.ts';
import {
  PdfReadingLayoutError,
  type OrderedPdfReadingBlock, type PdfReadingBand, type PdfReadingDiagnostic, type PdfReadingPage,
  type UnresolvedPdfReadingBlock,
} from './pdf-reading-layout.types.ts';
import type { ReconstructedPdfTextBlock, ReconstructedPdfTextPage } from './pdf-text-reconstruction.types.ts';

type Report = (diagnostic: PdfReadingDiagnostic) => void;
const EPSILON = LIMITS.GEOMETRY_EPSILON;
const MAX_UPRIGHT_ANGLE = Math.PI / 36;

function measure(
  block: ReconstructedPdfTextBlock, report: Report,
): MeasuredReadingBlock | 'GEOMETRY_UNAVAILABLE' | 'DEGENERATE_GEOMETRY' | 'OUTSIDE_PAGE' {
  const { visibleBounds: box, originalBounds, availability } = block.geometry;
  if (!box && originalBounds && [
    originalBounds.minX, originalBounds.minY, originalBounds.maxX, originalBounds.maxY,
  ].every(Number.isFinite) && (
    originalBounds.maxX < 0 || originalBounds.maxY < 0 ||
    originalBounds.minX > 1 || originalBounds.minY > 1
  )) {
    return 'OUTSIDE_PAGE';
  }
  if (box && (box.width === 0 || box.height === 0)) {
    return 'DEGENERATE_GEOMETRY';
  }
  if (!box || availability === 'UNAVAILABLE' ||
      ![box.x, box.y, box.width, box.height].every(Number.isFinite) ||
      box.x < 0 || box.y < 0 || box.width <= 0 || box.height <= 0 ||
      box.x + box.width > 1 + EPSILON || box.y + box.height > 1 + EPSILON) {
    return 'GEOMETRY_UNAVAILABLE';
  }
  const maxX = Math.min(1, box.x + box.width);
  const maxY = Math.min(1, box.y + box.height);
  if (maxX <= box.x || maxY <= box.y) {
    return 'DEGENERATE_GEOMETRY';
  }
  const partial = availability === 'PARTIAL';
  const cropped = !!originalBounds && (
    originalBounds.minX < -EPSILON || originalBounds.minY < -EPSILON ||
    originalBounds.maxX > 1 + EPSILON || originalBounds.maxY > 1 + EPSILON
  );
  if (partial) {
    report({ code: 'PARTIAL_GEOMETRY', blockId: block.id });
  }
  if (cropped) {
    report({ code: 'PARTIALLY_VISIBLE', blockId: block.id });
  }
  return {
    block, minX: box.x, maxX, minY: box.y, maxY,
    lineHeight: (maxY - box.y) / Math.max(1, block.lines.length),
    heuristic: partial || cropped || Math.abs(block.viewportAngle) > Math.PI / 180,
  };
}

type BandDraft = {
  readonly run: ReadingRun;
  readonly kind: 'SINGLE_COLUMN' | 'MULTIPLE_COLUMNS' | 'SPANNING';
};

function localBands(runs: ReadingRun[]): BandDraft[] {
  const following: (ReadingRun | undefined)[] = [];
  let nextColumns: ReadingRun | undefined;
  for (let index = runs.length - 1; index >= 0; index--) {
    const run = runs[index];
    following[index] = nextColumns;
    if (!run.issue && run.gutters.length > 0) {
      nextColumns = run;
    }
  }

  const bands: BandDraft[] = [];
  let priorColumns: ReadingRun | undefined;
  for (const [index, run] of runs.entries()) {
    if (run.gutters.length > 0) {
      bands.push({ run, kind: 'MULTIPLE_COLUMNS' });
      if (!run.issue) {
        priorColumns = run;
      }
      continue;
    }

    const relative = [priorColumns, following[index]].map(columns => columns ? acrossGutters(run, columns) : 'SINGLE');
    if (!run.issue && relative.includes('CROSSING')) {
      run.issue = 'GUTTER_CROSSING';
    }
    const kind = relative.includes('SPANNING') ? 'SPANNING' : 'SINGLE_COLUMN';
    const previous = bands.at(-1);
    if (!run.issue && kind === 'SINGLE_COLUMN' && previous?.kind === 'SINGLE_COLUMN' &&
        !previous.run.issue && compactSingleRuns(previous.run, run)) {
      continue;
    }
    bands.push({ run, kind });
  }
  return bands;
}

function bandDirection(run: ReadingRun): PdfReadingBand['direction'] {
  const first = run.lanes[0].entries[0].block.direction;
  return run.lanes.some(lane => lane.entries.some(entry => entry.block.direction !== first)) ? 'MIXED' : first;
}

/**
 * As ordenações e as buscas limitadas custam O(n log n) para n blocos.
 * A análise preserva referências aos blocos e usa O(n) de memória adicional.
 */
export function reconstructPdfReadingOrder(source: ReconstructedPdfTextPage): PdfReadingPage {
  const dimensions = source?.source?.geometry?.orientedDimensions;
  if (!source || !Number.isSafeInteger(source.pageNumber) || source.pageNumber < 1 ||
      source.pageNumber > LIMITS.MAX_PAGES || source.source?.source?.pageNumber !== source.pageNumber ||
      !dimensions || dimensions.unit !== 'PDF_POINT' ||
      !Number.isFinite(dimensions.width) || dimensions.width <= 0 ||
      !Number.isFinite(dimensions.height) || dimensions.height <= 0 ||
      !Array.isArray(source.blocks) || !Array.isArray(source.unassigned)) {
    throw new PdfReadingLayoutError('INVALID_PAGE');
  }
  if (source.blocks.length + source.unassigned.length > MAX_PDF_SPATIAL_RECORDS) {
    throw new PdfReadingLayoutError('LIMIT_EXCEEDED');
  }

  const ids = new Set<string>();
  let textLength = 0;
  let lineCount = 0;
  for (const block of source.blocks) {
    if (!block || block.pageNumber !== source.pageNumber || typeof block.id !== 'string' || !block.id ||
        block.id.length > LIMITS.MAX_IDENTIFIER_LENGTH ||
        ids.has(block.id) || typeof block.text !== 'string' ||
        (block.direction !== 'ltr' && block.direction !== 'rtl') ||
        !block.geometry || !Array.isArray(block.lines)) {
      throw new PdfReadingLayoutError('INVALID_BLOCK');
    }
    ids.add(block.id);
    textLength += block.text.length;
    lineCount += block.lines.length;
    // A reconstrução pode acrescentar um separador por item ao texto de origem.
    if (textLength > LIMITS.MAX_AGGREGATE_TEXT_CHARS + MAX_PDF_SPATIAL_RECORDS ||
        lineCount > MAX_PDF_SPATIAL_RECORDS) {
      throw new PdfReadingLayoutError('LIMIT_EXCEEDED');
    }
  }

  const diagnostics: PdfReadingDiagnostic[] = [];
  let omittedDiagnosticCount = 0;
  const report: Report = diagnostic => {
    if (diagnostics.length < LIMITS.MAX_VALIDATION_DIAGNOSTICS) {
      diagnostics.push(diagnostic);
    } else {
      omittedDiagnosticCount++;
    }
  };
  const ordered: OrderedPdfReadingBlock[] = [];
  const unresolved: UnresolvedPdfReadingBlock[] = [];
  const measured: MeasuredReadingBlock[] = [];
  const blocks: readonly ReconstructedPdfTextBlock[] = source.blocks;
  for (const block of [...blocks].sort(compareBlockIds)) {
    if (block.lines.some(line => line.association === 'INCONCLUSIVE_CORRIDOR')) {
      unresolved.push({ block, bandIndex: null, reason: 'ANALYSIS_LIMIT' });
      report({ code: 'ANALYSIS_LIMIT', blockId: block.id });
      continue;
    }
    if (!Number.isFinite(block.viewportAngle) || Math.abs(block.viewportAngle) > MAX_UPRIGHT_ANGLE) {
      unresolved.push({ block, bandIndex: null, reason: 'UNSUPPORTED_ORIENTATION' });
      report({ code: 'UNSUPPORTED_ORIENTATION', blockId: block.id });
      continue;
    }
    const entry = measure(block, report);
    if (typeof entry === 'string') {
      unresolved.push({ block, bandIndex: null, reason: entry });
      report({ code: entry, blockId: block.id });
    } else {
      measured.push(entry);
    }
  }

  const unassignedText = source.unassigned.some(entry => entry.item.source.text.length > 0);
  if (source.unassigned.length > 0) {
    report({ code: 'UPSTREAM_UNASSIGNED' });
  }

  const runs = findReadingRuns(measured, dimensions.height / dimensions.width);
  const bands: PdfReadingBand[] = [];
  let spanning = false;
  let uniform: number | null = null;
  if (!runs) {
    report({ code: 'ANALYSIS_LIMIT' });
    for (const { block } of measured) {
      unresolved.push({ block, bandIndex: null, reason: 'ANALYSIS_LIMIT' });
    }
  } else {
    const acceptedRuns: ReadingRun[] = [];
    for (const { run, kind } of localBands(runs)) {
      const index = bands.length;
      const direction = bandDirection(run);
      const reason = run.issue ?? (direction === 'MIXED' ? 'MIXED_DIRECTION' : undefined);
      const localOnly = direction !== 'MIXED' && hasIndependentLanes(run);
      const fullyAmbiguous = !!reason && !localOnly;
      bands.push({
        index, kind: fullyAmbiguous ? 'AMBIGUOUS' : kind, minY: run.minY, maxY: run.maxY, direction,
        ...(localOnly && { localOnly: true as const }),
        columns: fullyAmbiguous || kind === 'SPANNING' ? [] : run.lanes.map((lane, index) => ({
          index, minX: lane.minX, maxX: lane.maxX,
        })),
      });
      if (reason) report({ code: reason, bandIndex: index });
      else if (kind === 'SPANNING') {
        spanning = true;
      } else {
        acceptedRuns.push(run);
      }
      for (let at = 0; at < run.lanes.length; at++) {
        const columnIndex = direction === 'rtl' ? run.lanes.length - 1 - at : at;
        const lane = run.lanes[columnIndex];
        const unresolvedReason = fullyAmbiguous ? reason : localOnly ? lane.issue : undefined;
        for (const entry of lane.entries) {
          if (unresolvedReason) {
            unresolved.push({ block: entry.block, bandIndex: index, reason: unresolvedReason });
            continue;
          }
          ordered.push({
            block: entry.block, bandIndex: index,
            columnIndex: kind === 'SPANNING' ? null : columnIndex,
            evidence: kind !== 'SINGLE_COLUMN' || entry.heuristic ? 'HEURISTIC' : 'GEOMETRIC',
          });
        }
      }
    }
    if (!spanning && !unassignedText && unresolved.length === 0) {
      uniform = stableColumnCount(acceptedRuns);
    }
  }

  const kind = unresolved.length > 0 || unassignedText ? 'AMBIGUOUS'
    : ordered.length === 0 ? 'EMPTY'
      : uniform === null ? 'MIXED'
        : uniform === 1 ? 'SINGLE_COLUMN' : 'MULTIPLE_COLUMNS';
  unresolved.sort((a, b) => compareBlockIds(a.block, b.block));
  return {
    source, pageNumber: source.pageNumber, kind, columnCount: uniform, readingOrder: ordered,
    bands, unresolved, diagnostics, omittedDiagnosticCount,
  };
}
