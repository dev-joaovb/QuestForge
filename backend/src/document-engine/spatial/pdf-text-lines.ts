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

function fit(line: LineDraft, fragment: MeasuredTextItem): number | LineConflict | null {
  const { seed, last } = line;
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
  return {
    line: {
      id,
      pageNumber,
      direction,
      viewportAngle: draft.seed.angle,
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
    isolated: draft.isolated,
  };
}

export function reconstructTextLines(
  fragments: MeasuredTextItem[],
  markers: readonly MeasuredBaseline[],
  assignedMarkers: Set<MeasuredBaseline>,
  frame: MetricFrame,
  pageNumber: number,
  report: ReportReconstructionDiagnostic,
): MeasuredTextLine[] {
  const ordered = fragments.map(fragment => ({
    fragment,
    start: dot(fragment.start, frame.along),
    cross: dot(fragment.start, frame.across),
  }));
  ordered.sort((first, second) => first.start - second.start || first.cross - second.cross ||
    first.fragment.item.source.sourceIndex - second.fragment.item.source.sourceIndex);

  const index = new MetricCandidateIndex<LineDraft>();
  const lines: LineDraft[] = [];
  for (const { fragment, cross } of ordered) {
    const sourceIndex = fragment.item.source.sourceIndex;
    const nearby = index.find({ x: 0, y: cross }, fragment.height, 0, 0.65 * fragment.height);
    const conflicts = new Set<PdfTextReconstructionDiagnosticCode>();
    let selected: { line: LineDraft; gap: number } | undefined;
    if (!nearby) {
      conflicts.add('LINE_CANDIDATE_LIMIT');
    } else {
      for (const line of nearby) {
        const match = fit(line, fragment);
        if (typeof match === 'string') {
          conflicts.add(match);
        } else if (match !== null) {
          if (selected || line.isolated) {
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
  if (markers.length === 0) {
    return lines.map(line => finishLine(line, frame, pageNumber, [], report));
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
  }), report));
}
