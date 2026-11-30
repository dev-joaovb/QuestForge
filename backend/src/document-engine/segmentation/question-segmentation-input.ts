import type { OrderedPdfReadingBlock, PdfReadingPage } from '../spatial/index.ts';
import { MAX_LAYOUT_STRIPS } from '../spatial/pdf-reading-bands.ts';
import { MAX_PDF_SPATIAL_RECORDS } from '../spatial/pdf-spatial-limits.ts';
import { DOCUMENT_VALIDATION_LIMITS as LIMITS } from '../validators/document-validation-limits.ts';
import { QuestionSegmentationError } from './question-segmentation.types.ts';

interface SegmentationOrder {
  readonly ambiguousBand: (index: number) => boolean;
  readonly unpositionedContent: boolean;
  readonly canContinue: (previous: OrderedPdfReadingBlock, current: OrderedPdfReadingBlock) => boolean;
  readonly hasAmbiguousTail: (last: OrderedPdfReadingBlock) => boolean;
}

function isBandIndex(index: number, count: number): boolean {
  return Number.isSafeInteger(index) && index >= 0 && index < count;
}

function compatibleSingleBandTransition(previous: OrderedPdfReadingBlock, current: OrderedPdfReadingBlock): boolean {
  const first = previous.block.geometry.visibleBounds;
  const second = current.block.geometry.visibleBounds;
  if (!first || !second || previous.evidence !== 'GEOMETRIC' || current.evidence !== 'GEOMETRIC') {
    return false;
  }
  const gap = second.y - (first.y + first.height);
  const overlap = Math.min(first.x + first.width, second.x + second.width) - Math.max(first.x, second.x);
  return gap >= -LIMITS.GEOMETRY_EPSILON && gap <= Math.max(0.04, 1.5 * Math.min(first.height, second.height)) &&
    overlap >= 0.35 * Math.min(first.width, second.width);
}

/** Verifica a partição e indexa as barreiras entre faixas sem reordenar a página. */
export function inspectSegmentationOrder(page: PdfReadingPage): SegmentationOrder {
  if (!page || !Number.isSafeInteger(page.pageNumber) || page.pageNumber < 1 ||
      page.pageNumber > LIMITS.MAX_PAGES || page.source?.pageNumber !== page.pageNumber ||
      !Array.isArray(page.source.blocks) || !Array.isArray(page.source.unassigned) ||
      !Array.isArray(page.bands) || !Array.isArray(page.readingOrder) || !Array.isArray(page.unresolved)) {
    throw new QuestionSegmentationError('INVALID_PAGE');
  }
  if (page.source.blocks.length + page.source.unassigned.length > MAX_PDF_SPATIAL_RECORDS ||
      page.readingOrder.length + page.unresolved.length > MAX_PDF_SPATIAL_RECORDS ||
      page.bands.length > MAX_LAYOUT_STRIPS) {
    throw new QuestionSegmentationError('LIMIT_EXCEEDED');
  }

  const { bands } = page;
  const ambiguous = new Set<number>();
  for (const [index, band] of bands.entries()) {
    if (!band || band.index !== index || !Array.isArray(band.columns) ||
        (band.kind !== 'AMBIGUOUS' && band.kind !== 'SPANNING' &&
          band.kind !== 'SINGLE_COLUMN' && band.kind !== 'MULTIPLE_COLUMNS')) {
      throw new QuestionSegmentationError('INVALID_PAGE');
    }
    if (band.kind === 'AMBIGUOUS' || band.direction === 'MIXED') {
      ambiguous.add(index);
    }
  }

  const remaining = new Set(page.source.blocks);
  const blockIds = new Set<string>();
  const lineIds = new Set<string>();
  let characters = 0;
  let lines = 0;
  for (const block of page.source.blocks) {
    if (!block || block.pageNumber !== page.pageNumber || typeof block.id !== 'string' || !block.id ||
        block.id.length > LIMITS.MAX_IDENTIFIER_LENGTH || blockIds.has(block.id) ||
        typeof block.text !== 'string' || !Array.isArray(block.lines) || block.lines.length === 0) {
      throw new QuestionSegmentationError('INVALID_PAGE');
    }
    blockIds.add(block.id);
    characters += block.text.length;
    lines += block.lines.length;
    // A reconstrução já pode ter acrescentado separadores ao texto capturado.
    if (lines > MAX_PDF_SPATIAL_RECORDS ||
        characters > LIMITS.MAX_AGGREGATE_TEXT_CHARS + MAX_PDF_SPATIAL_RECORDS) {
      throw new QuestionSegmentationError('LIMIT_EXCEEDED');
    }
    let offset = 0;
    for (const [index, line] of block.lines.entries()) {
      if (!line || line.pageNumber !== page.pageNumber || typeof line.id !== 'string' || !line.id ||
          line.id.length > LIMITS.MAX_IDENTIFIER_LENGTH || lineIds.has(line.id) ||
          typeof line.text !== 'string' || !Array.isArray(line.separators) ||
          !block.text.startsWith(line.text, offset)) {
        throw new QuestionSegmentationError('INVALID_PAGE');
      }
      lineIds.add(line.id);
      offset += line.text.length;
      if (index < block.lines.length - 1 && block.text.charAt(offset++) !== '\n') {
        throw new QuestionSegmentationError('INVALID_PAGE');
      }
    }
    if (offset !== block.text.length) {
      throw new QuestionSegmentationError('INVALID_PAGE');
    }
  }

  let unpositionedContent = page.source.unassigned.some(entry => /\S/u.test(entry.item.source.text));
  for (const unresolved of page.unresolved) {
    if (!unresolved || !remaining.delete(unresolved.block)) {
      throw new QuestionSegmentationError('INVALID_PAGE');
    }
    if (unresolved.bandIndex === null) {
      unpositionedContent ||= /\S/u.test(unresolved.block.text);
    } else if (isBandIndex(unresolved.bandIndex, bands.length)) {
      ambiguous.add(unresolved.bandIndex);
    } else {
      throw new QuestionSegmentationError('INVALID_PAGE');
    }
  }
  let lastBand = -1;
  for (const entry of page.readingOrder) {
    if (!entry || !remaining.delete(entry.block) || !isBandIndex(entry.bandIndex, bands.length) ||
        entry.bandIndex < lastBand || (entry.evidence !== 'GEOMETRIC' && entry.evidence !== 'HEURISTIC')) {
      throw new QuestionSegmentationError('INVALID_PAGE');
    }
    const band = bands[entry.bandIndex];
    if (!ambiguous.has(entry.bandIndex) && (band.kind === 'SPANNING'
      ? entry.columnIndex !== null
      : entry.columnIndex === null || !isBandIndex(entry.columnIndex, band.columns.length))) {
      throw new QuestionSegmentationError('INVALID_PAGE');
    }
    lastBand = entry.bandIndex;
  }
  if (remaining.size > 0) {
    throw new QuestionSegmentationError('INVALID_PAGE');
  }

  const barriers = [0];
  for (const band of bands) {
    barriers.push(barriers[band.index] + (ambiguous.has(band.index) ? 1 : 0));
  }
  return {
    ambiguousBand: index => ambiguous.has(index),
    unpositionedContent,
    hasAmbiguousTail: last => unpositionedContent || barriers[bands.length] > barriers[last.bandIndex + 1],
    canContinue(previous, current) {
      if (unpositionedContent || barriers[current.bandIndex + 1] > barriers[previous.bandIndex] ||
          previous.block.direction !== current.block.direction ||
          Math.abs(previous.block.viewportAngle - current.block.viewportAngle) > Math.PI / 60) {
        return false;
      }
      if (previous.bandIndex === current.bandIndex) {
        if (previous.columnIndex === current.columnIndex) {
          return true;
        }
        const step = current.block.direction === 'rtl' ? -1 : 1;
        return previous.columnIndex !== null && current.columnIndex === previous.columnIndex + step;
      }
      return current.bandIndex === previous.bandIndex + 1 &&
        bands[previous.bandIndex].kind === 'SINGLE_COLUMN' && bands[current.bandIndex].kind === 'SINGLE_COLUMN' &&
        compatibleSingleBandTransition(previous, current);
    },
  };
}
