import type { ReconstructedPdfTextBlock } from './pdf-text-reconstruction.types.ts';
import type { MeasuredTextLine, ReportReconstructionDiagnostic } from './pdf-text-lines.ts';
import { aggregateGeometry, MetricCandidateIndex } from './text-reconstruction-geometry.ts';

function aligned(first: MeasuredTextLine, second: MeasuredTextLine): boolean {
  const height = Math.min(first.height, second.height);
  const overlap = Math.min(first.end, second.end) - Math.max(first.start, second.start);
  return first.line.direction === second.line.direction &&
    Math.cos(first.line.viewportAngle - second.line.viewportAngle) >= Math.cos(Math.PI / 90) &&
    Math.max(first.height, second.height) <= 1.5 * height &&
    Math.abs(first.leading - second.leading) <= 1.25 * height &&
    overlap > 0 && overlap >= 0.65 * Math.min(first.end - first.start, second.end - second.start);
}

function adjacent(first: MeasuredTextLine, second: MeasuredTextLine): boolean {
  if (!aligned(first, second)) {
    return false;
  }
  const height = Math.min(first.height, second.height);
  // Mede a separação nos dois extremos da região longitudinal compartilhada.
  for (const along of [Math.max(first.start, second.start), Math.min(first.end, second.end)]) {
    const gap = second.cross - first.cross +
      (along - second.leading) * second.slope - (along - first.leading) * first.slope;
    if (gap < 0.55 * height || gap > 1.65 * height) {
      return false;
    }
  }
  return true;
}

interface Neighbors {
  readonly previous?: MeasuredTextLine;
  readonly next?: MeasuredTextLine;
}

function getNeighbors(lines: readonly MeasuredTextLine[], report: ReportReconstructionDiagnostic) {
  const index = new MetricCandidateIndex<MeasuredTextLine>();
  for (const line of lines) {
    if (!line.isolated) {
      index.insert(line, line.height, [{ x: line.leading, y: line.cross }]);
    }
  }
  const neighbors = new Map<MeasuredTextLine, Neighbors>();
  for (const line of lines) {
    if (line.isolated) {
      continue;
    }
    const candidates = index.find({ x: line.leading, y: line.cross }, line.height, 1.25 * line.height, 1.9 * line.height);
    if (!candidates) {
      report('BLOCK_CANDIDATE_LIMIT', line.sourceIndex, line.line.id);
      continue;
    }
    let previous: MeasuredTextLine | undefined;
    let next: MeasuredTextLine | undefined;
    let ambiguous = false;
    for (const candidate of candidates) {
      if (candidate.cross < line.cross && adjacent(candidate, line)) {
        ambiguous ||= previous !== undefined;
        previous = candidate;
      } else if (candidate.cross > line.cross && adjacent(line, candidate)) {
        ambiguous ||= next !== undefined;
        next = candidate;
      }
    }
    if (ambiguous) {
      report('AMBIGUOUS_BLOCK', line.sourceIndex, line.line.id);
    } else {
      neighbors.set(line, { previous, next });
    }
  }
  return neighbors;
}

interface IndexedBlock {
  readonly sourceIndex: number;
  readonly block: ReconstructedPdfTextBlock;
}

export function reconstructTextBlocks(
  measuredLines: readonly MeasuredTextLine[],
  pageNumber: number,
  report: ReportReconstructionDiagnostic,
): IndexedBlock[] {
  const ordered = [...measuredLines].sort((first, second) =>
    first.cross - second.cross || first.leading - second.leading || first.sourceIndex - second.sourceIndex);
  const neighbors = getNeighbors(ordered, report);
  const visited = new Set<MeasuredTextLine>();
  const blocks: IndexedBlock[] = [];
  for (const seed of ordered) {
    if (visited.has(seed)) {
      continue;
    }
    let sourceIndex = seed.sourceIndex;
    const lines = [seed.line];
    visited.add(seed);
    let last = seed;
    let next = neighbors.get(last)?.next;
    // Exige vizinhança única e recíproca, com alinhamento à linha inicial.
    while (next && neighbors.get(next)?.previous === last) {
      if (!aligned(seed, next)) {
        report('AMBIGUOUS_BLOCK', next.sourceIndex, next.line.id);
        break;
      }
      visited.add(next);
      sourceIndex = Math.min(sourceIndex, next.sourceIndex);
      lines.push(next.line);
      last = next;
      next = neighbors.get(last)?.next;
    }
    blocks.push({
      sourceIndex,
      block: {
        id: `p${pageNumber}-b${sourceIndex}`,
        pageNumber,
        direction: seed.line.direction,
        viewportAngle: seed.line.viewportAngle,
        lines,
        text: lines.map(line => line.text).join('\n'),
        geometry: aggregateGeometry(lines, line => line.geometry),
      },
    });
  }
  return blocks;
}
