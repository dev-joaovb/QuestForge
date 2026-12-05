import type { OrderedPdfReadingBlock, PdfReadingPage } from '../spatial/index.ts';
import type { BoundingBox } from '../contracts/index.ts';
import type { ReconstructedPdfTextLine } from '../spatial/pdf-text-reconstruction.types.ts';
import { MAX_LAYOUT_STRIPS } from '../spatial/pdf-reading-bands.ts';
import { MAX_PDF_SPATIAL_RECORDS } from '../spatial/pdf-spatial-limits.ts';
import { DOCUMENT_VALIDATION_LIMITS as LIMITS } from '../validators/document-validation-limits.ts';
import { QuestionSegmentationError } from './question-segmentation.types.ts';

interface SegmentationOrder {
  readonly ambiguousBand: (index: number) => boolean;
  readonly unpositionedContent: boolean;
  readonly onlyLocatedUncertainty: boolean;
  readonly canContinue: (previous: OrderedPdfReadingBlock, current: OrderedPdfReadingBlock) => boolean;
  readonly canContinueWithinBlock: (previous: ReconstructedPdfTextLine, current: ReconstructedPdfTextLine) => boolean;
  readonly crossesLocalScope: (previous: ReconstructedPdfTextLine, current: ReconstructedPdfTextLine) => boolean;
  readonly crossesLocatedBarrier: (
    previous: ReconstructedPdfTextLine, current: ReconstructedPdfTextLine, mayChangeColumn: boolean,
  ) => boolean;
  readonly hasAmbiguousTail: (last: OrderedPdfReadingBlock) => boolean;
}

interface BarrierBounds {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

interface BarrierNode extends BarrierBounds {
  readonly children?: readonly [BarrierNode, BarrierNode];
}

const MAX_TRANSITION_BARRIER_NODES = 512;

function bounds(box: BoundingBox | null): BarrierBounds | undefined {
  if (!box || ![box.x, box.y, box.width, box.height].every(Number.isFinite) ||
      box.width <= 0 || box.height <= 0) return;
  return { left: box.x, right: box.x + box.width, top: box.y, bottom: box.y + box.height };
}

function envelope(a: BarrierBounds, b: BarrierBounds): BarrierBounds {
  return { left: Math.min(a.left, b.left), right: Math.max(a.right, b.right),
    top: Math.min(a.top, b.top), bottom: Math.max(a.bottom, b.bottom) };
}

function indexBarriers(boxes: BarrierBounds[]): BarrierNode | undefined {
  if (!boxes.length) return;
  boxes.sort((a, b) => a.top - b.top || a.bottom - b.bottom || a.left - b.left || a.right - b.right);
  function build(start: number, end: number): BarrierNode {
    if (end - start === 1) return boxes[start];
    const middle = Math.floor((start + end) / 2);
    const left = build(start, middle);
    const right = build(middle, end);
    return { ...envelope(left, right), children: [left, right] };
  }
  return build(0, boxes.length);
}

function blocksTransition(root: BarrierNode | undefined, window: BarrierBounds | undefined): boolean {
  if (!root) return false;
  if (!window) return true;
  const stack = [root];
  let examined = 0;
  while (stack.length) {
    if (++examined > MAX_TRANSITION_BARRIER_NODES) return true;
    const node = stack.pop()!;
    if (node.bottom < window.top || node.top > window.bottom ||
        node.right < window.left || node.left > window.right) continue;
    if (!node.children) return true;
    stack.push(...node.children);
  }
  return false;
}

function between(previous: BoundingBox | null, current: BoundingBox | null): BarrierBounds | undefined {
  const first = bounds(previous);
  const second = bounds(current);
  return first && second && envelope(first, second);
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
  const localBands = [0];
  for (const [index, band] of bands.entries()) {
    if (!band || band.index !== index || !Array.isArray(band.columns) ||
        (band.kind !== 'AMBIGUOUS' && band.kind !== 'SPANNING' &&
          band.kind !== 'SINGLE_COLUMN' && band.kind !== 'MULTIPLE_COLUMNS')) {
      throw new QuestionSegmentationError('INVALID_PAGE');
    }
    if (band.localOnly !== undefined && (band.localOnly !== true ||
        band.kind !== 'MULTIPLE_COLUMNS' || band.direction === 'MIXED' || band.columns.length < 2)) {
      throw new QuestionSegmentationError('INVALID_PAGE');
    }
    localBands.push(localBands[index] + Number(band.localOnly === true));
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
  const located: BarrierBounds[] = [];
  const localUnresolved = new Set<number>();
  const localOrdered = new Set<number>();
  const unresolvedBlocks: PdfReadingPage['unresolved'] = page.unresolved;
  for (const unresolved of unresolvedBlocks) {
    if (!unresolved || !remaining.delete(unresolved.block)) {
      throw new QuestionSegmentationError('INVALID_PAGE');
    }
    const affected = unresolved.block.lines.filter(line => line.association === 'INCONCLUSIVE_CORRIDOR');
    if (affected.length) {
      if (unresolved.reason !== 'ANALYSIS_LIMIT' || unresolved.bandIndex !== null ||
          unresolved.block.lines.length !== 1) throw new QuestionSegmentationError('INVALID_PAGE');
      const geometry = bounds(affected[0].geometry.visibleBounds);
      if (geometry && affected[0].geometry.availability === 'COMPLETE') located.push(geometry);
      else unpositionedContent = true;
    } else if (unresolved.bandIndex === null) {
      unpositionedContent ||= /\S/u.test(unresolved.block.text);
    } else if (isBandIndex(unresolved.bandIndex, bands.length)) {
      if (bands[unresolved.bandIndex].localOnly) {
        const geometry = bounds(unresolved.block.geometry.visibleBounds);
        if (!geometry || unresolved.block.geometry.availability !== 'COMPLETE' ||
            (unresolved.reason !== 'OVERLAPPING_BLOCKS' && unresolved.reason !== 'UNCLEAR_ALIGNMENT')) {
          throw new QuestionSegmentationError('INVALID_PAGE');
        }
        localUnresolved.add(unresolved.bandIndex);
        located.push(geometry);
      } else {
        ambiguous.add(unresolved.bandIndex);
      }
    } else {
      throw new QuestionSegmentationError('INVALID_PAGE');
    }
  }
  let lastBand = -1;
  const ordered: PdfReadingPage['readingOrder'] = page.readingOrder;
  const scopeByLine = localBands.at(-1) ? new Map<ReconstructedPdfTextLine, OrderedPdfReadingBlock>() : undefined;
  for (const entry of ordered) {
    if (!entry || !remaining.delete(entry.block) || !isBandIndex(entry.bandIndex, bands.length) ||
        entry.bandIndex < lastBand || (entry.evidence !== 'GEOMETRIC' && entry.evidence !== 'HEURISTIC')) {
      throw new QuestionSegmentationError('INVALID_PAGE');
    }
    if (entry.block.lines.some(line => line.association === 'INCONCLUSIVE_CORRIDOR')) {
      throw new QuestionSegmentationError('INVALID_PAGE');
    }
    const band = bands[entry.bandIndex];
    if (!ambiguous.has(entry.bandIndex) && (band.kind === 'SPANNING'
      ? entry.columnIndex !== null
      : entry.columnIndex === null || !isBandIndex(entry.columnIndex, band.columns.length))) {
      throw new QuestionSegmentationError('INVALID_PAGE');
    }
    if (band.localOnly) localOrdered.add(entry.bandIndex);
    if (scopeByLine) for (const line of entry.block.lines) scopeByLine.set(line, entry);
    lastBand = entry.bandIndex;
  }
  if (remaining.size > 0 || localOrdered.size !== localBands.at(-1) ||
      localUnresolved.size !== localBands.at(-1)) {
    throw new QuestionSegmentationError('INVALID_PAGE');
  }

  const spatialBarriers = indexBarriers(located);
  const barriers = [0];
  for (const band of bands) {
    barriers.push(barriers[band.index] + (ambiguous.has(band.index) ? 1 : 0));
  }
  function crossesLocalScope(previous: ReconstructedPdfTextLine, current: ReconstructedPdfTextLine): boolean {
    if (!scopeByLine) return false;
    const first = scopeByLine.get(previous);
    const second = scopeByLine.get(current);
    if (!first || !second) return true;
    const low = Math.min(first.bandIndex, second.bandIndex);
    const high = Math.max(first.bandIndex, second.bandIndex);
    return low !== high ? localBands[high + 1] > localBands[low]
      : bands[low].localOnly === true && first.columnIndex !== second.columnIndex;
  }
  function crossesLocatedBarrier(previous: ReconstructedPdfTextLine, current: ReconstructedPdfTextLine,
    mayChangeColumn: boolean): boolean {
    if (crossesLocalScope(previous, current)) return true;
    if (!mayChangeColumn) {
      return blocksTransition(spatialBarriers, between(previous.geometry.visibleBounds, current.geometry.visibleBounds));
    }
    const first = bounds(previous.geometry.visibleBounds);
    const second = bounds(current.geometry.visibleBounds);
    let window = first && second && envelope(first, second);
    // Faixas horizontais disjuntas podem ser colunas. A transição pode
    // passar pelo fim de uma e pelo início da outra, independentemente dos rótulos recebidos.
    if (window && first && second && (first.right < second.left || second.right < first.left)) {
      window = { ...window, top: 0, bottom: 1 };
    }
    return blocksTransition(spatialBarriers, window);
  }
  return {
    ambiguousBand: index => ambiguous.has(index),
    unpositionedContent,
    onlyLocatedUncertainty: !unpositionedContent && located.length > 0 && located.length === unresolvedBlocks.length,
    crossesLocalScope,
    crossesLocatedBarrier,
    hasAmbiguousTail(last) {
      const box = bounds(last.block.geometry.visibleBounds);
      return unpositionedContent || localBands[bands.length] > localBands[last.bandIndex] ||
        barriers[bands.length] > barriers[last.bandIndex + 1] ||
        blocksTransition(spatialBarriers, box && { ...box, left: 0, right: 1, bottom: 1 });
    },
    canContinueWithinBlock(previous, current) {
      return !crossesLocatedBarrier(previous, current, false);
    },
    canContinue(previous, current) {
      if (unpositionedContent || barriers[current.bandIndex + 1] > barriers[previous.bandIndex] ||
          previous.block.direction !== current.block.direction ||
          Math.abs(previous.block.viewportAngle - current.block.viewportAngle) > Math.PI / 60) {
        return false;
      }
      if (crossesLocatedBarrier(previous.block.lines.at(-1)!, current.block.lines[0], true)) {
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
