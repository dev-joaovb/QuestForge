import { DOCUMENT_VALIDATION_LIMITS as LIMITS } from '../validators/document-validation-limits.ts';
import { classifyAlternativeBoundaries, type AlternativeBoundary } from './alternative-boundary-policy.ts';
import { recognizeMinimalAlternativeMarker } from './alternative-marker-recognizer.ts';
import { newAlternativeBudget, readAlternativeRecognition } from './alternative-reconstruction-input.ts';
import { indexCrossPages, type IndexedCrossPage } from './cross-page-input.ts';
import { classifyPagePeriphery } from './cross-page-periphery.ts';
import {
  continuationTarget, edgeSample, inspectBoundaryGeometry, inspectTextEvidence, introducesChoices,
  isIndependentSection, readContinuityStrategy, recognizeCrossPageContinuity,
} from './cross-page-policy.ts';
import type { AlternativeMarkerMatch, AlternativeMarkerRecognizer, AlternativeTextPiece } from './alternative-reconstruction.types.ts';
import { CrossPageReconstructionError } from './cross-page.types.ts';
import type {
  CrossPageAlternativeAnchor, CrossPageBoundary, CrossPageContinuityStrategy, CrossPageDiagnostic, CrossPageEvidence,
  CrossPageInput, CrossPageLine, CrossPageOwner, CrossPageProvenance, CrossPageQuestion, CrossPageReconstruction, CrossPageTextPiece,
} from './cross-page.types.ts';

const provenanceByResult = new WeakMap<CrossPageReconstruction, CrossPageProvenance>();

/** Mantém o contexto do ingresso na revalidação, fora dos campos do resultado. */
export function crossPageProvenance(result: CrossPageReconstruction): CrossPageProvenance | undefined {
  return provenanceByResult.get(result);
}

type Line = IndexedCrossPage['lines'][number];
type Position = { readonly line: Line; readonly piece: CrossPageTextPiece };
type Stop = 'NEW_QUESTION' | 'EXPLICIT_END' | 'INDEPENDENT_SECTION' | 'AMBIGUOUS_PREFIX' | null;
type RunLine = { readonly index: number; readonly line: Line; readonly decision: AlternativeBoundary };

interface Question extends CrossPageQuestion {
  continuation: CrossPageQuestion['continuation'];
  end: CrossPageQuestion['end'];
  tail: CrossPageQuestion['tail'];
  extensions: CrossPageQuestion['extensions'][number][];
}

interface OptionState {
  readonly anchor: CrossPageAlternativeAnchor;
  readonly fromContinuation: boolean;
  hasBody: boolean;
}

interface Cursor {
  readonly question: Question;
  readonly last: Position | null;
  readonly option: OptionState | undefined;
  readonly history?: MarkerHistory;
}

interface MarkerHistory {
  readonly observed: Set<string>;
  readonly previous: Map<string, number>;
  format?: string;
}

function tail(option: OptionState | undefined, last: Position | null): CrossPageQuestion['tail'] {
  if (option) return { kind: 'ALTERNATIVE_BODY', alternative: option.anchor, hasBody: option.hasBody };
  return last?.piece.owner.kind === 'STEM' ? { kind: 'STEM' } : null;
}

function ownedText(line: CrossPageLine, piece = line.pieces[0]): string {
  return line.unit.line.text.slice(piece.range.start, piece.range.end);
}

function meaningfulText(line: CrossPageLine, piece = line.pieces[0]): boolean {
  return /\S/u.test(ownedText(line, piece));
}

export function lastPositions(page: IndexedCrossPage): Map<CrossPageQuestion['anchor'], Position> {
  const tails = new Map<CrossPageQuestion['anchor'], Position>();
  for (let index = page.lines.length - 1; index >= 0; index--) {
    const line = page.lines[index];
    for (let i = line.pieces.length - 1; i >= 0; i--) {
      const piece = line.pieces[i];
      const { owner } = piece;
      if ('question' in owner && owner.question.pageNumber === page.pageNumber &&
          !tails.has(owner.question) && meaningfulText(line, piece)) {
        tails.set(owner.question, { line, piece });
      }
    }
  }
  return tails;
}

export function initialQuestionEnding(original: CrossPageQuestion['original'], owner: CrossPageOwner | undefined):
  Pick<CrossPageQuestion, 'end' | 'continuation'> {
  switch (original.source.end.reason) {
    case 'NEW_START':
      return { end: 'NEXT_QUESTION', continuation: 'NONE' };
    case 'EXPLICIT_END':
      return { end: 'EXPLICIT_END', continuation: 'NONE' };
    case 'PAGE_END':
      if (original.stem.status !== 'AMBIGUOUS' && !original.ambiguous.length && owner?.kind !== 'SEGMENT_UNASSOCIATED' &&
          ((owner?.kind !== 'ALTERNATIVE_BODY' && owner?.kind !== 'ALTERNATIVE_MARKER') ||
            original.alternatives.at(-1)?.end.continuation === 'POSSIBLE')) {
        return { end: 'PAGE_END', continuation: 'POSSIBLE' };
      }
  }
  return { end: 'INTERRUPTED', continuation: 'UNDETERMINED' };
}

function asObservation(line: Line, index: number, piece = line.pieces[0]): AlternativeTextPiece {
  return { unit: line.unit, unitIndex: index, range: piece.range, lineBreakAfter: piece.lineBreakAfter };
}

function samePrefixLane(previous: Line, next: Line): boolean {
  const a = previous.unit;
  const b = next.unit;
  return a.entry.bandIndex === b.entry.bandIndex && a.entry.columnIndex === b.entry.columnIndex &&
    a.line.direction === b.line.direction && Number.isFinite(b.line.viewportAngle) &&
    Math.abs(a.line.viewportAngle - b.line.viewportAngle) <= Math.PI / 36;
}

export function readPrefix(page: IndexedCrossPage): { lines: { line: Line; index: number }[]; stop: Stop } {
  const lines: { line: Line; index: number }[] = [];
  let previous: Line | undefined;
  for (const [index, line] of page.lines.entries()) {
    const { kind } = line.pieces[0].owner;
    if (kind === 'PERIPHERAL') continue;
    if (page.explicitEnds.has(line)) return { lines, stop: 'EXPLICIT_END' };
    if (line.pieces.some(piece => piece.owner.kind === 'QUESTION_MARKER')) return { lines, stop: 'NEW_QUESTION' };
    if (kind !== 'UNASSOCIATED' || (previous && !samePrefixLane(previous, line))) {
      return { lines, stop: 'AMBIGUOUS_PREFIX' };
    }
    if (isIndependentSection(ownedText(line))) return { lines, stop: 'INDEPENDENT_SECTION' };
    lines.push({ line, index });
    previous = line;
  }
  return { lines, stop: null };
}

export function hasReliableOrder(page: IndexedCrossPage): boolean {
  return page.source.source.source.kind !== 'AMBIGUOUS' && page.unresolved.length === 0;
}

export function questionEndingAtStop(stop: CrossPageBoundary['prefixStop']): Pick<CrossPageQuestion, 'end' | 'continuation'> {
  if (stop === 'NEW_QUESTION') return { end: 'NEXT_QUESTION', continuation: 'NONE' };
  if (stop === 'EXPLICIT_END') return { end: 'EXPLICIT_END', continuation: 'NONE' };
  return { end: 'INTERRUPTED', continuation: 'UNDETERMINED' };
}

function ordinal(value: string): { family: string; number: number } {
  return /^[0-9]/u.test(value) ? { family: 'NUMERIC', number: Number(value) }
    : { family: 'ALPHABETIC', number: value.toUpperCase().charCodeAt(0) };
}

function rememberMarker(
  history: MarkerHistory, original: string, format: string, report: (code: CrossPageDiagnostic['code']) => void,
): void {
  const key = ordinal(original);
  const label = key.family + ':' + key.number;
  const nextFormat = key.family + ':' + format;
  const previous = history.previous.get(key.family);
  if (history.observed.has(label)) report('DUPLICATE_LABEL');
  if (previous !== undefined && key.number < previous) report('OUT_OF_ORDER');
  if (previous !== undefined && key.number > previous + 1) report('SEQUENCE_GAP');
  if (history.format !== undefined && history.format !== nextFormat) report('MIXED_FORMAT');
  history.format ??= nextFormat;
  history.observed.add(label);
  history.previous.set(key.family, key.number);
}

function originalHistory(question: Question): MarkerHistory {
  const result: MarkerHistory = { observed: new Set(), previous: new Map() };
  for (const { marker } of question.original.alternatives) {
    rememberMarker(result, marker.originalLabel, marker.format, () => {});
  }
  return result;
}

function actualText(position: Position, end: boolean): string {
  const { line, piece } = position;
  const text = line.unit.line.text;
  const { start, end: limit } = piece.range;
  if (end && limit - start > 512) return edgeSample(text.slice(limit - 513, limit), true);
  return edgeSample(text.slice(start, Math.min(limit, start + 513)), end);
}

export function reconstructPdfCrossPageQuestions(
  input: CrossPageInput,
  strategy: CrossPageContinuityStrategy = recognizeCrossPageContinuity,
  recognizeAlternative: AlternativeMarkerRecognizer = recognizeMinimalAlternativeMarker,
  provenance?: CrossPageProvenance,
): CrossPageReconstruction {
  if (provenance && provenance.size > LIMITS.MAX_PAGES) throw new CrossPageReconstructionError('LIMIT_EXCEEDED');
  const expected = provenance && new Map(provenance);
  const pages = indexCrossPages(input, expected);
  classifyPagePeriphery(pages);
  const questions: Question[] = [];
  const boundaries: CrossPageBoundary[] = [];
  const diagnostics: CrossPageDiagnostic[] = [];
  const alternativeBudget = newAlternativeBudget();
  let omittedDiagnosticCount = 0;
  let cursor: Cursor | undefined;

  function diagnostic(pageNumber: number, lineId: string, code: CrossPageDiagnostic['code']): void {
    if (diagnostics.length >= LIMITS.MAX_VALIDATION_DIAGNOSTICS) {
      omittedDiagnosticCount++;
      return;
    }
    diagnostics.push({ pageNumber, lineId, code });
  }

  function finishOption(option: OptionState | undefined): void {
    if (option?.fromContinuation && !option.hasBody) {
      diagnostic(option.anchor.pageNumber, option.anchor.lineId, 'EMPTY_BODY');
    }
  }

  function assess(from: IndexedCrossPage, to: IndexedCrossPage, active?: Cursor): {
    boundary: CrossPageBoundary;
    run: readonly RunLine[];
    stop: Stop;
  } {
    const base = { fromPage: from.pageNumber, toPage: to.pageNumber, question: active?.question.anchor ?? null };
    const suspension = active?.question.original.source.end;
    function stopWith(decision: CrossPageBoundary['decision'], evidence: CrossPageEvidence[], reason?: typeof suspension) {
      return { boundary: { ...base, decision, evidence, ...(reason && { suspension: reason.reason }) }, run: [], stop: null };
    }
    if (to.pageNumber !== from.pageNumber + 1) return stopWith('NOT_EVALUABLE', ['PAGE_GAP']);
    if (!active) return stopWith('NOT_EVALUABLE', ['NO_OPEN_QUESTION']);
    if (active.question.continuation === 'NONE') {
      return stopWith('REJECTED', [active.question.end === 'EXPLICIT_END' ? 'EXPLICIT_END' : 'NO_OPEN_QUESTION']);
    }
    if (active.question.continuation !== 'POSSIBLE' || !active.last) {
      return suspension?.continuation === 'UNDETERMINED'
        ? stopWith('NOT_EVALUABLE', ['SUSPENDED'], suspension)
        : stopWith('NOT_EVALUABLE', ['ALTERNATIVE_SUSPENSION']);
    }
    if (!hasReliableOrder(from) || !hasReliableOrder(to)) return stopWith('NOT_EVALUABLE', ['UNRELIABLE_ORDER']);
    if (!to.lines.some(line => line.pieces[0].owner.kind !== 'PERIPHERAL' && /\S/u.test(line.unit.line.text))) {
      return stopWith('NOT_EVALUABLE', ['EMPTY_PAGE']);
    }
    const prefix = readPrefix(to);
    const first = prefix.lines.find(({ line }) => meaningfulText(line));
    if (!first) {
      const reason = prefix.stop ?? 'EMPTY_PAGE';
      return stopWith(reason === 'AMBIGUOUS_PREFIX' ? 'AMBIGUOUS' : 'REJECTED', [reason]);
    }
    const previous = actualText(active.last, true);
    const next = actualText({ line: first.line, piece: first.line.pieces[0] }, false);
    const geometry = inspectBoundaryGeometry(from, active.last.line, to, first.line);
    if (geometry.includes('INCOMPATIBLE_LAYOUT')) return stopWith('REJECTED', geometry);
    const target = active.option ? 'ALTERNATIVE_BODY' : 'STEM';
    const cueTarget = continuationTarget(next);
    if (cueTarget && cueTarget !== target) return stopWith('REJECTED', [...geometry, 'CONTRADICTORY_CUE']);

    // A política intrapágina recebe a última peça real como contexto de texto.
    const observations = [{ text: asObservation(active.last.line, -1, active.last.piece), recognition: { kind: 'NONE' as const } }];
    const observed = prefix.lines.map(({ line, index }) => {
      const text = asObservation(line, index);
      return { text, recognition: readAlternativeRecognition(recognizeAlternative, text, alternativeBudget) };
    });
    const decisions = classifyAlternativeBoundaries([...observations, ...observed]);
    const firstIndex = prefix.lines.indexOf(first);
    const leading = observed[firstIndex].recognition;
    const explicitChoice = introducesChoices(previous);
    const run: RunLine[] = [];
    let stop = prefix.stop;
    for (const [i, { line, index }] of prefix.lines.entries()) {
      let decision = decisions[i + 1];
      const recognition = observed[i].recognition;
      if (i === firstIndex && decision.kind === 'AMBIGUOUS' && decision.reason === 'INSUFFICIENT_EVIDENCE' &&
          explicitChoice && geometry.includes('PAGE_EDGE_ALIGNMENT') && recognition && 'markers' in recognition) {
        decision = { kind: 'MARKERS', evidence: 'CHOICE_PROMPT', markers: recognition.markers };
      }
      if (decision.kind === 'AMBIGUOUS') {
        stop = 'AMBIGUOUS_PREFIX';
        break;
      }
      run.push({ index, line, decision });
    }
    if (!run.some(({ line }) => meaningfulText(line))) return stopWith('AMBIGUOUS', ['AMBIGUOUS_PREFIX']);
    const firstDecision = decisions[firstIndex + 1];
    const startsWithAlternative = firstDecision.kind === 'MARKERS' ||
      (explicitChoice && !!leading && 'markers' in leading);
    const evidence = [
      ...geometry, ...inspectTextEvidence(previous, next, startsWithAlternative, active.option?.hasBody === false),
    ];
    let confirmedMarkers = 0;
    for (const { decision } of run) {
      if (decision.kind === 'MARKERS') confirmedMarkers += decision.markers.length;
    }
    if (confirmedMarkers >= 2) evidence.push('ALTERNATIVE_SEQUENCE');
    const outcome = readContinuityStrategy(strategy, {
      fromPage: from.pageNumber, toPage: to.pageNumber, target,
      previousText: previous, nextText: next, evidence,
    });
    if (outcome === 'INVALID') return stopWith('NOT_EVALUABLE', [...evidence, 'INVALID_STRATEGY']);
    if (outcome === 'REJECT') return stopWith('REJECTED', [...evidence, 'CUSTOM_EVIDENCE']);
    if (outcome === 'AMBIGUOUS') return stopWith('AMBIGUOUS', [...evidence, 'INSUFFICIENT_EVIDENCE']);
    if (strategy !== recognizeCrossPageContinuity) evidence.push('CUSTOM_EVIDENCE');
    return { boundary: { ...base, decision: 'CONTINUED', evidence, ...(stop && { prefixStop: stop }) }, run, stop };
  }

  function extend(active: Cursor, page: IndexedCrossPage, run: readonly RunLine[], stop: Stop): Cursor | undefined {
    const { question } = active;
    let { option } = active;
    let last = active.last;
    let history = active.history;
    function extendLine({ line, decision }: RunLine): void {
      const whole = line.pieces[0];
      const pieces: CrossPageTextPiece[] = [];
      function add(start: number, end: number, owner: CrossPageOwner): void {
        const piece = { range: { start, end }, owner, lineBreakAfter: end === whole.range.end && whole.lineBreakAfter };
        pieces.push(piece);
        if (meaningfulText(line, piece)) last = { line, piece };
      }

      function body(start: number, end: number): void {
        if (option) {
          add(start, end, { kind: 'ALTERNATIVE_BODY', question: question.anchor, alternative: option.anchor });
          option.hasBody ||= /\S/u.test(line.unit.line.text.slice(start, end));
        } else {
          add(start, end, { kind: 'STEM', question: question.anchor });
        }
      }

      let offset = whole.range.start;
      for (const marker of decision.kind === 'MARKERS' ? decision.markers : []) {
        if (offset < marker.range.start) body(offset, marker.range.start);
        finishOption(option);
        const lineId = line.unit.line.id;
        const anchor = { pageNumber: page.pageNumber, lineId, offset: marker.range.start };
        option = { anchor, hasBody: false, fromContinuation: true };
        add(marker.range.start, marker.range.end, { kind: 'ALTERNATIVE_MARKER', question: question.anchor, alternative: anchor, marker });
        history ??= originalHistory(question);
        rememberMarker(history, line.unit.line.text.slice(marker.labelRange.start, marker.labelRange.end), marker.format,
          code => diagnostic(page.pageNumber, lineId, code));
        offset = marker.range.end;
      }
      if (offset < whole.range.end || pieces.length === 0) body(offset, whole.range.end);
      line.pieces = pieces;
    }

    for (const item of run) extendLine(item);
    question.tail = tail(option, last);
    question.extensions.push({
      pageNumber: page.pageNumber, startLine: run[0].index, endLine: run[run.length - 1].index + 1,
    });
    if (stop) {
      finishOption(option);
      Object.assign(question, questionEndingAtStop(stop));
      return undefined;
    }
    return { question, last, option, history };
  }

  for (const [index, page] of pages.entries()) {
    const previous = pages[index - 1];
    if (previous) {
      const { boundary, run, stop } = assess(previous, page, cursor);
      boundaries.push(boundary);
      if (boundary.decision === 'CONTINUED' && cursor) {
        cursor = extend(cursor, page, run, stop);
      } else {
        if (cursor) {
          finishOption(cursor.option);
          if (cursor.question.continuation === 'POSSIBLE') {
            const stop = boundary.evidence.includes('NEW_QUESTION') ? 'NEW_QUESTION'
              : boundary.evidence.includes('EXPLICIT_END') ? 'EXPLICIT_END' : undefined;
            Object.assign(cursor.question, questionEndingAtStop(stop));
          }
        }
        cursor = undefined;
      }
    }

    const positions = page.questions.length > 0 ? lastPositions(page) : undefined;
    for (const { anchor, original } of page.questions) {
      const originalOption = original.alternatives.at(-1);
      const last = positions?.get(anchor) ?? null;
      const owner = last?.piece.owner;
      const question: Question = { anchor, original, extensions: [], tail: null, ...initialQuestionEnding(original, owner) };
      const isOption = owner?.kind === 'ALTERNATIVE_BODY' || owner?.kind === 'ALTERNATIVE_MARKER';
      const option = isOption
        ? { anchor: owner.alternative, fromContinuation: false, hasBody: originalOption?.hasBody ?? false } : undefined;
      question.tail = tail(option, last);
      questions.push(question);
      cursor = { question, last, option };
    }
  }
  finishOption(cursor?.option);
  const result = { documentId: input.documentId, pages, questions, boundaries, diagnostics, omittedDiagnosticCount };
  if (expected) provenanceByResult.set(result, expected);
  return result;
}
