import { MAX_PDF_SPATIAL_RECORDS } from '../spatial/pdf-spatial-limits.ts';
import { DOCUMENT_VALIDATION_LIMITS as LIMITS } from '../validators/document-validation-limits.ts';
import { classifyAlternativeBoundaries } from './alternative-boundary-policy.ts';
import { recognizeMinimalAlternativeMarker } from './alternative-marker-recognizer.ts';
import {
  inspectAlternativeSegment, newAlternativeBudget, readAlternativeRecognition,
  type AlternativeBudget,
} from './alternative-reconstruction-input.ts';
import { AlternativeReconstructionError } from './alternative-reconstruction.types.ts';
import type {
  AlternativeCandidate, AlternativeDiagnostic, AlternativeMarker, AlternativeMarkerMatch, AlternativeMarkerRecognizer,
  AlternativeReconstruction, AlternativeReconstructionPage, AlternativeTextPiece,
} from './alternative-reconstruction.types.ts';
import type { QuestionCandidateSegment, QuestionSegmentationPage } from './question-segmentation.types.ts';

function fragment(piece: AlternativeTextPiece, start: number, end: number): AlternativeTextPiece {
  return { ...piece, range: { start, end }, lineBreakAfter: end === piece.range.end && piece.lineBreakAfter };
}

function hasText(piece: AlternativeTextPiece): boolean {
  return /\S/u.test(piece.unit.line.text.slice(piece.range.start, piece.range.end));
}

interface OpenAlternative {
  readonly marker: AlternativeMarker;
  readonly body: AlternativeTextPiece[];
  hasBody: boolean;
}

function reconstruct(
  source: QuestionCandidateSegment, recognize: AlternativeMarkerRecognizer, budget: AlternativeBudget,
): AlternativeReconstruction {
  inspectAlternativeSegment(source, budget);
  const alternatives: AlternativeCandidate[] = [];
  const ambiguous: AlternativeReconstruction['ambiguous'][number][] = [];
  const unassociated: AlternativeReconstruction['unassociated'][number][] = [];
  const diagnostics: AlternativeDiagnostic[] = [];
  const stem: AlternativeTextPiece[] = [];
  const seenLabels = new Set<string>();
  const previousOrdinals = new Map<AlternativeMarker['kind'], number>();
  let firstFormat: string | undefined;
  let omittedDiagnosticCount = 0;
  let open: OpenAlternative | undefined;
  let blocked = false;
  let ambiguousStem = false;
  let knownStemBoundary = false;
  let stemHasText = false;

  function report(code: AlternativeDiagnostic['code'], piece: AlternativeTextPiece): void {
    if (budget.diagnostics >= LIMITS.MAX_VALIDATION_DIAGNOSTICS) {
      omittedDiagnosticCount++;
      return;
    }
    budget.diagnostics++;
    diagnostics.push({ code, unitIndex: piece.unitIndex, offset: piece.range.start });
  }

  function close(end: AlternativeCandidate['end']): void {
    if (!open) return;
    const { marker, body, hasBody } = open;
    if (!hasBody) report('EMPTY_BODY', marker.text);
    alternatives.push({
      position: alternatives.length, marker, body, hasBody, end,
      status: end.continuation === 'UNDETERMINED' ? 'AMBIGUOUS'
        : !hasBody || end.continuation === 'POSSIBLE' ? 'INCOMPLETE' : 'DELIMITED',
    });
    open = undefined;
  }

  function start(piece: AlternativeTextPiece, match: AlternativeMarkerMatch, evidence: AlternativeMarker['evidence']): void {
    close({ reason: 'NEXT_MARKER', continuation: 'NONE' });
    const text = fragment(piece, match.range.start, match.range.end);
    const lineText = piece.unit.line.text;
    const originalLabel = lineText.slice(match.labelRange.start, match.labelRange.end);
    const numeric = /^[0-9]/u.test(originalLabel);
    const kind = numeric ? 'NUMERIC' : 'ALPHABETIC';
    const identity = numeric ? String(Number(originalLabel)) : originalLabel.toUpperCase();
    const ordinal = numeric ? Number(identity) : identity.charCodeAt(0);
    const labelKey = kind + ':' + identity;
    const formatKey = kind + ':' + match.format;
    const prior = previousOrdinals.get(kind);

    if (seenLabels.has(labelKey)) report('DUPLICATE_LABEL', text);
    if (prior !== undefined && ordinal < prior) report('OUT_OF_ORDER', text);
    if (prior !== undefined && ordinal > prior + 1) report('SEQUENCE_GAP', text);
    if (firstFormat !== undefined && firstFormat !== formatKey) report('MIXED_FORMAT', text);
    firstFormat ??= formatKey;
    seenLabels.add(labelKey);
    previousOrdinals.set(kind, ordinal);
    open = {
      marker: {
        text, original: lineText.slice(text.range.start, text.range.end), originalLabel, labelRange: match.labelRange,
        identity, kind, format: match.format, evidence,
      },
      body: [], hasBody: false,
    };
    if (!ambiguousStem) knownStemBoundary = true;
    blocked = false;
  }

  function append(piece: AlternativeTextPiece): void {
    if (open) {
      open.body.push(piece);
      open.hasBody ||= hasText(piece);
    } else if (blocked) {
      unassociated.push({ text: piece, reason: 'AFTER_AMBIGUITY' });
    } else {
      stem.push(piece);
      stemHasText ||= hasText(piece);
    }
  }

  const first = source.units[0];
  const firstPiece: AlternativeTextPiece = { unit: first, unitIndex: 0, range: first.range, lineBreakAfter: first.lineBreakAfter };
  const questionMarker = fragment(firstPiece, source.marker.range.start, source.marker.range.end);
  if (first.range.start < questionMarker.range.start) {
    unassociated.push({
      text: fragment(firstPiece, first.range.start, questionMarker.range.start), reason: 'BEFORE_QUESTION_MARKER',
    });
  }

  const observations = [];
  for (const [unitIndex, unit] of source.units.entries()) {
    const piece: AlternativeTextPiece = { unit, unitIndex, range: unit.range, lineBreakAfter: unit.lineBreakAfter };
    const eligible = unitIndex === 0 ? fragment(piece, questionMarker.range.end, piece.range.end) : piece;
    // Quando o marcador esgota a primeira unidade, ele já possui sua quebra de linha.
    if (unitIndex === 0 && eligible.range.start === eligible.range.end) continue;
    observations.push({ text: eligible, recognition: readAlternativeRecognition(recognize, eligible, budget) });
  }

  const decisions = classifyAlternativeBoundaries(observations);
  for (const [index, { text: piece }] of observations.entries()) {
    const decision = decisions[index];
    if (decision.kind === 'TEXT') {
      append(piece);
    } else if (decision.kind === 'AMBIGUOUS') {
      ambiguousStem ||= !knownStemBoundary;
      close({ reason: 'AMBIGUOUS_BOUNDARY', continuation: 'UNDETERMINED' });
      ambiguous.push({ text: piece, reason: decision.reason });
      report(decision.reason, piece);
      blocked = true;
    } else {
      let offset = piece.range.start;
      for (const match of decision.markers) {
        if (offset < match.range.start) append(fragment(piece, offset, match.range.start));
        start(piece, match, decision.evidence);
        offset = match.range.end;
      }
      if (offset < piece.range.end) append(fragment(piece, offset, piece.range.end));
    }
  }
  close({ reason: 'SEGMENT_END', continuation: source.end.continuation });
  return {
    source, questionMarker,
    stem: {
      status: ambiguousStem ? 'AMBIGUOUS'
        : stemHasText && (knownStemBoundary || source.end.continuation === 'NONE') ? 'IDENTIFIED' : 'INCOMPLETE',
      pieces: stem,
    },
    alternatives, ambiguous, unassociated, diagnostics, omittedDiagnosticCount,
  };
}

export function reconstructQuestionAlternatives(
  source: QuestionCandidateSegment, recognize: AlternativeMarkerRecognizer = recognizeMinimalAlternativeMarker,
): AlternativeReconstruction {
  return reconstruct(source, recognize, newAlternativeBudget());
}

export function reconstructPdfAlternatives(
  source: QuestionSegmentationPage, recognize: AlternativeMarkerRecognizer = recognizeMinimalAlternativeMarker,
): AlternativeReconstructionPage {
  if (!source || !Array.isArray(source.segments)) throw new AlternativeReconstructionError('INVALID_SEGMENT');
  if (source.segments.length > MAX_PDF_SPATIAL_RECORDS) throw new AlternativeReconstructionError('LIMIT_EXCEEDED');

  const budget = newAlternativeBudget();
  const segments: AlternativeReconstruction[] = [];
  let omittedDiagnosticCount = 0;
  for (const segment of source.segments) {
    if (segment?.pageNumber !== source.pageNumber) throw new AlternativeReconstructionError('INVALID_SEGMENT');
    const result = reconstruct(segment, recognize, budget);
    segments.push(result);
    omittedDiagnosticCount += result.omittedDiagnosticCount;
  }
  return { source, segments, omittedDiagnosticCount };
}
