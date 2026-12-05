import { DOCUMENT_VALIDATION_LIMITS as LIMITS } from '../validators/document-validation-limits.ts';
import { edgeSample, isIndependentSection } from './cross-page-policy.ts';
import { inspectSharedContextInput, type ContextLine, type ContextPage } from './shared-context-input.ts';
import {
  assessContextBoundary, canOwnContextLine, contextHeadingNested, contextTransitionBlocked, sameContextRun,
} from './shared-context-layout.ts';
import { readSharedContextRecognition, recognizeSharedContext } from './shared-context-recognizer.ts';
import { MAX_SHARED_CONTEXT_ASSOCIATIONS, parseContextReference } from './shared-context-references.ts';
import { SharedContextError } from './shared-context.types.ts';
import type { CrossPageQuestionAnchor, CrossPageReconstruction } from './cross-page.types.ts';
import type {
  SharedContextBoundary, SharedContextCandidate, SharedContextConsolidation, SharedContextDiagnostic,
  SharedContextLocation, SharedContextOptions, SharedContextRecognition, SharedContextTarget,
} from './shared-context.types.ts';

const MAX_CONTEXT_CANDIDATES = 5_000;

type Start = Extract<SharedContextRecognition, { kind: 'START' }>;

interface ContextRun {
  readonly anchor: SharedContextLocation;
  readonly heading: ContextLine;
  readonly recognition: Start;
  readonly reference: ReturnType<typeof parseContextReference>;
  readonly parts: { readonly line: ContextLine; readonly markerEnd: number }[];
  last: ContextLine;
  hasBody: boolean;
}

function at(line: ContextLine, end = line.unit.range.end): SharedContextLocation {
  return { pageNumber: line.unit.line.pageNumber, lineId: line.unit.line.id, range: { start: 0, end } };
}

function include(context: ContextRun, line: ContextLine, markerEnd = 0): void {
  context.parts.push({ line, markerEnd });
  context.hasBody ||= /\S/u.test(line.unit.line.text.slice(markerEnd));
  context.last = line;
}

function isPeripheral(line: ContextLine): boolean {
  return line.pieces.length === 1 && line.pieces[0].owner.kind === 'PERIPHERAL';
}

export function consolidatePdfSharedContexts(
  source: CrossPageReconstruction, options: SharedContextOptions = {},
): SharedContextConsolidation {
  const indexed = inspectSharedContextInput(source, options);
  const { records, pages, numbers, scopes, linePositions, contextTargetOutsideLocalOrder } = indexed;
  const recognize = options.recognize ?? recognizeSharedContext;
  const contexts: SharedContextCandidate[] = [];
  const contextsByQuestion = new Map<CrossPageQuestionAnchor, SharedContextLocation[]>();
  const contextBoundaries: SharedContextBoundary[] = [];
  const diagnostics: SharedContextDiagnostic[] = [];
  let omittedDiagnosticCount = 0;
  let totalTargets = 0;
  let current: ContextRun | undefined;

  function report(diagnostic: SharedContextDiagnostic): void {
    if (diagnostics.length >= LIMITS.MAX_VALIDATION_DIAGNOSTICS) omittedDiagnosticCount++;
    else diagnostics.push(diagnostic);
  }

  function contextIssue(code: SharedContextDiagnostic['code'], location: SharedContextLocation, number?: number): void {
    report({ origin: 'CONTEXT', code, pageNumber: location.pageNumber, location,
      ...(number !== undefined && { number }) });
  }

  function resolve(context: ContextRun, closing: ContextLine | undefined): SharedContextTarget[] {
    const { scope } = context.recognition;
    const min = linePositions.get(closing ?? context.heading)!;
    return context.reference.targets.map(number => {
      const all = numbers.get(number);
      if (!all) return { number, status: 'NOT_FOUND' };
      const bucket = scope === undefined ? all : scopes.get(scope)?.get(number);
      if (!bucket) return { number, status: 'INCOMPATIBLE_SCOPE' };
      if (bucket.count !== 1) return { number, status: 'AMBIGUOUS' };
      if (bucket.first.position < min ||
          contextTargetOutsideLocalOrder(context.heading.unit, bucket.first.question.original.source.marker.unit)) {
        return { number, status: 'INCOMPATIBLE_POSITION' };
      }
      return { number, status: 'RESOLVED', question: bucket.first.question.anchor };
    });
  }

  function close(
    context: ContextRun, delimiter: SharedContextCandidate['delimiter'], ending?: ContextLine,
    conflict = false,
  ): void {
    const { anchor, reference, recognition, hasBody } = context;
    const targets = resolve(context, ending);
    const resolved = targets.filter(target => target.status === 'RESOLVED');
    const status = conflict ? 'CONFLICT' : !hasBody ? 'INCOMPLETE'
      : delimiter === 'INTERRUPTION' || delimiter === 'DOCUMENT_END' ? 'AMBIGUOUS' : 'DELIMITED';
    const validSharedScope = reference.status === 'VALID' && targets.length >= 2;
    const claim = validSharedScope && status === 'DELIMITED';
    const association = !validSharedScope || conflict ? 'REJECTED'
      : status === 'AMBIGUOUS' ? 'AMBIGUOUS'
      : !claim ? 'NOT_EVALUABLE'
      : resolved.length === targets.length ? 'CONFIRMED'
      : resolved.length > 0 ? 'PARTIAL'
      : targets.some(target => target.status === 'AMBIGUOUS') ? 'AMBIGUOUS' : 'REJECTED';

    if (claim) {
      for (const { line, markerEnd } of context.parts) {
        const original = line.pieces[0];
        line.pieces = [
          ...(markerEnd > 0 ? [{
            range: { start: 0, end: markerEnd },
            lineBreakAfter: markerEnd === original.range.end && original.lineBreakAfter,
            owner: { kind: 'CONTEXT_MARKER' as const, context: anchor },
          }] : []),
          ...(markerEnd < original.range.end || markerEnd === 0 ? [{
            range: { start: markerEnd, end: original.range.end }, lineBreakAfter: original.lineBreakAfter,
            owner: { kind: 'CONTEXT_BODY' as const, context: anchor },
          }] : []),
        ];
      }
      for (const { question } of resolved) {
        const references = contextsByQuestion.get(question) ?? [];
        references.push(anchor);
        contextsByQuestion.set(question, references);
      }
    }
    for (const target of targets) {
      switch (target.status) {
        case 'NOT_FOUND': contextIssue('REFERENCE_NOT_FOUND', anchor, target.number); break;
        case 'AMBIGUOUS': contextIssue('AMBIGUOUS_REFERENCE', anchor, target.number); break;
        case 'INCOMPATIBLE_SCOPE': contextIssue('INCOMPATIBLE_SCOPE', anchor, target.number); break;
        case 'INCOMPATIBLE_POSITION': contextIssue('INCOMPATIBLE_POSITION', anchor, target.number); break;
      }
    }
    if (!hasBody) contextIssue('CONTEXT_WITHOUT_BODY', anchor);
    if (!claim || !resolved.length) contextIssue('CONTEXT_WITHOUT_ASSOCIATION', anchor);
    if (delimiter === 'INTERRUPTION' || delimiter === 'DOCUMENT_END') contextIssue('CONTEXT_INTERRUPTED', anchor);
    contexts.push({
      anchor, reference: recognition.reference, ...(recognition.scope !== undefined && { scope: recognition.scope }),
      terms: reference.terms, referenceStatus: reference.status, delimiter, ending: ending ? at(ending) : null,
      status, hasBody, association, targets,
    });
  }

  function finish(delimiter: SharedContextCandidate['delimiter'], ending?: ContextLine, conflict = false): void {
    if (!current) return;
    close(current, delimiter, ending, conflict);
    current = undefined;
  }

  function start(page: ContextPage, line: ContextLine, recognition: Start): void {
    const reference = parseContextReference(line.unit.line.text, recognition.reference);
    totalTargets += reference.targets.length;
    if (contexts.length + Number(!!current) >= MAX_CONTEXT_CANDIDATES ||
        totalTargets > MAX_SHARED_CONTEXT_ASSOCIATIONS) throw new SharedContextError('LIMIT_EXCEEDED');
    const anchor = at(line, recognition.markerEnd);
    const candidate: ContextRun = { anchor, heading: line, recognition, reference, parts: [], last: line, hasBody: false };
    if (reference.status !== 'VALID') {
      contextIssue(reference.status === 'EXCESSIVE' ? 'REFERENCE_LIMIT' : 'INVALID_REFERENCE', anchor);
    } else {
      if (reference.repeated) contextIssue('DUPLICATE_REFERENCE', anchor);
      if (reference.targets.length === 1) contextIssue('SINGLE_TARGET', anchor);
    }

    const eligible = canOwnContextLine(page, line);
    if (!eligible) {
      contextIssue('OWNERSHIP_CONFLICT', anchor);
      finish('INTERRUPTION', line);
      close(candidate, 'INTERRUPTION', line, true);
      return;
    }
    include(candidate, line, recognition.markerEnd);
    if (reference.status !== 'VALID') {
      finish('INTERRUPTION', line);
      close(candidate, 'INTERRUPTION', line);
      return;
    }
    if (current && !sameContextRun(page, current.last, line)) {
      finish('INTERRUPTION', line);
    }
    if (current && (!current.hasBody || contextHeadingNested(current.heading, line))) {
      contextIssue('COMPETING_CONTEXTS', current.anchor);
      contextIssue('COMPETING_CONTEXTS', anchor);
      finish('NEW_CONTEXT', line, true);
      close(candidate, 'INTERRUPTION', line, true);
      return;
    }
    finish('NEW_CONTEXT', line);
    current = candidate;
  }

  function consider(page: ContextPage, line: ContextLine): SharedContextRecognition | null {
    const value = line.unit.line.text;
    const text = edgeSample(value);
    return readSharedContextRecognition(recognize, {
      text, truncated: text.length !== value.length, lineId: line.unit.line.id, pageNumber: page.pageNumber,
      bandIndex: line.unit.entry.bandIndex, orderEvidence: line.unit.entry.evidence,
      owners: line.pieces.map(piece => piece.owner.kind),
    });
  }

  for (const [pageIndex, page] of pages.entries()) {
    let consumedContinuation: ContextLine | undefined;
    let consideredFirst: { line: ContextLine; recognition: SharedContextRecognition | null } | undefined;
    if (current && pageIndex > 0) {
      const first = page.lines.find(line => !isPeripheral(line) && /\S/u.test(line.unit.line.text));
      const recognition = first && consider(page, first);
      if (first) consideredFirst = { line: first, recognition: recognition ?? null };
      const boundary = source.boundaries[pageIndex - 1];
      const outcome = assessContextBoundary(boundary, pages[pageIndex - 1], current.last, page, first,
        recognition?.kind === 'CONTINUE');
      contextBoundaries.push({ context: current.anchor, source: boundary, ...outcome });
      if (outcome.decision === 'CONTINUED' && first && recognition?.kind === 'CONTINUE') {
        include(current, first, recognition.markerEnd);
        consumedContinuation = first;
      } else {
        finish('INTERRUPTION', first);
      }
    }

    for (const line of page.lines) {
      if (line === consumedContinuation || isPeripheral(line)) continue;
      const value = line.unit.line.text;
      // Linhas iniciais em branco preservam sua propriedade anterior após uma continuação.
      if (consumedContinuation && linePositions.get(line)! < linePositions.get(consumedContinuation)!) continue;
      if (current && contextTransitionBlocked(page, current.last, line)) finish('INTERRUPTION', line);
      const recognition = consideredFirst?.line === line ? consideredFirst.recognition : consider(page, line);
      if (!recognition) {
        contextIssue('INVALID_RECOGNIZER', at(line));
        finish('INTERRUPTION', line);
      } else if (recognition.kind === 'AMBIGUOUS') {
        contextIssue('AMBIGUOUS_MARKER', at(line));
        finish('INTERRUPTION', line);
      } else if (recognition.kind === 'START') {
        start(page, line, recognition);
      } else if (line.pieces.some(piece => piece.owner.kind === 'QUESTION_MARKER')) {
        finish('QUESTION', line);
      } else if (page.explicitEnds.has(line.unit.line) || (recognition.kind === 'END' && canOwnContextLine(page, line))) {
        finish('EXPLICIT_END', line);
      } else if (recognition.kind === 'CONTINUE' || recognition.kind === 'END') {
        contextIssue('AMBIGUOUS_MARKER', at(line));
        finish('INTERRUPTION', line);
      } else if (current) {
        if (canOwnContextLine(page, line) && sameContextRun(page, current.last, line) && !isIndependentSection(value)) {
          include(current, line);
        } else {
          finish('INTERRUPTION', line);
        }
      }
    }
  }
  finish('DOCUMENT_END');

  const lastNumbers = new Map<string | undefined, number>();
  const seenNumbers = new Map<string | undefined, Set<number>>();
  for (const { question, number, scope, hasText, hasAlternatives } of records.values()) {
    const { anchor } = question;
    function structureIssue(code: SharedContextDiagnostic['code']): void {
      report({ origin: 'STRUCTURE', code, pageNumber: anchor.pageNumber, question: anchor,
        ...(number !== null && { number }) });
    }

    if (number !== null) {
      const seen = seenNumbers.get(scope) ?? new Set<number>();
      const last = lastNumbers.get(scope);
      if (seen.has(number)) structureIssue('QUESTION_NUMBER_REPEATED');
      if (last !== undefined && number < last) structureIssue('QUESTION_NUMBER_OUT_OF_ORDER');
      if (last !== undefined && number > last + 1) structureIssue('QUESTION_NUMBER_GAP');
      seen.add(number);
      seenNumbers.set(scope, seen);
      lastNumbers.set(scope, number);
    }
    if (!hasText) structureIssue('QUESTION_WITHOUT_TEXT');
    if (!hasAlternatives) structureIssue('QUESTION_WITHOUT_ALTERNATIVES');
    if (question.end === 'INTERRUPTED' || question.continuation !== 'NONE' || question.original.source.status !== 'DELIMITED') {
      structureIssue('QUESTION_PARTIALLY_DELIMITED');
    }
  }

  const priorDiagnosticSources: SharedContextConsolidation['priorDiagnosticSources'][number][] = [
    { origin: 'MULTIPAGE', source },
  ];
  for (const [index, page] of pages.entries()) {
    for (const origin of ['SPATIAL', 'READING_ORDER', 'SEGMENTATION', 'ALTERNATIVES'] as const) {
      priorDiagnosticSources.push({ origin, page: source.pages[index] });
    }
    let pending = 0;
    for (const line of page.lines) {
      if (line.pieces.some(piece => (piece.owner.kind === 'UNASSOCIATED' || piece.owner.kind === 'SEGMENT_UNASSOCIATED') &&
          /\S/u.test(line.unit.line.text.slice(piece.range.start, piece.range.end)))) pending++;
    }
    if (pending) report({ origin: 'STRUCTURE', code: 'UNASSOCIATED_CONTENT', pageNumber: page.pageNumber, count: pending });
    if (page.unresolved.length) {
      report({ origin: 'STRUCTURE', code: 'UNRESOLVED_READING_ORDER', pageNumber: page.pageNumber, count: page.unresolved.length });
    }
  }
  return { documentId: source.documentId, source, pages, contexts, contextBoundaries, contextsByQuestion,
    diagnostics, omittedDiagnosticCount, priorDiagnosticSources };
}
