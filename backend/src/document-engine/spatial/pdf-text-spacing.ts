import { DOCUMENT_VALIDATION_LIMITS as LIMITS } from '../validators/document-validation-limits.ts';
import type { PdfTextSeparator } from './pdf-text-reconstruction.types.ts';
import { dot, offset, type MeasuredBaseline, type MeasuredTextItem } from './text-reconstruction-geometry.ts';

const MAX_SPACING_CANDIDATES = 24;

export function inferSeparator(previous: MeasuredTextItem, current: MeasuredTextItem, gap: number): PdfTextSeparator {
  const left = previous.item.source.text;
  const right = current.item.source.text;
  const beforeSourceIndex = current.item.source.sourceIndex;
  if (/\s$/u.test(left) || /^\s/u.test(right)) {
    return { beforeSourceIndex, kind: 'EXPLICIT_WHITESPACE', text: '' };
  }
  const height = Math.min(previous.height, current.height);
  if (!left || !right || gap <= 0.12 * height) {
    return { beforeSourceIndex, kind: 'CONTIGUOUS', text: '' };
  }
  const attachedPunctuation = /^[,.;:!?%…)}\]]/u.test(right) || /[({\[]$/u.test(left);
  if (gap >= 0.30 * height && !attachedPunctuation) {
    return { beforeSourceIndex, kind: 'INFERRED_SPACE', text: ' ' };
  }
  return { beforeSourceIndex, kind: 'AMBIGUOUS', text: '' };
}

function firstAfter(markers: readonly MeasuredBaseline[], sourceIndex: number): number {
  let low = 0;
  let high = markers.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (markers[middle].item.source.sourceIndex <= sourceIndex) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
}

/** O índice de origem restringe os candidatos. A geometria decide se ocupam o vão. */
export function findExplicitSpaces(
  markers: readonly MeasuredBaseline[],
  left: MeasuredTextItem,
  right: MeasuredTextItem,
  gap: number,
): readonly MeasuredBaseline[] | 'LIMIT' | 'OVERLAP' {
  const firstIndex = Math.min(left.item.source.sourceIndex, right.item.source.sourceIndex);
  const lastIndex = Math.max(left.item.source.sourceIndex, right.item.source.sourceIndex);
  const { along, across } = left.frame;
  const height = Math.min(left.height, right.height);
  const epsilon = LIMITS.GEOMETRY_EPSILON * height;
  const first = firstAfter(markers, firstIndex);
  const matches: { marker: MeasuredBaseline; start: number; end: number }[] = [];
  for (let index = first; index < markers.length; index++) {
    const marker = markers[index];
    if (marker.item.source.sourceIndex >= lastIndex) {
      break;
    }
    if (index - first >= MAX_SPACING_CANDIDATES) {
      return 'LIMIT';
    }
    const start = offset(marker.start, left.end, along);
    const end = offset(marker.end, left.end, along);
    if (dot(along, marker.frame.along) >= Math.cos(Math.PI / 90) &&
        start >= -epsilon && end <= gap + epsilon && end > start &&
        Math.abs(offset(marker.start, left.end, across)) <= 0.14 * height &&
        Math.abs(offset(marker.end, right.start, across)) <= 0.14 * height) {
      matches.push({ marker, start, end });
    }
  }
  matches.sort((a, b) => a.start - b.start || a.marker.item.source.sourceIndex - b.marker.item.source.sourceIndex);
  for (let index = 1; index < matches.length; index++) {
    if (matches[index].start < matches[index - 1].end - epsilon) {
      return 'OVERLAP';
    }
  }
  return matches.map(match => match.marker);
}
