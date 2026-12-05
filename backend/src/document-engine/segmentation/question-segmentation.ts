import type { OrderedPdfReadingBlock, PdfReadingPage } from '../spatial/index.ts';
import { DOCUMENT_VALIDATION_LIMITS as LIMITS } from '../validators/document-validation-limits.ts';
import { getQuestionRecognition, recognizeMinimalQuestionMarker } from './question-marker-recognizer.ts';
import { inspectSegmentationOrder } from './question-segmentation-input.ts';
import type {
  AmbiguousQuestionContent, AmbiguousQuestionLineReason, QuestionCandidateSegment,
  QuestionLineUnit, QuestionMarker, QuestionMarkerRecognition, QuestionMarkerRecognizer,
  QuestionSegmentationDiagnostic, QuestionSegmentationPage, QuestionSegmentEnd,
} from './question-segmentation.types.ts';

interface OpenSegment {
  readonly marker: QuestionMarker;
  readonly units: QuestionLineUnit[];
  hasBody: boolean;
}

type State = { readonly kind: 'WAITING' | 'BLOCKED' } | { readonly kind: 'OPEN'; readonly segment: OpenSegment };

const recognizerByResult = new WeakMap<QuestionSegmentationPage, QuestionMarkerRecognizer>();

/** A estratégia pertence ao produtor, fora dos campos documentais recebidos. */
export function segmentationRecognizer(page: QuestionSegmentationPage): QuestionMarkerRecognizer | undefined {
  return recognizerByResult.get(page);
}

function toMarker(unit: QuestionLineUnit, recognition: Exclude<QuestionMarkerRecognition, { kind: 'NONE' }>): QuestionMarker {
  const { range, evidence, numberRange } = recognition;
  return {
    unit, range, evidence,
    originalNumber: numberRange ? unit.line.text.slice(numberRange.start, numberRange.end) : null,
  };
}

/**
 * WAITING encaminha texto sem vínculo. START abre um segmento em qualquer estado.
 * OPEN acumula linhas, fecha em START/END ou suspende em EOF.
 * Ambiguidade ou interrupção espacial suspende OPEN e entra em BLOCKED.
 * BLOCKED preserva linhas incertas até um START ou END confirmado.
 */
export function segmentPdfQuestions(
  page: PdfReadingPage,
  recognize: QuestionMarkerRecognizer = recognizeMinimalQuestionMarker,
): QuestionSegmentationPage {
  const order = inspectSegmentationOrder(page);
  const segments: QuestionCandidateSegment[] = [];
  const unassociated: QuestionSegmentationPage['unassociated'][number][] = [];
  const ambiguous: AmbiguousQuestionContent[] = page.unresolved.map(source => ({ kind: 'UNRESOLVED_BLOCK', source }));
  const diagnostics: QuestionSegmentationDiagnostic[] = [];
  let omittedDiagnosticCount = 0;
  let state: State = { kind: 'WAITING' };

  function report(code: QuestionSegmentationDiagnostic['code'], unit?: QuestionLineUnit): void {
    if (diagnostics.length === LIMITS.MAX_VALIDATION_DIAGNOSTICS) {
      omittedDiagnosticCount++;
      return;
    }
    diagnostics.push(unit ? { code, blockId: unit.entry.block.id, lineId: unit.line.id } : { code });
  }

  function close(end: QuestionSegmentEnd): boolean {
    if (state.kind !== 'OPEN') {
      return false;
    }
    const { marker, units, hasBody } = state.segment;
    const status = end.continuation === 'UNDETERMINED' ? 'AMBIGUOUS'
      : end.reason === 'PAGE_END' || !hasBody ? 'INCOMPLETE' : 'DELIMITED';
    segments.push({ id: marker.unit.line.id, pageNumber: page.pageNumber, marker, units, end, status, hasBody });
    return true;
  }

  function interrupt(
    unit: QuestionLineUnit,
    reason: Exclude<AmbiguousQuestionLineReason, 'AWAITING_RECOVERY'>,
    marker?: QuestionMarker,
  ): void {
    close({
      reason: reason === 'AMBIGUOUS_ORDER' ? 'SPATIAL_INTERRUPTION' : reason,
      continuation: 'UNDETERMINED',
    });
    state = { kind: 'BLOCKED' };
    report(reason, unit);
    ambiguous.push({ kind: 'LINE', unit, reason, ...(marker && { marker }) });
  }

  function crossBarrier(canContinue: boolean, unit: QuestionLineUnit): void {
    if (state.kind !== 'WAITING' && !canContinue) {
      close({ reason: 'SPATIAL_INTERRUPTION', continuation: 'UNDETERMINED' });
      report('SPATIAL_INTERRUPTION', unit);
      state = { kind: 'BLOCKED' };
    }
  }

  function consume(unit: QuestionLineUnit): void {
    const { entry, line, lineIndex } = unit;
    if (order.ambiguousBand(entry.bandIndex) || line.direction !== entry.block.direction ||
        !Number.isFinite(line.viewportAngle) ||
        Math.abs(line.viewportAngle - entry.block.viewportAngle) > Math.PI / 60) {
      interrupt(unit, 'AMBIGUOUS_ORDER');
      return;
    }

    const recognition = getQuestionRecognition(recognize, {
      text: line.text, pageNumber: page.pageNumber, blockId: entry.block.id, lineId: line.id, lineIndex,
      bandIndex: entry.bandIndex, columnIndex: entry.columnIndex, orderEvidence: entry.evidence,
      direction: line.direction, viewportAngle: line.viewportAngle,
      hasVisibleGeometry: line.geometry.visibleBounds !== null,
    });
    if (!recognition) {
      interrupt(unit, 'INVALID_RECOGNITION');
      return;
    }
    if (recognition.kind === 'NONE') {
      if (state.kind === 'OPEN') {
        state.segment.units.push(unit);
        state.segment.hasBody ||= /\S/u.test(line.text);
      } else if (state.kind === 'BLOCKED') {
        ambiguous.push({ kind: 'LINE', unit, reason: 'AWAITING_RECOVERY' });
      } else {
        unassociated.push({ unit, reason: 'OUTSIDE_SEGMENT' });
      }
      return;
    }

    const marker = toMarker(unit, recognition);
    if (recognition.kind === 'UNCERTAIN' || line.separators.some(separator => separator.kind === 'AMBIGUOUS')) {
      interrupt(unit, 'AMBIGUOUS_MARKER', marker);
      return;
    }
    if (recognition.kind === 'END') {
      if (!close({ reason: 'EXPLICIT_END', boundary: marker, continuation: 'NONE' })) {
        report('END_WITHOUT_OPEN_SEGMENT', unit);
      }
      state = { kind: 'WAITING' };
      unassociated.push({ unit, reason: 'END_MARKER' });
      return;
    }
    close({ reason: 'NEW_START', boundary: marker, continuation: 'NONE' });
    state = {
      kind: 'OPEN',
      segment: { marker, units: [unit], hasBody: /\S/u.test(line.text.slice(marker.range.end)) },
    };
  }

  if (order.unpositionedContent) {
    report('UNPOSITIONED_CONTENT');
  }
  let previous: OrderedPdfReadingBlock | undefined;
  for (const entry of page.readingOrder) {
    for (const [lineIndex, line] of entry.block.lines.entries()) {
      const unit: QuestionLineUnit = {
        entry, line, lineIndex, range: { start: 0, end: line.text.length },
        lineBreakAfter: lineIndex < entry.block.lines.length - 1,
      };
      if (lineIndex === 0 && previous) {
        crossBarrier(order.canContinue(previous, unit.entry), unit);
      } else if (lineIndex > 0) {
        crossBarrier(order.canContinueWithinBlock(entry.block.lines[lineIndex - 1], line), unit);
      }
      consume(unit);
    }
    previous = entry;
  }
  if (previous && order.hasAmbiguousTail(previous)) {
    if (close({ reason: 'SPATIAL_INTERRUPTION', continuation: 'UNDETERMINED' })) {
      report('SPATIAL_INTERRUPTION');
    }
  } else {
    close({ reason: 'PAGE_END', continuation: 'POSSIBLE' });
  }

  const result = {
    source: page, pageNumber: page.pageNumber, segments, unassociated, ambiguous,
    upstreamUnassigned: page.source.unassigned, diagnostics, omittedDiagnosticCount,
  };
  recognizerByResult.set(result, recognize);
  return result;
}
