import { DOCUMENT_VALIDATION_LIMITS as LIMITS } from '../validators/document-validation-limits.ts';
import type { ReconstructedPdfTextBlock } from './pdf-text-reconstruction.types.ts';
import type { PdfReadingIssue } from './pdf-reading-layout.types.ts';

export const MAX_LAYOUT_STRIPS = 512;
const MAX_COLUMNS = 12;
const MAX_OVERLAP_CANDIDATES = 24;
const EPSILON = LIMITS.GEOMETRY_EPSILON;

export interface MeasuredReadingBlock {
  readonly block: ReconstructedPdfTextBlock;
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
  /** Altura local aproximada, em fração da dimensão Y da página. */
  readonly lineHeight: number;
  readonly heuristic: boolean;
}

interface Interval {
  min: number;
  max: number;
}

export interface ReadingLane {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  lineHeight: number;
  lineCount: number;
  readonly entries: MeasuredReadingBlock[];
  issue?: PdfReadingIssue;
}

export interface ReadingRun {
  minY: number;
  maxY: number;
  stripCount: number;
  readonly lanes: ReadingLane[];
  /** Intervalos livres compartilhados por todas as tiras da região. */
  gutters: Interval[];
  minimumGutter: number;
  issue?: PdfReadingIssue;
}

export function compareBlockIds(a: ReconstructedPdfTextBlock, b: ReconstructedPdfTextBlock): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function compareRows(a: MeasuredReadingBlock, b: MeasuredReadingBlock): number {
  return a.minY - b.minY || a.maxY - b.maxY || a.minX - b.minX || compareBlockIds(a.block, b.block);
}

function laneFor(entry: MeasuredReadingBlock): ReadingLane {
  return {
    minX: entry.minX, maxX: entry.maxX, minY: entry.minY, maxY: entry.maxY,
    lineHeight: entry.lineHeight, lineCount: entry.block.lines.length, entries: [entry],
  };
}

function appendLane(target: ReadingLane, source: ReadingLane): void {
  target.minX = Math.min(target.minX, source.minX);
  target.maxX = Math.max(target.maxX, source.maxX);
  target.minY = Math.min(target.minY, source.minY);
  target.maxY = Math.max(target.maxY, source.maxY);
  target.lineHeight = Math.min(target.lineHeight, source.lineHeight);
  target.lineCount += source.lineCount;
  for (const entry of source.entries) {
    target.entries.push(entry);
  }
}

function makeRun(strip: readonly MeasuredReadingBlock[], aspect: number): ReadingRun {
  let minY = strip[0].minY;
  let maxY = strip[0].maxY;
  let lineHeight = strip[0].lineHeight;
  for (const entry of strip) {
    minY = Math.min(minY, entry.minY);
    maxY = Math.max(maxY, entry.maxY);
    lineHeight = Math.min(lineHeight, entry.lineHeight);
  }
  // Limiar provisório em fração da largura, com componente métrica
  // em pontos físicos e limites relativos à página.
  const minimumGutter = Math.max(0.018, Math.min(0.045, 0.85 * lineHeight * aspect));
  const ordered = [...strip].sort((a, b) => a.minX - b.minX || a.maxX - b.maxX || compareRows(a, b));
  const lanes: ReadingLane[] = [laneFor(ordered[0])];
  const gutters: Interval[] = [];
  for (let index = 1; index < ordered.length; index++) {
    const entry = ordered[index];
    const last = lanes[lanes.length - 1];
    if (entry.minX - last.maxX >= minimumGutter) {
      if (lanes.length === MAX_COLUMNS) {
        const saturated = laneFor(strip[0]);
        for (let at = 1; at < strip.length; at++) {
          appendLane(saturated, laneFor(strip[at]));
        }
        return { minY, maxY, stripCount: 1, lanes: [saturated], gutters: [], minimumGutter, issue: 'ANALYSIS_LIMIT' };
      }
      gutters.push({ min: last.maxX, max: entry.minX });
      lanes.push(laneFor(entry));
    } else {
      appendLane(last, laneFor(entry));
    }
  }
  return { minY, maxY, stripCount: 1, lanes, gutters, minimumGutter };
}

function intersectGutters(first: ReadingRun, second: ReadingRun): Interval[] | null {
  if (first.gutters.length !== second.gutters.length) {
    return null;
  }
  const shared = first.gutters.map((gap, index) => ({
    min: Math.max(gap.min, second.gutters[index].min),
    max: Math.min(gap.max, second.gutters[index].max),
  }));
  const minimum = Math.max(first.minimumGutter, second.minimumGutter);
  return shared.every(gap => gap.max - gap.min >= minimum) ? shared : null;
}

function horizontalOverlap(first: ReadingLane, second: ReadingLane): number {
  const overlap = Math.min(first.maxX, second.maxX) - Math.max(first.minX, second.minX);
  return overlap / Math.min(first.maxX - first.minX, second.maxX - second.minX);
}

function nearInY(first: ReadingRun, second: ReadingRun): boolean {
  const localHeight = Math.max(first.lanes[0].lineHeight, second.lanes[0].lineHeight);
  return second.minY - first.maxY <= Math.max(0.025, Math.min(0.10, 4 * localHeight));
}

function joinRuns(first: ReadingRun, second: ReadingRun, shared: Interval[]): void {
  first.maxY = second.maxY;
  first.stripCount += second.stripCount;
  first.gutters = shared;
  first.minimumGutter = Math.max(first.minimumGutter, second.minimumGutter);
  first.lanes.forEach((lane, index) => appendLane(lane, second.lanes[index]));
}

function inspectLane(lane: ReadingLane): PdfReadingIssue | undefined {
  lane.entries.sort(compareRows);
  let active: MeasuredReadingBlock[] = [];
  let unclear = false;
  for (const entry of lane.entries) {
    active = active.filter(other => other.maxY - entry.minY >
      Math.min(EPSILON, 0.25 * Math.min(other.maxY - other.minY, entry.maxY - entry.minY)));
    if (active.length >= MAX_OVERLAP_CANDIDATES) {
      return 'ANALYSIS_LIMIT';
    }
    for (const other of active) {
      if (Math.min(other.maxX, entry.maxX) - Math.max(other.minX, entry.minX) >
          Math.min(EPSILON, 0.25 * Math.min(other.maxX - other.minX, entry.maxX - entry.minX))) {
        return 'OVERLAPPING_BLOCKS';
      }
      unclear = true;
    }
    active.push(entry);
  }
  return unclear ? 'UNCLEAR_ALIGNMENT' : undefined;
}

function supportedColumns(run: ReadingRun): boolean {
  if (run.lanes.some(lane => lane.maxX - lane.minX < 0.065 || lane.lineCount < 2)) {
    return false;
  }
  if (run.stripCount >= 2) {
    return true;
  }
  // Um único agrupamento vertical exige coexistência comparável a mais de
  // uma linha. Um par de rótulos lado a lado não confirma uma separação.
  for (let index = 1; index < run.lanes.length; index++) {
    const left = run.lanes[index - 1];
    const right = run.lanes[index];
    const overlap = Math.min(left.maxY, right.maxY) - Math.max(left.minY, right.minY);
    const minimum = Math.max(
      1.5 * Math.min(left.lineHeight, right.lineHeight),
      0.30 * Math.min(left.maxY - left.minY, right.maxY - right.minY),
    );
    if (overlap + EPSILON < minimum) {
      return false;
    }
  }
  return true;
}

/** Um vão confirmado pode isolar uma pista mesmo quando outra contém sobreposição. */
export function hasIndependentLanes(run: ReadingRun): boolean {
  return (run.issue === 'OVERLAPPING_BLOCKS' || run.issue === 'UNCLEAR_ALIGNMENT') &&
    run.gutters.length > 0 && supportedColumns(run) && run.lanes.some(lane => !lane.issue) &&
    // Sem a ordem da pista oposta, exija duas transições de linha na sequência própria.
    run.lanes.every(lane => lane.issue || lane.lineCount >= 3) &&
    run.lanes.every(lane => lane.issue !== 'ANALYSIS_LIMIT' && lane.entries.every(entry => !entry.heuristic));
}

/** Uma varredura em Y separa ocupações disjuntas. A projeção em X encontra seus vãos. */
export function findReadingRuns(entries: readonly MeasuredReadingBlock[], aspect: number): ReadingRun[] | null {
  const strips: MeasuredReadingBlock[][] = [];
  let end = -Infinity;
  for (const entry of [...entries].sort(compareRows)) {
    if (end - entry.minY <= Math.min(EPSILON, 0.25 * (entry.maxY - entry.minY))) {
      if (strips.length >= MAX_LAYOUT_STRIPS) {
        return null;
      }
      strips.push([]);
      end = entry.maxY;
    }
    strips[strips.length - 1].push(entry);
    end = Math.max(end, entry.maxY);
  }

  const runs: ReadingRun[] = [];
  for (const strip of strips) {
    const run = makeRun(strip, aspect);
    const previous = runs.at(-1);
    const shared = previous && run.gutters.length > 0 && intersectGutters(previous, run);
    if (previous && shared && !previous.issue && !run.issue && nearInY(previous, run)) {
      joinRuns(previous, run, shared);
    } else {
      runs.push(run);
    }
  }
  for (const run of runs) {
    if (run.issue) continue;
    for (const lane of run.lanes) {
      lane.issue = inspectLane(lane);
      run.issue ??= lane.issue;
    }
    if (!run.issue && run.gutters.length > 0 && !supportedColumns(run)) {
      run.issue = 'INSUFFICIENT_COLUMN_EVIDENCE';
    }
  }
  return runs;
}

/** Distingue faixas que cobrem as pistas e cruzamentos apenas parciais. */
export function acrossGutters(single: ReadingRun, columns: ReadingRun): 'SINGLE' | 'SPANNING' | 'CROSSING' {
  const lane = single.lanes[0];
  const intersects = columns.gutters.some(gap => lane.maxX > gap.min + EPSILON && lane.minX < gap.max - EPSILON);
  if (!intersects) {
    return 'SINGLE';
  }
  const spans = columns.gutters.every(gap => lane.minX < gap.min - EPSILON && lane.maxX > gap.max + EPSILON);
  if (spans && columns.lanes.every(column =>
    Math.min(column.maxX, lane.maxX) - Math.max(column.minX, lane.minX) >= 0.15 * (column.maxX - column.minX))) {
    return 'SPANNING';
  }
  return 'CROSSING';
}

export function compactSingleRuns(first: ReadingRun, second: ReadingRun): boolean {
  // Faixas simples claramente disjuntas em X podem ser colunas escalonadas.
  const overlap = horizontalOverlap(first.lanes[0], second.lanes[0]);
  if (!nearInY(first, second)) {
    return false;
  }
  if (overlap < 0.25) {
    first.issue = 'UNCLEAR_ALIGNMENT';
    second.issue = 'UNCLEAR_ALIGNMENT';
    return false;
  }
  joinRuns(first, second, []);
  return true;
}

export function stableColumnCount(runs: readonly ReadingRun[]): number | null {
  const [first] = runs;
  if (!first) {
    return null;
  }
  let shared = first.gutters;
  let minimumGutter = first.minimumGutter;
  for (let index = 1; index < runs.length; index++) {
    const intersection = intersectGutters({ ...first, gutters: shared, minimumGutter }, runs[index]);
    if (!intersection) {
      return null;
    }
    shared = intersection;
    minimumGutter = Math.max(minimumGutter, runs[index].minimumGutter);
  }
  return first.lanes.length;
}
