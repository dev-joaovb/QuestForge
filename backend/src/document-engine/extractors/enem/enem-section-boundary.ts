import type { CrossPageBoundary, SharedContextConsolidation, SharedContextLine } from '../../segmentation/index.ts';
import type { EnemObjectiveQuestion } from './enem-objective.types.ts';

type Page = SharedContextConsolidation['pages'][number];

export function hasSectionReadingOrder(page: Page): boolean {
  const reading = page.source.source.source;
  return reading.kind !== 'AMBIGUOUS' && reading.kind !== 'EMPTY' &&
    page.unresolved.length === 0 && !page.unassigned.some(({ item }) => /\S/u.test(item.source.text));
}

export function isSectionPeriphery(line: SharedContextLine): boolean {
  return line.pieces.every(({ owner }) => owner.kind === 'PERIPHERAL') || !line.unit.line.text.trim();
}

export function endsQuestionAtNextPage(boundary: CrossPageBoundary, anchor: EnemObjectiveQuestion['anchor']): boolean {
  if (boundary.toPage !== boundary.fromPage + 1 || boundary.question !== anchor || boundary.suspension) return false;
  if (boundary.decision === 'REJECTED') {
    return boundary.evidence.length === 1 && boundary.evidence[0] === 'NEW_QUESTION';
  }
  return boundary.decision === 'CONTINUED' && boundary.prefixStop === 'NEW_QUESTION' &&
    boundary.evidence.includes('COMPATIBLE_LAYOUT') && !boundary.evidence.includes('LAYOUT_CHANGED');
}

export function continuesLanguageSection(
  previousPage: Page, page: Page, previous: EnemObjectiveQuestion, next: EnemObjectiveQuestion,
): boolean {
  if (previous.number === null || next.number !== previous.number + 1 ||
      (previous.number <= 5 && next.number > 5) || previous.continuity.end !== 'NEXT_QUESTION' ||
      previous.area !== 'LINGUAGENS' || next.area !== previous.area ||
      !previous.areaEvidence || next.areaEvidence !== previous.areaEvidence || next.day !== previous.day ||
      !hasSectionReadingOrder(previousPage)) return false;

  const from = previousPage.source.source.source;
  const to = page.source.source.source;
  const oldGeometry = from.source.source.geometry;
  const newGeometry = to.source.source.geometry;
  const a = previous.marker.source.unit;
  const b = next.marker.source.unit;
  const oldBand = from.bands[a.entry.bandIndex];
  const newBand = to.bands[b.entry.bandIndex];
  const first = a.line.geometry.visibleBounds;
  const last = b.line.geometry.visibleBounds;
  const oldAspect = oldGeometry.orientedDimensions.width / oldGeometry.orientedDimensions.height;
  const newAspect = newGeometry.orientedDimensions.width / newGeometry.orientedDimensions.height;

  return oldGeometry.rotation === newGeometry.rotation &&
    Math.max(oldAspect / newAspect, newAspect / oldAspect) <= 1.1 &&
    !!oldBand && !!newBand && oldBand.kind === newBand.kind &&
    oldBand.columns.length === newBand.columns.length && a.entry.columnIndex === b.entry.columnIndex &&
    a.line.direction === b.line.direction && Math.abs(a.line.viewportAngle - b.line.viewportAngle) <= Math.PI / 60 &&
    !!first && !!last && first.width > 0 && last.width > 0 && Math.abs(first.x - last.x) <= 0.075;
}
