import { MAX_PDF_SPATIAL_RECORDS } from '../spatial/pdf-spatial-limits.ts';
import { DOCUMENT_VALIDATION_LIMITS as LIMITS } from '../validators/document-validation-limits.ts';
import {
  isAlternativeLabel, MAX_ALTERNATIVE_MARKER_LENGTH, MAX_ALTERNATIVE_MARKERS_PER_LINE,
} from './alternative-marker-recognizer.ts';
import { AlternativeReconstructionError } from './alternative-reconstruction.types.ts';
import type {
  AlternativeMarkerContext, AlternativeMarkerMatch, AlternativeMarkerRecognizer,
  AlternativeRecognition, AlternativeTextPiece,
} from './alternative-reconstruction.types.ts';
import type { QuestionCandidateSegment, QuestionTextRange } from './question-segmentation.types.ts';

export interface AlternativeBudget {
  units: number;
  characters: number;
  markers: number;
  diagnostics: number;
  readonly lineIds: Set<string>;
}

export function newAlternativeBudget(): AlternativeBudget {
  return { units: 0, characters: 0, markers: 0, diagnostics: 0, lineIds: new Set() };
}

function isBoundary(text: string, offset: number): boolean {
  const high = text.charCodeAt(offset - 1);
  const low = text.charCodeAt(offset);
  return !(high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff);
}

function validRange(
  text: string, range: QuestionTextRange | undefined, bounds: QuestionTextRange, allowEmpty = false,
): range is QuestionTextRange {
  return !!range && Number.isSafeInteger(range.start) && Number.isSafeInteger(range.end) &&
    range.start >= bounds.start && range.end <= bounds.end &&
    (allowEmpty ? range.end >= range.start : range.end > range.start) &&
    isBoundary(text, range.start) && isBoundary(text, range.end);
}

export function inspectAlternativeSegment(segment: QuestionCandidateSegment, budget: AlternativeBudget): void {
  if (!segment?.marker?.unit || !Array.isArray(segment.units) || segment.units.length === 0 ||
      segment.marker.unit !== segment.units[0] ||
      !Number.isSafeInteger(segment.pageNumber) || segment.pageNumber < 1 || segment.pageNumber > LIMITS.MAX_PAGES ||
      !segment.end || !['NONE', 'POSSIBLE', 'UNDETERMINED'].includes(segment.end.continuation)) {
    throw new AlternativeReconstructionError('INVALID_SEGMENT');
  }
  budget.units += segment.units.length;
  if (budget.units > MAX_PDF_SPATIAL_RECORDS) {
    throw new AlternativeReconstructionError('LIMIT_EXCEEDED');
  }

  const visited = new Set<string>();
  let previous: AlternativeTextPiece['unit'] | undefined;
  for (const unit of segment.units) {
    const line = unit?.line;
    const entry = unit?.entry;
    if (!line || !entry?.block || line.pageNumber !== segment.pageNumber ||
        entry.block.pageNumber !== segment.pageNumber || typeof line.text !== 'string' ||
        typeof line.id !== 'string' || !line.id || line.id.length > LIMITS.MAX_IDENTIFIER_LENGTH ||
        budget.lineIds.has(line.id) || !Array.isArray(line.separators) ||
        !Array.isArray(entry.block.lines) || !Number.isSafeInteger(unit.lineIndex) ||
        entry.block.lines[unit.lineIndex] !== line ||
        unit.lineBreakAfter !== (unit.lineIndex < entry.block.lines.length - 1) ||
        !validRange(line.text, unit.range, { start: 0, end: line.text.length }, true)) {
      throw new AlternativeReconstructionError('INVALID_SEGMENT');
    }
    if (previous && previous.entry === entry) {
      if (unit.lineIndex !== previous.lineIndex + 1) {
        throw new AlternativeReconstructionError('INVALID_SEGMENT');
      }
    } else if (visited.has(entry.block.id) || (previous && entry.bandIndex < previous.entry.bandIndex)) {
      throw new AlternativeReconstructionError('INVALID_SEGMENT');
    }
    visited.add(entry.block.id);
    budget.lineIds.add(line.id);
    budget.characters += unit.range.end - unit.range.start + Number(unit.lineBreakAfter);
    if (budget.characters > LIMITS.MAX_AGGREGATE_TEXT_CHARS + MAX_PDF_SPATIAL_RECORDS) {
      throw new AlternativeReconstructionError('LIMIT_EXCEEDED');
    }
    previous = unit;
  }
  if (!validRange(segment.marker.unit.line.text, segment.marker.range, segment.marker.unit.range)) {
    throw new AlternativeReconstructionError('INVALID_SEGMENT');
  }
}

const formats = new Set<AlternativeMarkerMatch['format']>(['PARENTHESIZED', 'CLOSING_PAREN', 'PERIOD', 'DASH', 'CUSTOM']);
const evidence = new Set(['LINE_LABEL', 'COMPACT_SCALARS', 'CUSTOM']);

export function readAlternativeRecognition(
  recognize: AlternativeMarkerRecognizer, piece: AlternativeTextPiece, budget: AlternativeBudget,
): AlternativeRecognition | null {
  const { unit, range, unitIndex } = piece;
  const { line, entry } = unit;
  const text = line.text;
  if (range.start === range.end) {
    return { kind: 'NONE' };
  }
  const x = line.geometry?.visibleBounds?.x;
  const context: AlternativeMarkerContext = {
    text: text.slice(range.start, range.end), range: Object.freeze({ ...range }), unitIndex,
    pageNumber: line.pageNumber, bandIndex: entry.bandIndex, columnIndex: entry.columnIndex,
    direction: line.direction, viewportAngle: line.viewportAngle,
    left: x !== undefined && Number.isFinite(x) ? x : null,
    orderEvidence: entry.evidence,
  };
  try {
    const result = recognize(Object.freeze(context));
    if (result instanceof Promise) {
      void result.catch(() => {});
      return null;
    }
    if (result?.kind === 'NONE' || result?.kind === 'AMBIGUOUS' || result?.kind === 'SATURATED') {
      return { kind: result.kind };
    }
    if (!result || (result.kind !== 'CANDIDATE' && result.kind !== 'CONFIRMED') ||
        !evidence.has(result.evidence) || !Array.isArray(result.markers) || result.markers.length === 0) {
      return null;
    }
    if (result.markers.length > MAX_ALTERNATIVE_MARKERS_PER_LINE ||
        budget.markers + result.markers.length > MAX_PDF_SPATIAL_RECORDS) {
      return { kind: 'SATURATED' };
    }
    const markers: AlternativeMarkerMatch[] = [];
    let offset = range.start;
    for (const match of result.markers) {
      if (!match || !formats.has(match.format) || !validRange(text, match.range, { start: offset, end: range.end }) ||
          match.range.end - match.range.start > MAX_ALTERNATIVE_MARKER_LENGTH ||
          !validRange(text, match.labelRange, match.range) ||
          !isAlternativeLabel(text.slice(match.labelRange.start, match.labelRange.end)) ||
          (markers.length === 0 && /\S/u.test(text.slice(offset, match.range.start)))) {
        return null;
      }
      markers.push({
        format: match.format,
        range: { start: match.range.start, end: match.range.end },
        labelRange: { start: match.labelRange.start, end: match.labelRange.end },
      });
      offset = match.range.end;
    }
    budget.markers += markers.length;
    return { kind: result.kind, evidence: result.evidence, markers };
  } catch {
    return null;
  }
}
