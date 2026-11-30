import type {
  AlternativeMarkerMatch, AlternativeMarkerRecognizer,
} from './alternative-reconstruction.types.ts';

export const MAX_ALTERNATIVE_MARKERS_PER_LINE = 24;
export const MAX_ALTERNATIVE_MARKER_LENGTH = 128;

const leading = /^[\t\p{Zs}]*/u;
const label = /^(?:[A-Za-z]|[0-9]{1,12})$/u;
const scalar = /^[\t\p{Zs}]*[+−-]?[0-9]+(?:[.,][0-9]+)?[\t\p{Zs}]*$/u;
const formulaTail = /^[\t\p{Zs}]*[=*/]/u;
const weakLabelTail = /^[\t\p{Zs}]*(?:R\$|US\$|[$€]|[0-9]{1,4}[/.-][0-9])/iu;

export function isAlternativeLabel(text: string): boolean {
  return label.test(text) && (!/^[0-9]/u.test(text) || /[1-9]/u.test(text));
}

/** Uma unidade só é subdividida pela regra mínima quando tem uma série compacta de escalares. */
export const recognizeMinimalAlternativeMarker: AlternativeMarkerRecognizer = context => {
  const { text, range } = context;
  const first = leading.exec(text)![0].length;
  // Limita a parte interna de um marcador. A varredura segue sempre para a frente.
  const token = /(?<!\S)(?:\(([A-Za-z]|[0-9]{1,12})\)|([A-Za-z]|[0-9]{1,12})([.)]|[\t\p{Zs}]{1,8}[-–—]))(?=[\t\p{Zs}]|$)/gu;
  token.lastIndex = first;
  const markers: AlternativeMarkerMatch[] = [];
  let previousEnd = first;
  let previousOrdinal: number | undefined;
  let compact = true;
  for (let match = token.exec(text); match; match = token.exec(text)) {
    if (markers.length === 0 && match.index !== first) {
      return { kind: 'NONE' };
    }
    if (markers.length >= MAX_ALTERNATIVE_MARKERS_PER_LINE) {
      return { kind: 'SATURATED' };
    }
    const [, parenthesized, bare, suffix] = match;
    const originalLabel = parenthesized ?? bare;
    if (!isAlternativeLabel(originalLabel)) {
      return { kind: 'AMBIGUOUS' };
    }
    const end = token.lastIndex;
    const format = parenthesized ? 'PARENTHESIZED' : suffix === ')' ? 'CLOSING_PAREN'
      : suffix === '.' ? 'PERIOD' : 'DASH';
    const labelStart = match.index + Number(!!parenthesized);
    const ordinal = originalLabel.toUpperCase().charCodeAt(0);
    compact &&= /^[A-Za-z]$/u.test(originalLabel) && format === 'CLOSING_PAREN' &&
      (previousOrdinal === undefined || (ordinal === previousOrdinal + 1 && scalar.test(text.slice(previousEnd, match.index))));
    previousEnd = end;
    previousOrdinal = ordinal;
    markers.push({
      range: { start: range.start + match.index, end: range.start + end },
      labelRange: { start: range.start + labelStart, end: range.start + labelStart + originalLabel.length },
      format,
    });
  }
  if (markers.length === 0) {
    return { kind: 'NONE' };
  }
  if (markers.length > 1) {
    return markers.length >= 3 && compact && scalar.test(text.slice(previousEnd))
      ? { kind: 'CANDIDATE', evidence: 'COMPACT_SCALARS', markers }
      : { kind: 'AMBIGUOUS' };
  }
  const remaining = text.slice(previousEnd);
  const [marker] = markers;
  const weakFormat = marker.format === 'PERIOD' || marker.format === 'DASH' ||
    /^[0-9]/u.test(text.slice(marker.labelRange.start - range.start, marker.labelRange.end - range.start));
  if (formulaTail.test(remaining) || (weakFormat && weakLabelTail.test(remaining))) {
    return { kind: 'NONE' };
  }
  return { kind: 'CANDIDATE', evidence: 'LINE_LABEL', markers };
};
