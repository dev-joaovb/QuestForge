import { DOCUMENT_VALIDATION_LIMITS as LIMITS } from '../validators/document-validation-limits.ts';
import type { PdfTextReconstructionDiagnosticCode, PdfTextSeparator, ReconstructedPdfTextLine } from './pdf-text-reconstruction.types.ts';
import {
  MetricCandidateIndex,
  aggregateGeometry,
  dot,
  itemGeometry,
  offset,
  overlapsAcross,
  type MeasuredBaseline,
  type MeasuredTextItem,
  type MetricFrame,
} from './text-reconstruction-geometry.ts';
import { findExplicitSpaces, inferSeparator } from './pdf-text-spacing.ts';
import type { NormalizedPdfTextItem } from './pdf-spatial-normalization.types.ts';

export type ReportReconstructionDiagnostic = (
  code: PdfTextReconstructionDiagnosticCode, sourceIndex: number, lineId?: string,
) => void;

interface LineDraft {
  readonly seed: MeasuredTextItem;
  last: MeasuredTextItem;
  readonly fragments: MeasuredTextItem[];
  readonly gaps: number[];
  readonly isolated: boolean;
  keys: readonly string[];
  firstSourceIndex: number;
}

export interface MeasuredTextLine {
  readonly line: ReconstructedPdfTextLine;
  readonly sourceIndex: number;
  readonly height: number;
  readonly start: number;
  readonly end: number;
  readonly leading: number;
  readonly cross: number;
  readonly slope: number;
  readonly isolated: boolean;
}

type LineConflict = 'BASELINE_DRIFT' | 'MIXED_DIRECTION' | 'OVERLAPPING_ITEMS' | 'EOL_CONFLICT';

interface Interval {
  readonly min: number;
  readonly max: number;
}

interface RowFragment {
  readonly item: MeasuredTextItem;
  readonly box: Interval;
}

interface RowGap {
  readonly left: MeasuredTextItem;
  readonly right: MeasuredTextItem;
  readonly horizontal: Interval;
  readonly vertical: Interval;
  readonly height: number;
  readonly broad: boolean;
}

interface BaselineRow {
  readonly y: number;
  readonly gaps: readonly RowGap[];
  readonly occupied: readonly Interval[];
}

type CorridorDecision = 'SEPARATED' | 'INCONCLUSIVE';

// As duas tolerâncias usam a escala do ajuste de linha e da análise de bandas.
const BASELINE_TOLERANCE = 0.24;
const MIN_SHARED_GAP = 0.85;
const SUPPORT_RADIUS = 4;
const MIN_SIDE_ADVANCE = 4;
// Limites por corredor-alvo. A quantidade de apoios não é o orçamento de busca.
const MAX_VISITED_ROWS = 64;
const MAX_VISITED_INTERVALS = 512;
const MAX_ADMISSIBLE_SUPPORTS = 24;
const MAX_BARRIER_NODES = 512;

interface OccupiedBox {
  readonly x: Interval;
  readonly y: Interval;
}

interface BarrierNode extends OccupiedBox {
  readonly children?: readonly [BarrierNode, BarrierNode];
}

function cover(a: Interval, b: Interval): Interval {
  return { min: Math.min(a.min, b.min), max: Math.max(a.max, b.max) };
}

function indexBarriers(items: readonly NormalizedPdfTextItem[], dimensions: { width: number; height: number }):
BarrierNode | undefined {
  const boxes: BarrierNode[] = [];
  for (const { bounds, source } of items) {
    if (bounds.kind !== 'APPROXIMATE' || !bounds.visibleBounds || !/[^\s\p{Cf}]/u.test(source.text)) continue;
    const { x, y, width, height } = bounds.visibleBounds;
    const box = {
      x: { min: x * dimensions.width, max: (x + width) * dimensions.width },
      y: { min: y * dimensions.height, max: (y + height) * dimensions.height },
    };
    if ([box.x.min, box.x.max, box.y.min, box.y.max].every(Number.isFinite) &&
        box.x.min < box.x.max && box.y.min < box.y.max) boxes.push(box);
  }
  boxes.sort((a, b) => a.y.min - b.y.min || a.y.max - b.y.max || a.x.min - b.x.min || a.x.max - b.x.max);
  function build(start: number, end: number): BarrierNode {
    if (end - start === 1) return boxes[start];
    const middle = Math.floor((start + end) / 2);
    const left = build(start, middle);
    const right = build(middle, end);
    return { x: cover(left.x, right.x), y: cover(left.y, right.y), children: [left, right] };
  }
  return boxes.length ? build(0, boxes.length) : undefined;
}

function clearPath(index: BarrierNode | undefined, corridor: Interval, path: Interval, minimum: number,
  epsilon: number, budget: { nodes: number }): Interval[] | undefined {
  const stack = index ? [index] : [];
  const occupied: Interval[] = [];
  while (stack.length) {
    if (++budget.nodes > MAX_BARRIER_NODES) return;
    const node = stack.pop()!;
    const x = intersect(node.x, corridor);
    const y = intersect(node.y, path);
    if (x.max - x.min <= epsilon || y.max - y.min <= epsilon) continue;
    if (node.children) {
      stack.push(node.children[1], node.children[0]);
    } else {
      if (x.min <= corridor.min && x.max >= corridor.max) return [];
      occupied.push(x);
    }
  }
  // A faixa livre deve subsistir em toda a extensão vertical da prova.
  occupied.sort((a, b) => a.min - b.min || a.max - b.max);
  const open: Interval[] = [];
  let start = corridor.min;
  for (const box of occupied) {
    if (box.min - start >= minimum) open.push({ min: start, max: box.min });
    start = Math.max(start, box.max);
  }
  if (corridor.max - start >= minimum) open.push({ min: start, max: corridor.max });
  return open;
}

function intersect(a: Interval, b: Interval): Interval {
  return { min: Math.max(a.min, b.min), max: Math.min(a.max, b.max) };
}

function after(intervals: readonly Interval[], start: number): number {
  let lo = 0;
  let hi = intervals.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (intervals[mid].max <= start) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function gapBetween(first: RowFragment, next: RowFragment, markers: readonly MeasuredBaseline[]): RowGap | undefined {
  const left = first.item;
  const right = next.item;
  const height = Math.min(left.height, right.height);
  const horizontal = { min: first.box.max, max: next.box.min };
  if (horizontal.max - horizontal.min < MIN_SHARED_GAP * height || !left.vertices || !right.vertices ||
      left.direction !== right.direction || Math.max(left.height, right.height) > 1.8 * height ||
      !left.item.source.text.trim() || !right.item.source.text.trim() ||
      /\s$/u.test(left.item.source.text) || /^\s/u.test(right.item.source.text)) return;
  if (markers.length) {
    const spaces = findExplicitSpaces(markers, left, right, offset(right.start, left.end, left.frame.along));
    if (typeof spaces === 'string' || spaces.length) return;
  }
  const ys = [...left.vertices, ...right.vertices].map(point => point.y);
  return {
    left, right, height, horizontal, vertical: { min: Math.min(...ys), max: Math.max(...ys) },
    broad: Math.min(first.box.max - first.box.min, next.box.max - next.box.min) >= MIN_SIDE_ADVANCE * height,
  };
}

function baselineRows(fragments: readonly MeasuredTextItem[], markers: readonly MeasuredBaseline[],
  predecessors: Map<MeasuredTextItem, MeasuredTextItem>): BaselineRow[] {
  const sorted = [...fragments].sort((a, b) => a.start.y - b.start.y || a.start.x - b.start.x ||
    a.item.source.sourceIndex - b.item.source.sourceIndex);
  const rows: BaselineRow[] = [];
  for (let first = 0; first < sorted.length;) {
    const seed = sorted[first];
    const row: RowFragment[] = [];
    let end = first;
    for (; end < sorted.length; end++) {
      const item = sorted[end];
      if (item.start.y - seed.start.y > BASELINE_TOLERANCE * Math.min(seed.height, item.height)) break;
      const xs = item.vertices?.map(point => point.x) ?? [item.start.x, item.end.x];
      row.push({ item, box: { min: Math.min(...xs), max: Math.max(...xs) } });
    }
    row.sort((a, b) => a.box.min - b.box.min || b.box.max - a.box.max ||
      a.item.item.source.sourceIndex - b.item.item.source.sourceIndex);
    const gaps: RowGap[] = [];
    const occupied: Interval[] = [];
    let edge = row[0];
    for (const fragment of row) {
      if (fragment !== edge && typeof fit(edge.item, edge.item, fragment.item) === 'number') {
        predecessors.set(fragment.item, edge.item);
      }
      if (fragment.box.min > edge.box.max) {
        const gap = gapBetween(edge, fragment, markers);
        if (gap) gaps.push(gap);
      }
      if (fragment.box.max > edge.box.max) edge = fragment;
      // Espaços, marcas de formatação e geometria ausente não formam barreiras.
      if (!fragment.item.vertices || !/[^\s\p{Cf}]/u.test(fragment.item.item.source.text)) continue;
      const last = occupied.at(-1);
      if (last && fragment.box.min <= last.max) {
        occupied[occupied.length - 1] = { min: last.min, max: Math.max(last.max, fragment.box.max) };
      } else {
        occupied.push(fragment.box);
      }
    }
    rows.push({ y: seed.start.y, gaps, occupied });
    first = end;
  }
  return rows;
}

function compatible(a: RowGap, b: RowGap, distance: number): boolean {
  const min = Math.min(a.height, b.height);
  const max = Math.max(a.height, b.height);
  if (!b.broad || a.left.direction !== b.left.direction ||
      max > 1.8 * min || distance < max || distance > SUPPORT_RADIUS * min) return false;
  const center = (box: Interval) => box.min + (box.max - box.min) / 2;
  if (Math.abs(center(a.horizontal) - center(b.horizontal)) > a.height) return false;
  const left = [a.left.item.source.sourceIndex, b.left.item.source.sourceIndex];
  const right = [a.right.item.source.sourceIndex, b.right.item.source.sourceIndex];
  return Math.max(...left) < Math.min(...right) || Math.max(...right) < Math.min(...left);
}

function independent(a: RowGap, b: RowGap): boolean {
  const overlap = intersect(a.vertical, b.vertical);
  return overlap.max - overlap.min <= LIMITS.GEOMETRY_EPSILON * Math.min(a.height, b.height);
}

interface Support {
  readonly gap: RowGap;
  readonly corridor: Interval;
  readonly row: number;
}

function decideCorridor(target: RowGap, rowIndex: number, rows: readonly BaselineRow[],
  barriers: BarrierNode | undefined): CorridorDecision | undefined {
  const origin = rows[rowIndex].y;
  const minimum = MIN_SHARED_GAP * target.height;
  const directions = [-1, 1].map(step => ({ step, at: rowIndex + step, open: [target.horizontal] }));
  const supports: Support[] = [];
  const barrierBudget = { nodes: 0 };
  let visits = 0;
  let intervals = 0;
  while (true) {
    const active = directions.filter(d => d.open.length && rows[d.at] &&
      Math.abs(rows[d.at].y - origin) <= SUPPORT_RADIUS * target.height);
    const next = active.reduce<(typeof active)[number] | undefined>((nearest, d) =>
      !nearest || Math.abs(rows[d.at].y - origin) < Math.abs(rows[nearest.at].y - origin) ? d : nearest, undefined);
    if (!next) return;
    if (++visits > MAX_VISITED_ROWS) return 'INCONCLUSIVE';
    const row = rows[next.at];
    const distance = Math.abs(row.y - origin);
    const open: Interval[] = [];
    for (const free of next.open) {
      // Cada faixa tem vãos disjuntos e ordenados. O índice local evita
      // contabilizar todos os outros corredores da página em cada consulta.
      let lo = 0;
      let hi = row.gaps.length;
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (row.gaps[mid].horizontal.max <= free.min) lo = mid + 1;
        else hi = mid;
      }
      for (let i = lo; i < row.gaps.length && row.gaps[i].horizontal.min < free.max; i++) {
        if (++intervals > MAX_VISITED_INTERVALS) return 'INCONCLUSIVE';
        const gap = row.gaps[i];
        if (!compatible(target, gap, distance) || !independent(target, gap)) continue;
        const corridor = intersect(free, gap.horizontal);
        const width = MIN_SHARED_GAP * Math.max(target.height, gap.height);
        if (corridor.max - corridor.min < width) continue;
        // A linha de base não limita a caixa: uma faixa ainda não visitada
        // pode ocupar a região entre o alvo e este apoio.
        const verified = clearPath(barriers, corridor, { min: Math.min(origin, row.y), max: Math.max(origin, row.y) },
          width, LIMITS.GEOMETRY_EPSILON * Math.min(target.height, gap.height), barrierBudget);
        if (!verified) return 'INCONCLUSIVE';
        for (const openCorridor of verified) {
          if (target.broad || supports.some(other => {
            const common = intersect(openCorridor, other.corridor);
            return other.row !== next.at && independent(gap, other.gap) &&
              common.max - common.min >=
              MIN_SHARED_GAP * Math.max(target.height, gap.height, other.gap.height);
          })) return 'SEPARATED';
          if (supports.length === MAX_ADMISSIBLE_SUPPORTS) return 'INCONCLUSIVE';
          supports.push({ gap, corridor: openCorridor, row: next.at });
        }
      }
      // Uma ocupação significativa desta faixa restringe o caminho para
      // faixas seguintes. Uma ocupação parcial pode deixar um corredor útil.
      let start = free.min;
      for (let i = after(row.occupied, start); i < row.occupied.length && row.occupied[i].min < free.max; i++) {
        if (++intervals > MAX_VISITED_INTERVALS) return 'INCONCLUSIVE';
        const obstacle = row.occupied[i];
        if (obstacle.min - start >= minimum) open.push({ min: start, max: obstacle.min });
        start = Math.max(start, obstacle.max);
      }
      if (free.max - start >= minimum) open.push({ min: start, max: free.max });
    }
    next.open = open;
    next.at += next.step;
  }
}

/** A mesma decisão espacial vale para o produtor e a materialização de referência. */
function corroboratedBreaks(
  fragments: readonly MeasuredTextItem[], markers: readonly MeasuredBaseline[], frame: MetricFrame,
  barrierItems: readonly NormalizedPdfTextItem[], dimensions: { width: number; height: number },
  predecessors: Map<MeasuredTextItem, MeasuredTextItem>,
): ReadonlyMap<MeasuredTextItem, { left: MeasuredTextItem; decision: CorridorDecision }> {
  const breaks = new Map<MeasuredTextItem, { left: MeasuredTextItem; decision: CorridorDecision }>();
  if (frame.along.x !== 1 || frame.along.y !== 0 || fragments.length < 4) return breaks;
  const rows = baselineRows(fragments, markers, predecessors);
  if (!rows.some(row => row.gaps.length)) return breaks;
  const barriers = indexBarriers(barrierItems, dimensions);
  for (const [index, row] of rows.entries()) {
    for (const gap of row.gaps) {
      // Vãos maiores podem corroborar a vizinhança, mas já não são alvo
      // de uma junção longitudinal e não precisam de consulta própria.
      if (offset(gap.right.start, gap.left.end, gap.left.frame.along) > 1.35 * gap.height) continue;
      const decision = decideCorridor(gap, index, rows, barriers);
      if (decision) breaks.set(gap.right, { left: gap.left, decision });
    }
  }
  return breaks;
}

function fit(seed: MeasuredTextItem, last: MeasuredTextItem, fragment: MeasuredTextItem): number | LineConflict | null {
  const height = Math.min(seed.height, last.height, fragment.height);
  if (Math.max(seed.height, last.height, fragment.height) > 1.8 * height ||
      dot(seed.frame.along, fragment.frame.along) < Math.cos(Math.PI / 90)) {
    return null;
  }

  const hasBothBoxes = !!last.vertices && !!fragment.vertices;
  const band = (hasBothBoxes ? 0.24 : 0.14) * height;
  const across = seed.frame.across;
  if (Math.abs(offset(fragment.start, last.end, across)) > band || !overlapsAcross(last, fragment, across)) {
    return null;
  }

  const gap = offset(fragment.start, last.end, seed.frame.along);
  if (gap > (hasBothBoxes ? 1.35 : 0.85) * height) {
    return null;
  }
  if (gap < -LIMITS.GEOMETRY_EPSILON * height) {
    return 'OVERLAPPING_ITEMS';
  }
  // A referência inicial permanece fixa, inclusive para o extremo do novo item.
  if (Math.abs(offset(fragment.start, seed.start, across)) > band ||
      Math.abs(offset(fragment.end, seed.start, across)) > band) {
    return 'BASELINE_DRIFT';
  }
  if (seed.direction !== fragment.direction) {
    return 'MIXED_DIRECTION';
  }
  // A busca segue o eixo geométrico. O fim lógico de RTL fica no lado oposto.
  if ((seed.direction === 'ltr' ? last : fragment).item.source.hasEOL) {
    return 'EOL_CONFLICT';
  }
  return Math.max(0, gap);
}

function finishLine(
  draft: LineDraft,
  frame: MetricFrame,
  pageNumber: number,
  spaces: readonly (readonly MeasuredBaseline[] | null)[],
  report: ReportReconstructionDiagnostic,
  inconclusive: ReadonlySet<MeasuredTextItem>,
): MeasuredTextLine {
  const { direction } = draft.seed;
  const rtl = direction === 'rtl';
  const id = `p${pageNumber}-l${draft.firstSourceIndex}`;
  const items = [];
  const separators: PdfTextSeparator[] = [];
  const text: string[] = [];
  for (let index = 0; index < draft.fragments.length; index++) {
    const originalIndex = rtl ? draft.fragments.length - 1 - index : index;
    const fragment = draft.fragments[originalIndex];
    if (index > 0) {
      const previousIndex = rtl ? originalIndex + 1 : originalIndex - 1;
      const gapIndex = Math.min(previousIndex, originalIndex);
      const candidates = spaces[gapIndex];
      const explicit = candidates ?? [];
      for (let position = 0; position < explicit.length; position++) {
        const marker = explicit[rtl ? explicit.length - 1 - position : position].item;
        separators.push({ beforeSourceIndex: marker.source.sourceIndex, kind: 'EXPLICIT_WHITESPACE', text: '' });
        items.push(marker);
        text.push(marker.source.text);
      }
      const beforeSourceIndex = fragment.item.source.sourceIndex;
      const join: PdfTextSeparator = candidates === null
        ? { beforeSourceIndex, kind: 'AMBIGUOUS', text: '' }
        : explicit.length > 0
          ? { beforeSourceIndex, kind: 'EXPLICIT_WHITESPACE', text: '' }
          : inferSeparator(draft.fragments[previousIndex], fragment, draft.gaps[gapIndex]);
      separators.push(join);
      text.push(join.text);
      if (join.kind === 'AMBIGUOUS') {
        report('AMBIGUOUS_SPACING', join.beforeSourceIndex, id);
      }
    }
    items.push(fragment.item);
    text.push(fragment.item.source.text);
  }

  const start = dot(draft.seed.start, frame.along);
  const end = dot(draft.last.end, frame.along);
  const leading = rtl ? draft.last.end : draft.seed.start;
  const uncertain = draft.fragments.some(fragment => inconclusive.has(fragment));
  return {
    line: {
      id,
      pageNumber,
      direction,
      viewportAngle: draft.seed.angle,
      ...(uncertain && { association: 'INCONCLUSIVE_CORRIDOR' as const }),
      items,
      separators,
      text: text.join(''),
      geometry: aggregateGeometry(items, itemGeometry),
    },
    sourceIndex: draft.firstSourceIndex,
    height: draft.seed.height,
    start,
    end,
    leading: dot(leading, frame.along),
    cross: dot(leading, frame.across),
    slope: dot(draft.seed.frame.along, frame.across) / dot(draft.seed.frame.along, frame.along),
    isolated: draft.isolated || uncertain,
  };
}

export function reconstructTextLines(
  fragments: MeasuredTextItem[],
  markers: readonly MeasuredBaseline[],
  assignedMarkers: Set<MeasuredBaseline>,
  frame: MetricFrame,
  pageNumber: number,
  report: ReportReconstructionDiagnostic,
  barrierItems: readonly NormalizedPdfTextItem[],
  dimensions: { width: number; height: number },
): MeasuredTextLine[] {
  const ordered = fragments.map(fragment => ({
    fragment,
    start: dot(fragment.start, frame.along),
    cross: dot(fragment.start, frame.across),
  }));
  ordered.sort((first, second) => first.start - second.start || first.cross - second.cross ||
    first.fragment.item.source.sourceIndex - second.fragment.item.source.sourceIndex);

  const predecessors = new Map<MeasuredTextItem, MeasuredTextItem>();
  const breaks = corroboratedBreaks(fragments, markers, frame, barrierItems, dimensions, predecessors);
  const dependentByItem = new Map<MeasuredTextItem, MeasuredTextItem[]>();
  function relate(left: MeasuredTextItem, right: MeasuredTextItem): void {
    const cut = breaks.get(right);
    if (cut?.decision === 'SEPARATED' && left.end.x <= cut.left.end.x) return;
    const [prefix, suffix] = right.direction === 'rtl' ? [right, left] : [left, right];
    const dependents = dependentByItem.get(prefix);
    if (dependents) dependents.push(suffix);
    else dependentByItem.set(prefix, [suffix]);
  }
  const tracksDependency = [...breaks.values()].some(cut => cut.decision === 'INCONCLUSIVE');
  const index = new MetricCandidateIndex<LineDraft>();
  const inconclusive = new Set<MeasuredTextItem>();
  const lines: LineDraft[] = [];
  for (const { fragment, cross } of ordered) {
    const sourceIndex = fragment.item.source.sourceIndex;
    const nearby = index.find({ x: 0, y: cross }, fragment.height, 0, 0.65 * fragment.height);
    const conflicts = new Set<PdfTextReconstructionDiagnosticCode>();
    const corridor = breaks.get(fragment);
    // A admissibilidade do par vem dos fragmentos. Um rascunho mudado por
    // outra junção, ou ausente de uma consulta saturada, não resolve o corredor.
    const adjacent = predecessors.get(fragment);
    if (tracksDependency && adjacent) relate(adjacent, fragment);
    if (corridor?.decision === 'INCONCLUSIVE' && typeof fit(corridor.left, corridor.left, fragment) === 'number') {
      inconclusive.add(fragment.direction === 'rtl' ? corridor.left : fragment);
      conflicts.add('LINE_CANDIDATE_LIMIT');
    }
    let selected: { line: LineDraft; gap: number } | undefined;
    if (!nearby) {
      conflicts.add('LINE_CANDIDATE_LIMIT');
    } else {
      for (const line of nearby) {
        const match = fit(line.seed, line.last, fragment);
        if (typeof match === 'string') {
          conflicts.add(match);
        } else if (match !== null) {
          if (tracksDependency && line.last !== adjacent) relate(line.last, fragment);
          if (corridor?.left === line.last) {
            if (corridor.decision === 'INCONCLUSIVE') conflicts.add('LINE_CANDIDATE_LIMIT');
          } else if (selected || line.isolated) {
            conflicts.add('AMBIGUOUS_LINE');
          } else {
            selected = { line, gap: match };
          }
        }
      }
    }

    let draft: LineDraft;
    if (selected && conflicts.size === 0) {
      draft = selected.line;
      index.remove(draft, draft.keys);
      draft.last = fragment;
      draft.fragments.push(fragment);
      draft.gaps.push(selected.gap);
      draft.firstSourceIndex = Math.min(draft.firstSourceIndex, sourceIndex);
    } else {
      for (const conflict of conflicts) {
        report(conflict, sourceIndex);
      }
      draft = {
        seed: fragment, last: fragment, fragments: [fragment], gaps: [], keys: [],
        firstSourceIndex: sourceIndex, isolated: conflicts.size > 0,
      };
      lines.push(draft);
    }
    draft.keys = index.insert(draft, draft.seed.height, [
      { x: 0, y: cross }, { x: 0, y: dot(fragment.end, frame.across) },
    ]);
  }
  // Os sucessores são visitados na direção lógica, inclusive quando um
  // conflito posterior iniciou outra linha com um diagnóstico diferente.
  for (const item of inconclusive) {
    for (const dependent of dependentByItem.get(item) ?? []) inconclusive.add(dependent);
  }
  if (markers.length === 0) {
    return lines.map(line => finishLine(line, frame, pageNumber, [], report, inconclusive));
  }

  // Um espaço só é incorporado quando seu vão tem uma associação única.
  const claims = new Map<MeasuredBaseline, number>();
  const spaces = lines.map(line => line.gaps.map((gap, index) => {
    const next = line.fragments[index + 1];
    const candidates = findExplicitSpaces(markers, line.fragments[index], next, gap);
    if (candidates === 'LIMIT') {
      report('WHITESPACE_CANDIDATE_LIMIT', next.item.source.sourceIndex);
      return null;
    }
    if (candidates === 'OVERLAP') {
      return null;
    }
    for (const candidate of candidates) {
      claims.set(candidate, (claims.get(candidate) ?? 0) + 1);
    }
    return candidates;
  }));
  return lines.map((line, index) => finishLine(line, frame, pageNumber, spaces[index].map(candidates => {
    if (!candidates || candidates.some(marker => claims.get(marker) !== 1)) {
      return null;
    }
    for (const marker of candidates) {
      assignedMarkers.add(marker);
    }
    return candidates;
  }), report, inconclusive));
}
