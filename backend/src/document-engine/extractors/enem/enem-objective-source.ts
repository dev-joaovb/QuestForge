import { indexCrossPages, type IndexedCrossPage } from '../../segmentation/cross-page-input.ts';
import {
  crossPageProvenance, hasReliableOrder, initialQuestionEnding, lastPositions, questionEndingAtStop, readPrefix,
} from '../../segmentation/cross-page-reconstruction.ts';
import { classifyPagePeriphery } from '../../segmentation/cross-page-periphery.ts';
import { edgeSample, isIndependentSection } from '../../segmentation/cross-page-policy.ts';
import {
  assessContextBoundary, canOwnContextLine, contextTransitionBlocked, sameContextRun,
} from '../../segmentation/shared-context-layout.ts';
import { readSharedContextRecognition, recognizeSharedContext } from '../../segmentation/shared-context-recognizer.ts';
import { inspectSharedContextInput, isUtf16Boundary, type ContextLine, type ContextPage } from '../../segmentation/shared-context-input.ts';
import type { QuestionLineUnit } from '../../segmentation/question-segmentation.types.ts';
import {
  MAX_SHARED_CONTEXT_ASSOCIATIONS, MAX_SHARED_CONTEXT_TARGETS, parseContextReference,
} from '../../segmentation/shared-context-references.ts';
import type {
  CrossPageBoundary, CrossPageOwner, CrossPageQuestion, QuestionTextRange, SharedContextConsolidation, SharedContextLocation,
  SharedContextTarget,
} from '../../segmentation/index.ts';
import { MAX_PDF_SPATIAL_RECORDS } from '../../spatial/pdf-spatial-limits.ts';
import { EnemDetectionError } from './enem-detection.types.ts';
import { recognizeEnemQuestionMarker } from './enem-markers.ts';
import { validObjectivePrefix, type ObjectiveContinuationOrigin } from './enem-objective-continuation.ts';
import type { EnemObjectiveExtractionOptions } from './enem-objective.types.ts';

export type EnemLocalBarriers = ReadonlyMap<number, NonNullable<ContextPage['localBarriers']>>;

export function crossesEnemBarrier(barriers: EnemLocalBarriers, previous: QuestionLineUnit, current: QuestionLineUnit): boolean {
  return previous.line.pageNumber === current.line.pageNumber &&
    (barriers.get(current.line.pageNumber)?.crossesLocatedBarrier(previous.line, current.line,
      previous.entry !== current.entry) ?? false);
}

function invalid(): never {
  throw new EnemDetectionError('INVALID_INPUT');
}

function limit(): never {
  throw new EnemDetectionError('LIMIT_EXCEEDED');
}

export function sameRange(a: QuestionTextRange, b: QuestionTextRange): boolean {
  return !!a && !!b && a.start === b.start && a.end === b.end;
}

export function effectiveExplicitEnds(page: SharedContextConsolidation['pages'][number]) {
  return new Set(page.source.source.unassociated.filter(({ reason }) => reason === 'END_MARKER')
    .map(({ unit }) => unit.line));
}

function validRange(text: string, range: QuestionTextRange): boolean {
  return !!range && Number.isSafeInteger(range.start) && Number.isSafeInteger(range.end) &&
    range.start >= 0 && range.end >= range.start && range.end <= text.length &&
    isUtf16Boundary(text, range.start) && isUtf16Boundary(text, range.end);
}

function sameOwner(actual: CrossPageOwner, original: CrossPageOwner, question: CrossPageQuestion | undefined): boolean {
  if (actual.kind !== original.kind) return false;
  if (!('question' in original)) return true;
  if (!('question' in actual) || actual.question !== question?.anchor) return false;
  if (original.kind !== 'ALTERNATIVE_MARKER' && original.kind !== 'ALTERNATIVE_BODY') return true;
  if (actual.kind !== 'ALTERNATIVE_MARKER' && actual.kind !== 'ALTERNATIVE_BODY') return false;
  const a = actual.alternative;
  const b = original.alternative;
  if (!a || a.pageNumber !== b.pageNumber || a.lineId !== b.lineId || a.offset !== b.offset) return false;
  if (original.kind === 'ALTERNATIVE_BODY') return true;
  return !!actual.marker && !!original.marker && actual.marker.format === original.marker.format &&
    sameRange(actual.marker.labelRange, original.marker.labelRange);
}

const blockedContinuation = new Set([
  'PAGE_GAP', 'EMPTY_PAGE', 'UNRELIABLE_ORDER', 'INCOMPATIBLE_LAYOUT', 'CONTRADICTORY_CUE',
  'INDEPENDENT_SECTION', 'EXPLICIT_END', 'AMBIGUOUS_PREFIX', 'INVALID_STRATEGY',
]);

/** Conferência do cursor e dos eventos terminais, sem reexecutar a estratégia de continuidade. */
function verifyQuestionEndings(
  pages: readonly IndexedCrossPage[],
  questions: ReadonlyMap<CrossPageQuestion['original'], CrossPageQuestion>,
  boundaries: ReadonlyMap<number, CrossPageBoundary>,
): void {
  const endings = new Map<CrossPageQuestion, ReturnType<typeof initialQuestionEnding>>();
  let cursor: CrossPageQuestion | undefined;
  let lastOrigin = false;
  for (const [index, page] of pages.entries()) {
    const previous = pages[index - 1];
    if (previous) {
      const boundary = boundaries.get(page.pageNumber)!;
      if (boundary.question !== (cursor?.anchor ?? null)) invalid();
      if (cursor) {
        const ending = endings.get(cursor)!;
        if (ending.continuation === 'POSSIBLE') {
          if (boundary.suspension) invalid();
          if (boundary.decision === 'CONTINUED') {
            const stop = boundary.prefixStop;
            if (!lastOrigin) invalid();
            if (stop) {
              endings.set(cursor, questionEndingAtStop(stop));
              cursor = undefined;
            }
          } else {
            if (boundary.prefixStop) invalid();
            const prefix = lastOrigin && page.pageNumber === previous.pageNumber + 1 &&
              hasReliableOrder(previous) && hasReliableOrder(page) ? readPrefix(page) : undefined;
            const stop = prefix && (prefix.stop === 'NEW_QUESTION' || prefix.stop === 'EXPLICIT_END') &&
              !prefix.lines.some(({ line }) => /\S/u.test(line.unit.line.text)) ? prefix.stop : undefined;
            const closing = boundary.evidence.filter(item => item === 'NEW_QUESTION' || item === 'EXPLICIT_END');
            if (stop ? boundary.decision !== 'REJECTED' || closing.length !== 1 || closing[0] !== stop : closing.length) invalid();
            endings.set(cursor, questionEndingAtStop(stop));
            cursor = undefined;
          }
        } else {
          const sourceEnd = cursor.original.source.end;
          const suspension = page.pageNumber === previous.pageNumber + 1 && sourceEnd.continuation === 'UNDETERMINED'
            ? sourceEnd.reason : undefined;
          if (boundary.decision === 'CONTINUED' || boundary.prefixStop || boundary.suspension !== suspension ||
              (suspension && !boundary.evidence.includes('SUSPENDED'))) invalid();
          cursor = undefined;
        }
      } else if (boundary.suspension || boundary.prefixStop || boundary.decision === 'CONTINUED') invalid();
    }
    const positions = lastPositions(page);
    for (const { original, anchor } of page.questions) {
      const question = questions.get(original);
      if (!question || endings.has(question)) invalid();
      const origin = positions.get(anchor);
      endings.set(question, initialQuestionEnding(original, origin?.piece.owner));
      cursor = question;
      lastOrigin = !!origin;
    }
  }
  if (endings.size !== questions.size) invalid();
  for (const [question, ending] of endings) {
    if (question.end !== ending.end || question.continuation !== ending.continuation) invalid();
  }
}

export function verifyObjectiveSource(source: SharedContextConsolidation, options: EnemObjectiveExtractionOptions) {
  const cross = source.source;
  const { records, pages, numbers, scopes, linePositions, contextTargetOutsideLocalOrder } = inspectSharedContextInput(cross, {
    expectedDocumentId: source.documentId, questionScopes: options.questionScopes,
  });
  const original = indexCrossPages({ documentId: source.documentId, pages: pages.map(page => ({
    documentId: source.documentId, source: page.source,
  })) }, crossPageProvenance(cross), recognizeEnemQuestionMarker);
  classifyPagePeriphery(original);

  const extensions = new Map<number, { question: CrossPageQuestion; start: number; end: number }>();
  const questions = new Map(cross.questions.map(question => [question.original, question]));
  const boundaries = new Map(cross.boundaries.map(boundary => [boundary.toPage, boundary]));
  verifyQuestionEndings(original, questions, boundaries);
  for (const question of cross.questions) {
    let previous = question.anchor.pageNumber;
    if (!Array.isArray(question.extensions)) invalid();
    if (question.extensions.length > pages.length) limit();
    if (question.extensions.length && question.original.source.end.continuation !== 'POSSIBLE') invalid();
    for (const extension of question.extensions) {
      if (previous !== question.anchor.pageNumber && boundaries.get(previous)?.prefixStop) invalid();
      if (!extension) invalid();
      const { pageNumber, startLine, endLine } = extension;
      const boundary = boundaries.get(pageNumber);
      if (pageNumber !== previous + 1 || boundary?.fromPage !== previous || boundary.question !== question.anchor ||
          boundary.decision !== 'CONTINUED' || boundary.suspension ||
          boundary.evidence.some(item => blockedContinuation.has(item)) ||
          !Number.isSafeInteger(startLine) || !Number.isSafeInteger(endLine) ||
          startLine < 0 || endLine <= startLine || extensions.has(pageNumber)) invalid();
      extensions.set(pageNumber, { question, start: startLine, end: endLine });
      previous = pageNumber;
    }
  }

  if (!Array.isArray(source.contexts) || !Array.isArray(source.contextBoundaries) ||
      !(source.contextsByQuestion instanceof Map)) invalid();
  if (source.contexts.length > MAX_PDF_SPATIAL_RECORDS || source.contextBoundaries.length > pages.length ||
      source.contextsByQuestion.size > records.size) limit();

  const contexts = new Map(source.contexts.map(context => {
    if (!context?.anchor || !Number.isSafeInteger(context.anchor.pageNumber) ||
        typeof context.anchor.lineId !== 'string' || !Array.isArray(context.targets)) invalid();
    return [context.anchor, context];
  }));
  if (contexts.size !== source.contexts.length) invalid();
  const contextHeadingKey = (page: number, id: string) => page + ':' + id;
  const contextHeadings = new Set(source.contexts.map(({ anchor }) => contextHeadingKey(anchor.pageNumber, anchor.lineId)));
  if (contextHeadings.size !== source.contexts.length) invalid();
  const locations = new Map<string, ContextLine | null>([...contextHeadings].map(key => [key, null]));
  for (const { ending } of source.contexts) {
    if (ending) locations.set(contextHeadingKey(ending.pageNumber, ending.lineId), null);
  }
  const runs = new Map<SharedContextLocation, { last: ContextLine; hasBody: boolean; ending: ContextLine | null }>();
  const explicitEnds = new Set<ContextLine>();
  const contextContinuations = new Map<number, SharedContextLocation>();
  const continuationOrigins = new Map<CrossPageQuestion['anchor'], ObjectiveContinuationOrigin>();
  const recognize = options.recognizeContext ?? recognizeSharedContext;
  function recognizeAt(line: ContextLine) {
    const original = line.unit.line;
    const text = edgeSample(original.text);
    return readSharedContextRecognition(recognize, {
      text, truncated: text.length !== original.text.length, lineId: original.id, pageNumber: original.pageNumber,
      bandIndex: line.unit.entry.bandIndex, orderEvidence: line.unit.entry.evidence,
      owners: line.pieces.map(piece => piece.owner.kind),
    });
  }
  for (const boundary of source.contextBoundaries) {
    if (!boundary?.source) invalid();
    const { fromPage, toPage } = boundary.source;
    if (!contexts.has(boundary.context) || boundaries.get(toPage) !== boundary.source) invalid();
    if (boundary.decision !== 'CONTINUED') continue;
    if (toPage !== fromPage + 1 || boundary.reason !== 'EXPLICIT_CONTEXT_CONTINUATION' ||
        contextContinuations.has(toPage)) invalid();
    contextContinuations.set(toPage, boundary.context);
  }

  for (const [pageIndex, page] of pages.entries()) {
    const canonical = original[pageIndex];
    if (canonical.lines.length !== page.lines.length) invalid();
    const anchors = new Map(canonical.questions.map(question => [question.anchor, questions.get(question.original)]));
    const extension = extensions.get(page.pageNumber);
    if (extension && !validObjectivePrefix(original[pageIndex - 1], canonical, continuationOrigins.get(extension.question.anchor),
      extension.start, extension.end, boundaries.get(page.pageNumber)!)) invalid();
    if (boundaries.get(page.pageNumber)?.decision === 'CONTINUED' && !extension) invalid();
    const firstContent = contextContinuations.has(page.pageNumber) ? page.lines.find(line =>
      line.pieces[0].owner.kind !== 'PERIPHERAL' && /\S/u.test(line.unit.line.text)) : undefined;
    let previousContent: ContextLine | undefined;
    let previousContext: SharedContextLocation | undefined;
    for (const [lineIndex, line] of page.lines.entries()) {
      const prior = canonical.lines[lineIndex];
      const effective = source.pages[pageIndex].lines[lineIndex];
      if (line.unit !== prior.unit || effective.unit !== line.unit || /[\uD800-\uDFFF]/u.test(line.unit.line.text)) invalid();
      const lineKey = contextHeadingKey(page.pageNumber, line.unit.line.id);
      if (locations.has(lineKey)) locations.set(lineKey, line);
      if (page.explicitEnds.has(line.unit.line)) explicitEnds.add(line);
      const inExtension = !!extension && lineIndex >= extension.start && lineIndex < extension.end;
      if (inExtension && prior.pieces[0].owner.kind !== 'PERIPHERAL') {
        if (prior.pieces.length !== 1 || prior.pieces[0].owner.kind !== 'UNASSOCIATED' ||
            line.pieces.some(({ owner }) => (owner.kind !== 'STEM' && owner.kind !== 'ALTERNATIVE_MARKER' &&
              owner.kind !== 'ALTERNATIVE_BODY') || owner.question !== extension.question.anchor)) invalid();
      } else if (line.pieces.length !== prior.pieces.length || line.pieces.some((piece, i) => {
        const raw = prior.pieces[i];
        return 'context' in piece.owner || !sameRange(piece.range, raw.range) ||
          !sameOwner(piece.owner, raw.owner, 'question' in raw.owner ? anchors.get(raw.owner.question) : undefined);
      })) invalid();
      for (let i = line.pieces.length - 1; i >= 0; i--) {
        const { owner, range } = line.pieces[i];
        if (!('question' in owner) || !/\S/u.test(line.unit.line.text.slice(range.start, range.end))) continue;
        const { kind, question } = owner;
        continuationOrigins.set(question, { line: prior,
          target: kind === 'ALTERNATIVE_MARKER' || kind === 'ALTERNATIVE_BODY' ? 'ALTERNATIVE_BODY' : 'STEM' });
        break;
      }

      const first = effective.pieces[0].owner;
      if ('context' in first) {
        const anchor = first.context;
        const context = contexts.get(anchor);
        if (!context || context.status !== 'DELIMITED' || !canOwnContextLine(page, line) ||
            page.explicitEnds.has(line.unit.line) || effective.pieces.length > 2 ||
            (effective.pieces.length === 2 && first.kind !== 'CONTEXT_MARKER') ||
            effective.pieces.some(({ owner }, i) => !('context' in owner) || owner.context !== anchor ||
              (i > 0 && owner.kind !== 'CONTEXT_BODY'))) invalid();
        const run = runs.get(anchor);
        if (!run) {
          if (first.kind !== 'CONTEXT_MARKER' || anchor.pageNumber !== page.pageNumber ||
              anchor.lineId !== line.unit.line.id || !sameRange(anchor.range, effective.pieces[0].range)) invalid();
        } else if (run.last.unit.line.pageNumber !== page.pageNumber) {
          const boundary = boundaries.get(page.pageNumber);
          const marker = recognizeAt(line);
          if (!boundary || run.ending || run.last.unit.line.pageNumber !== page.pageNumber - 1 ||
              contextContinuations.get(page.pageNumber) !== anchor || line !== firstContent ||
              first.kind !== 'CONTEXT_MARKER' || marker?.kind !== 'CONTINUE' ||
              effective.pieces[0].range.end !== marker.markerEnd || assessContextBoundary(boundary, pages[pageIndex - 1], run.last,
                page, line, true).decision !== 'CONTINUED') invalid();
        } else if (first.kind === 'CONTEXT_MARKER' || previousContent !== run.last ||
                   !sameContextRun(page, run.last, line) || isIndependentSection(line.unit.line.text)) invalid();
        const hasBody = effective.pieces.some(({ owner, range }) =>
          owner.kind === 'CONTEXT_BODY' && /\S/u.test(line.unit.line.text.slice(range.start, range.end)));
        runs.set(anchor, { last: line, hasBody: !!run?.hasBody || hasBody, ending: null });
      } else if (effective.pieces.length !== line.pieces.length || effective.pieces.some((piece, i) =>
        piece.owner !== line.pieces[i].owner || !sameRange(piece.range, line.pieces[i].range))) invalid();
      if (first.kind !== 'PERIPHERAL') {
        const currentContext = 'context' in first ? first.context : undefined;
        if (previousContext && previousContext !== currentContext) runs.get(previousContext)!.ending = line;
        previousContext = currentContext;
        previousContent = line;
      }
    }
  }

  let totalTargets = 0;
  const contextPages = new Map(pages.map(page => [page.pageNumber, page]));
  const links = new Map<CrossPageQuestion['anchor'], Set<SharedContextLocation>>();
  const pending = new Set<CrossPageQuestion['anchor']>();
  const ambiguousByScope = new Map<string | undefined, Set<number>>();
  for (const context of source.contexts) {
    totalTargets += context.targets.length;
    if (context.targets.length > MAX_SHARED_CONTEXT_TARGETS || totalTargets > MAX_SHARED_CONTEXT_ASSOCIATIONS) limit();
    const line = locations.get(contextHeadingKey(context.anchor.pageNumber, context.anchor.lineId));
    const ending = context.ending ? locations.get(contextHeadingKey(context.ending.pageNumber, context.ending.lineId)) : null;
    if (context.ending && (!ending || !sameRange(context.ending.range, ending.unit.range))) invalid();
    if (!line || !validRange(line.unit.line.text, context.anchor.range) ||
        !validRange(line.unit.line.text, context.reference) || context.reference.start < context.anchor.range.start ||
        context.reference.end > context.anchor.range.end) invalid();
    const marker = recognizeAt(line);
    if (marker?.kind !== 'START' || marker.scope !== context.scope || context.anchor.range.start !== 0 ||
        marker.markerEnd !== context.anchor.range.end || !sameRange(marker.reference, context.reference)) invalid();
    const observedReference = parseContextReference(line.unit.line.text, context.reference);
    if (observedReference.status !== context.referenceStatus || observedReference.targets.length !== context.targets.length ||
        observedReference.targets.some((number, i) => context.targets[i]?.number !== number)) invalid();
    if (!Array.isArray(context.terms) || context.terms.length !== observedReference.terms.length ||
        observedReference.terms.some((term, i) => {
          const received = context.terms[i];
          return !received || received.first !== term.first || received.last !== term.last ||
            !sameRange(received.range, term.range);
        })) invalid();
    const validSharedScope = observedReference.status === 'VALID' && context.targets.length >= 2;
    const claim = validSharedScope && context.status === 'DELIMITED';
    const run = runs.get(context.anchor);
    if (claim !== !!run) invalid();
    if (run) {
      const canClose = ending && (context.delimiter === 'QUESTION'
        ? ending.pieces.some(piece => piece.owner.kind === 'QUESTION_MARKER')
        : context.delimiter === 'NEW_CONTEXT'
          ? contextHeadings.has(contextHeadingKey(ending.unit.line.pageNumber, ending.unit.line.id))
          : context.delimiter === 'EXPLICIT_END' &&
            (explicitEnds.has(ending) || (ending.pieces[0].owner.kind === 'UNASSOCIATED' &&
              recognizeAt(ending)?.kind === 'END')));
      if (!canClose || run.ending !== ending || !run.hasBody || !context.hasBody ||
          contextTransitionBlocked(contextPages.get(ending.unit.line.pageNumber)!, run.last, ending)) invalid();
    }
    const position = linePositions.get(line)!;
    const minimum = ending ? linePositions.get(ending)! : position;
    if (minimum < position) invalid();
    let resolved = 0;
    let ambiguous = false;
    for (const target of context.targets) {
      const global = numbers.get(target.number);
      const candidate = context.scope === undefined ? global : scopes.get(context.scope)?.get(target.number);
      const expected: SharedContextTarget['status'] = !global ? 'NOT_FOUND'
        : !candidate ? 'INCOMPATIBLE_SCOPE' : candidate.count !== 1 ? 'AMBIGUOUS'
        : candidate.first.position < minimum ||
          contextTargetOutsideLocalOrder(line.unit, candidate.first.question.original.source.marker.unit)
          ? 'INCOMPATIBLE_POSITION' : 'RESOLVED';
      if (target.status !== expected) invalid();
      if (target.status === 'AMBIGUOUS') {
        ambiguous = true;
        const values = ambiguousByScope.get(context.scope) ?? new Set<number>();
        values.add(target.number);
        ambiguousByScope.set(context.scope, values);
      }
      if (target.status !== 'RESOLVED') continue;
      if (target.question !== candidate?.first.question.anchor) invalid();
      resolved++;
      if (!claim) {
        pending.add(target.question);
      } else {
        const candidates = links.get(target.question) ?? new Set<SharedContextLocation>();
        if (candidates.has(context.anchor)) invalid();
        candidates.add(context.anchor);
        links.set(target.question, candidates);
        if (context.association !== 'CONFIRMED') pending.add(target.question);
      }
    }
    const association = !validSharedScope || context.status === 'CONFLICT' ? 'REJECTED'
      : context.status === 'AMBIGUOUS' ? 'AMBIGUOUS'
      : !claim ? 'NOT_EVALUABLE' : resolved === context.targets.length ? 'CONFIRMED'
      : resolved ? 'PARTIAL' : ambiguous ? 'AMBIGUOUS' : 'REJECTED';
    if (context.association !== association) invalid();
  }
  if (links.size !== source.contextsByQuestion.size) invalid();
  for (const [question, anchors] of source.contextsByQuestion) {
    const expected = links.get(question);
    if (!expected || expected.size !== anchors.length || new Set(anchors).size !== anchors.length ||
        anchors.some((anchor: SharedContextLocation) => !expected.has(anchor))) invalid();
  }
  const ambiguousQuestions = new Set<CrossPageQuestion['anchor']>();
  for (const [anchor, record] of records) {
    if (record.number !== null && (ambiguousByScope.get(undefined)?.has(record.number) ||
        ambiguousByScope.get(record.scope)?.has(record.number))) ambiguousQuestions.add(anchor);
  }
  const localBarriers = new Map<number, NonNullable<ContextPage['localBarriers']>>();
  for (const page of pages) {
    if (page.localBarriers) localBarriers.set(page.pageNumber, page.localBarriers);
  }
  return { contexts, links, pending, ambiguousQuestions, localBarriers };
}
