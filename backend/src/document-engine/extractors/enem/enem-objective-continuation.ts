import type { IndexedCrossPage } from '../../segmentation/cross-page-input.ts';
import { continuationTarget, edgeSample, inspectBoundaryGeometry, isIndependentSection } from '../../segmentation/cross-page-policy.ts';
import type { CrossPageBoundary, CrossPageLine } from '../../segmentation/index.ts';

export interface ObjectiveContinuationOrigin {
  readonly line: CrossPageLine;
  readonly target: 'STEM' | 'ALTERNATIVE_BODY';
}

function sameLane(previous: CrossPageLine, next: CrossPageLine): boolean {
  const a = previous.unit;
  const b = next.unit;
  return a.entry.bandIndex === b.entry.bandIndex && a.entry.columnIndex === b.entry.columnIndex &&
    a.line.direction === b.line.direction && Number.isFinite(b.line.viewportAngle) &&
    Math.abs(a.line.viewportAngle - b.line.viewportAngle) <= Math.PI / 36;
}

/** Sem prefixo associado, só um delimitador anterior ao primeiro texto pode fechar a questão. */
export function hasObjectiveBoundaryStop(page: IndexedCrossPage | undefined, stop: 'NEW_QUESTION' | 'EXPLICIT_END'): boolean {
  if (!page || page.unresolved.length || page.source.source.source.kind === 'AMBIGUOUS') return false;
  let previous: CrossPageLine | undefined;
  for (const line of page.lines) {
    const { kind } = line.pieces[0].owner;
    if (kind === 'PERIPHERAL') continue;
    if (page.explicitEnds.has(line)) return stop === 'EXPLICIT_END';
    if (line.pieces.some(piece => piece.owner.kind === 'QUESTION_MARKER')) return stop === 'NEW_QUESTION';
    if (kind !== 'UNASSOCIATED' || (previous && !sameLane(previous, line)) || /\S/u.test(line.unit.line.text)) return false;
    previous = line;
  }
  return false;
}

/** Confere a envoltória estrutural. Um corte por alternativa ambígua pode reduzir o prefixo. */
export function validObjectivePrefix(
  from: IndexedCrossPage, to: IndexedCrossPage, origin: ObjectiveContinuationOrigin | undefined,
  start: number, end: number, boundary: CrossPageBoundary,
): boolean {
  if (!origin || origin.line.unit.line.pageNumber !== from.pageNumber ||
      from.unresolved.length || to.unresolved.length || from.source.source.source.kind === 'AMBIGUOUS' ||
      to.source.source.source.kind === 'AMBIGUOUS') return false;
  let first = -1;
  let limit = -1;
  let previous: CrossPageLine | undefined;
  let stop: CrossPageBoundary['prefixStop'];
  let meaningful = false;
  let lastWithin = -1;

  for (const [index, line] of to.lines.entries()) {
    const { kind } = line.pieces[0].owner;
    if (kind === 'PERIPHERAL') continue;
    if (to.explicitEnds.has(line)) {
      stop = 'EXPLICIT_END';
      break;
    }
    if (line.pieces.some(piece => piece.owner.kind === 'QUESTION_MARKER')) {
      stop = 'NEW_QUESTION';
      break;
    }
    if (kind !== 'UNASSOCIATED' || (previous && !sameLane(previous, line))) {
      stop = 'AMBIGUOUS_PREFIX';
      break;
    }
    const text = line.unit.line.text;
    if (isIndependentSection(text)) {
      stop = 'INDEPENDENT_SECTION';
      break;
    }
    if (first === -1) first = index;
    limit = index + 1;
    if (index < end) {
      lastWithin = limit;
      if (!meaningful && /\S/u.test(text)) {
        const geometry = inspectBoundaryGeometry(from, origin.line, to, line);
        const target = continuationTarget(edgeSample(text));
        if (geometry.includes('INCOMPATIBLE_LAYOUT') || (target && target !== origin.target)) return false;
        meaningful = true;
      }
    }
    previous = line;
  }

  if (first !== start || !meaningful || lastWithin !== end) return false;
  return end === limit ? boundary.prefixStop === stop : boundary.prefixStop === 'AMBIGUOUS_PREFIX';
}
