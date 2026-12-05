import type { ContextLine, ContextPage } from './shared-context-input.ts';
import type { CrossPageBoundary } from './cross-page.types.ts';
import type { SharedContextBoundary } from './shared-context.types.ts';

const angleTolerance = Math.PI / 36;

function geometry(line: ContextLine) {
  const { viewportAngle, geometry } = line.unit.line;
  const bounds = geometry?.visibleBounds;
  return bounds && Number.isFinite(viewportAngle) && Math.abs(viewportAngle) <= angleTolerance &&
    [bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite) &&
    bounds.x >= 0 && bounds.y >= 0 && bounds.width > 0 && bounds.height > 0 ? bounds : null;
}

export function canOwnContextLine(page: ContextPage, line: ContextLine): boolean {
  const band = page.source.source.source.bands[line.unit.entry.bandIndex];
  return (page.reliable || !!page.localBarriers && !contextTransitionBlocked(page, line, line)) &&
    band?.kind !== 'AMBIGUOUS' && band?.direction !== 'MIXED' &&
    !!geometry(line) && line.pieces.length === 1 && line.pieces[0].owner.kind === 'UNASSOCIATED' &&
    !line.unit.line.separators.some(sep => sep.kind === 'AMBIGUOUS');
}

export function contextTransitionBlocked(page: ContextPage, previous: ContextLine, current: ContextLine): boolean {
  return previous.unit.line.pageNumber === current.unit.line.pageNumber &&
    !!page.localBarriers && !page.localBarriers.canContinueWithinBlock(previous.unit.line, current.unit.line);
}

export function sameContextRun(page: ContextPage, previous: ContextLine, current: ContextLine): boolean {
  if (previous === current) return true;
  const a = geometry(previous);
  const b = geometry(current);
  if (!a || !b || previous.unit.line.direction !== current.unit.line.direction ||
      contextTransitionBlocked(page, previous, current)) return false;
  const before = previous.unit.entry;
  const after = current.unit.entry;
  const bands = page.source.source.source.bands;
  const singleTransition = after.bandIndex === before.bandIndex + 1 &&
    bands[before.bandIndex]?.kind === 'SINGLE_COLUMN' && bands[after.bandIndex]?.kind === 'SINGLE_COLUMN';
  if (!singleTransition && (after.bandIndex !== before.bandIndex || after.columnIndex !== before.columnIndex)) return false;
  const overlap = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const maxGap = Math.min(0.07, Math.max(0.035, 3 * Math.max(a.height, b.height)));
  return b.y >= a.y - 0.008 && b.y - (a.y + a.height) <= maxGap &&
    (Math.abs(a.x - b.x) <= 0.075 || overlap >= 0.35 * Math.min(a.width, b.width));
}

export function contextHeadingNested(heading: ContextLine, next: ContextLine): boolean {
  const a = geometry(heading);
  const b = geometry(next);
  return heading.unit.line.pageNumber === next.unit.line.pageNumber &&
    heading.unit.entry.bandIndex === next.unit.entry.bandIndex &&
    heading.unit.entry.columnIndex === next.unit.entry.columnIndex && !!a && !!b &&
    (heading.unit.line.direction === 'rtl'
      ? (a.x + a.width) - (b.x + b.width) > 0.05
      : b.x - a.x > 0.05);
}

export function assessContextBoundary(
  source: CrossPageBoundary, from: ContextPage, previous: ContextLine, to: ContextPage, next: ContextLine | undefined,
  explicit: boolean,
): Pick<SharedContextBoundary, 'decision' | 'reason'> {
  if (to.pageNumber !== from.pageNumber + 1 || !from.reliable || !to.reliable || source.suspension ||
      source.evidence.some(value => value === 'SUSPENDED' || value === 'ALTERNATIVE_SUSPENSION' ||
        value === 'UNRELIABLE_ORDER' || value === 'PAGE_GAP' || value === 'EMPTY_PAGE' ||
        value === 'INVALID_STRATEGY' || value === 'AMBIGUOUS_PREFIX') ||
      source.prefixStop === 'AMBIGUOUS_PREFIX') {
    return { decision: 'NOT_EVALUABLE', reason: 'UPSTREAM_INTERRUPTION' };
  }
  if (!next || !canOwnContextLine(to, next) || !explicit) {
    return { decision: 'AMBIGUOUS', reason: 'INSUFFICIENT_CONTEXT_EVIDENCE' };
  }
  const a = geometry(previous);
  const b = geometry(next);
  const first = from.source.source.source.source.source.geometry;
  const second = to.source.source.source.source.source.geometry;
  const ratio = (first.orientedDimensions.width / first.orientedDimensions.height) /
    (second.orientedDimensions.width / second.orientedDimensions.height);
  if (!a || !b || first.rotation !== second.rotation || !Number.isFinite(ratio) || ratio < 2 / 3 || ratio > 1.5 ||
      previous.unit.line.direction !== next.unit.line.direction ||
      Math.abs(previous.unit.line.viewportAngle - next.unit.line.viewportAngle) > angleTolerance ||
      a.y + a.height < 0.60 || b.y > 0.34 ||
      Math.abs(a.x - b.x) > 0.10) {
    return { decision: 'NOT_EVALUABLE', reason: 'INCOMPATIBLE_LAYOUT' };
  }
  return { decision: 'CONTINUED', reason: 'EXPLICIT_CONTEXT_CONTINUATION' };
}
