import { MAX_PDF_SPATIAL_RECORDS } from '../spatial/pdf-spatial-limits.ts';
import type { PdfReadingBand } from '../spatial/pdf-reading-layout.types.ts';
import { DOCUMENT_VALIDATION_LIMITS as LIMITS } from '../validators/document-validation-limits.ts';
import { MAX_ALTERNATIVE_MARKERS_PER_LINE } from './alternative-marker-recognizer.ts';
import { SharedContextError } from './shared-context.types.ts';
import { questionNumber } from './shared-context-references.ts';
import { inspectSegmentationOrder } from './question-segmentation-input.ts';
import type { CrossPageQuestion, CrossPageQuestionAnchor, CrossPageReconstruction } from './cross-page.types.ts';
import type { SharedContextLine, SharedContextOptions, SharedContextPage } from './shared-context.types.ts';
import type { QuestionLineUnit, QuestionSegmentationPage } from './question-segmentation.types.ts';

export interface ContextLine extends SharedContextLine {
  pieces: SharedContextLine['pieces'];
}

export interface ContextPage extends SharedContextPage {
  readonly pageNumber: number;
  readonly lines: readonly ContextLine[];
  readonly reliable: boolean;
  readonly localBarriers?: ReturnType<typeof inspectSegmentationOrder>;
  readonly explicitEnds: ReadonlySet<ContextLine['unit']['line']>;
}

interface QuestionRecord {
  readonly question: CrossPageQuestion;
  readonly number: number | null;
  scope?: string;
  position: number;
  hasText: boolean;
  hasAlternatives: boolean;
}

interface Bucket {
  count: number;
  readonly first: QuestionRecord;
}

export function isUtf16Boundary(text: string, offset: number): boolean {
  if (offset === 0 || offset === text.length) return true;
  return !((text.charCodeAt(offset - 1) & 0xfc00) === 0xd800 && (text.charCodeAt(offset) & 0xfc00) === 0xdc00);
}

function validIdentifier(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && value.length <= LIMITS.MAX_IDENTIFIER_LENGTH;
}

function anchorKey(anchor: CrossPageQuestionAnchor): string {
  return anchor.pageNumber + ':' + anchor.segmentId;
}

function fail(): never {
  throw new SharedContextError('INVALID_OWNERSHIP');
}

function limit(): never {
  throw new SharedContextError('LIMIT_EXCEEDED');
}

const questionOwners = new Set([
  'QUESTION_MARKER', 'STEM', 'SEGMENT_AMBIGUOUS', 'SEGMENT_UNASSOCIATED', 'ALTERNATIVE_MARKER', 'ALTERNATIVE_BODY',
]);

function addToIndex(index: Map<number, Bucket>, record: QuestionRecord): void {
  if (record.number === null) return;
  const bucket = index.get(record.number);
  if (bucket) bucket.count++;
  else index.set(record.number, { count: 1, first: record });
}

export function inspectSharedContextInput(source: CrossPageReconstruction, options: SharedContextOptions) {
  if (!source || !validIdentifier(source.documentId) ||
      (options.expectedDocumentId !== undefined && options.expectedDocumentId !== source.documentId) ||
      !Array.isArray(source.pages) || !Array.isArray(source.questions) || !Array.isArray(source.boundaries) ||
      (options.questionScopes !== undefined && !Array.isArray(options.questionScopes)) ||
      source.boundaries.length !== Math.max(0, source.pages.length - 1)) {
    throw new SharedContextError('INVALID_DOCUMENT');
  }
  if (source.pages.length > LIMITS.MAX_PAGES || source.questions.length > MAX_PDF_SPATIAL_RECORDS ||
      (options.questionScopes?.length ?? 0) > MAX_PDF_SPATIAL_RECORDS) limit();

  const records = new Map<CrossPageQuestionAnchor, QuestionRecord>();
  const anchors = new Map<string, QuestionRecord>();
  for (const question of source.questions) {
    if (!question) fail();
    const { anchor, original } = question;
    if (!anchor || !original?.source?.marker ||
        !Number.isSafeInteger(anchor.pageNumber) || !validIdentifier(anchor.segmentId) ||
        anchor.pageNumber !== original.source.pageNumber || anchor.segmentId !== original.source.id ||
        anchors.has(anchorKey(anchor))) fail();
    const record = { question, number: questionNumber(original.source.marker.originalNumber), position: -1,
      hasText: false, hasAlternatives: false };
    records.set(anchor, record);
    anchors.set(anchorKey(anchor), record);
  }

  for (const entry of options.questionScopes ?? []) {
    if (!entry || entry.documentId !== source.documentId || !validIdentifier(entry.scope)) {
      throw new SharedContextError('INVALID_DOCUMENT');
    }
    const record = entry.question && anchors.get(anchorKey(entry.question));
    if (!record || record.scope !== undefined) fail();
    record.scope = entry.scope;
  }
  const numbers = new Map<number, Bucket>();
  const scopes = new Map<string, Map<number, Bucket>>();
  const alternatives = new Map<string, CrossPageQuestionAnchor>();
  const linePositions = new Map<ContextLine, number>();
  let previousPage = 0;
  let units = 0;
  let fragments = 0;
  let characters = 0;
  let questionPosition = 0;
  let documentPosition = 0;

  const pages: ContextPage[] = [];
  const localOrders = new Map<number, ReturnType<typeof inspectSegmentationOrder>>();
  const pageIndexes = new Map<number, number>();
  const localPageCount = [0];
  for (const [pageIndex, page] of source.pages.entries()) {
    const segmentation = page?.source?.source;
    const reading = segmentation?.source;
    const pageNumber = segmentation?.pageNumber;
    const boundary = source.boundaries[pageIndex - 1];
    if (!Number.isSafeInteger(pageNumber) || pageNumber! <= previousPage || pageNumber! > LIMITS.MAX_PAGES ||
        (pageIndex > 0 && (boundary?.fromPage !== previousPage || boundary.toPage !== pageNumber ||
          !Array.isArray(boundary.evidence) || (boundary.question !== null && !records.has(boundary.question)) ||
          (boundary.decision === 'CONTINUED' && boundary.question === null)))) {
      throw new SharedContextError('INVALID_DOCUMENT');
    }
    if (!segmentation || !reading || reading.pageNumber !== pageNumber || !Array.isArray(page.lines) ||
        !Array.isArray(reading.readingOrder) || !Array.isArray(reading.bands) ||
        !Array.isArray(segmentation.unassociated) || !Array.isArray(page.source.segments) ||
        page.unresolved !== reading.unresolved || page.unassigned !== segmentation.upstreamUnassigned ||
        !Array.isArray(page.unresolved) || !Array.isArray(page.unassigned)) fail();
    units += page.lines.length + page.unassigned.length;
    if (units > MAX_PDF_SPATIAL_RECORDS) limit();
    for (const item of page.unassigned) {
      if (item?.item?.source?.pageNumber !== pageNumber || typeof item.item.source.text !== 'string') fail();
      characters += item.item.source.text.length;
    }
    for (const entry of page.unresolved) {
      if (entry?.block?.pageNumber !== pageNumber || !Array.isArray(entry.block.lines)) fail();
      units += entry.block.lines.length;
      if (units > MAX_PDF_SPATIAL_RECORDS) limit();
      for (const line of entry.block.lines) {
        if (!line || line.pageNumber !== pageNumber || typeof line.text !== 'string') fail();
        characters += line.text.length + 1;
      }
    }
    if (characters > LIMITS.MAX_AGGREGATE_TEXT_CHARS + MAX_PDF_SPATIAL_RECORDS) limit();

    const sources = new Set(page.source.segments);
    const unassociated: QuestionSegmentationPage['unassociated'] = segmentation.unassociated;
    const explicitEnds = new Set(unassociated.filter(entry => entry.reason === 'END_MARKER')
      .map(entry => entry.unit.line));
    const lines: ContextLine[] = [];
    const seen = new Set<string>();
    let lineIndex = 0;
    for (const entry of reading.readingOrder) {
      if (!entry?.block || !Array.isArray(entry.block.lines) || !reading.bands[entry.bandIndex]) fail();
      for (const [index, line] of entry.block.lines.entries()) {
        const value = page.lines[lineIndex++];
        if (!value?.unit || value.unit.line !== line || value.unit.entry !== entry || value.unit.lineIndex !== index ||
            line.pageNumber !== pageNumber || typeof line.text !== 'string' || !validIdentifier(line.id) ||
            seen.has(line.id) || !Array.isArray(line.separators) || !Array.isArray(value.pieces) || !value.pieces.length ||
            value.pieces.length > 2 * MAX_ALTERNATIVE_MARKERS_PER_LINE + 3 ||
            value.unit.range.start !== 0 || value.unit.range.end !== line.text.length ||
            value.unit.lineBreakAfter !== (index < entry.block.lines.length - 1)) fail();

        seen.add(line.id);
        characters += line.text.length + Number(value.unit.lineBreakAfter);
        fragments += value.pieces.length;
        if (characters > LIMITS.MAX_AGGREGATE_TEXT_CHARS + MAX_PDF_SPATIAL_RECORDS ||
            fragments > MAX_PDF_SPATIAL_RECORDS * 3) limit();

        let offset = 0;
        for (const [pieceIndex, piece] of value.pieces.entries()) {
          const end = piece?.range?.end;
          if (!piece?.owner || piece.range.start !== offset || !Number.isSafeInteger(end) || end < offset ||
              end > line.text.length || !isUtf16Boundary(line.text, end) ||
              (end === offset && value.pieces.length !== 1) ||
              piece.lineBreakAfter !== (pieceIndex === value.pieces.length - 1 && value.unit.lineBreakAfter)) fail();
          const { owner } = piece;
          if (owner.kind !== 'UNASSOCIATED' && owner.kind !== 'AMBIGUOUS' && owner.kind !== 'PERIPHERAL') {
            if (!('question' in owner) || !questionOwners.has(owner.kind)) fail();
            const record = records.get(owner.question);
            if (!record) fail();
            if (owner.kind === 'QUESTION_MARKER') {
              const { original } = record.question;
              if (record.position !== -1 || record.question.anchor.pageNumber !== pageNumber ||
                  original.questionMarker.unit !== value.unit || original.questionMarker.range.start !== offset ||
                  original.questionMarker.range.end !== end || !sources.delete(original) ||
                  source.questions[questionPosition++] !== record.question) fail();
              record.position = documentPosition;
              addToIndex(numbers, record);
              if (record.scope !== undefined) {
                const indexByScope = scopes.get(record.scope) ?? new Map<number, Bucket>();
                scopes.set(record.scope, indexByScope);
                addToIndex(indexByScope, record);
              }
            } else if (record.position === -1) {
              // O espaço anterior ao marcador pode ficar no mesmo segmento.
              if (owner.kind !== 'SEGMENT_UNASSOCIATED' || record.question.original.questionMarker.unit !== value.unit) fail();
            }
            if (owner.kind === 'STEM' || owner.kind === 'ALTERNATIVE_BODY') {
              record.hasText ||= /\S/u.test(line.text.slice(offset, end));
            }
            if (owner.kind === 'ALTERNATIVE_MARKER' || owner.kind === 'ALTERNATIVE_BODY') {
              const alternative = owner.alternative;
              if (!alternative || !validIdentifier(alternative.lineId)) fail();
              const key = [alternative.pageNumber, alternative.offset, alternative.lineId].join(':');
              if (owner.kind === 'ALTERNATIVE_MARKER') {
                const marker = owner.marker;
                if (alternative.pageNumber !== pageNumber || alternative.lineId !== line.id ||
                    alternative.offset !== offset || alternatives.has(key) ||
                    marker?.range?.start !== offset || marker.range.end !== end ||
                    !marker.labelRange || !Number.isSafeInteger(marker.labelRange.start) ||
                    !Number.isSafeInteger(marker.labelRange.end) || marker.labelRange.start < offset ||
                    marker.labelRange.end > end || marker.labelRange.end <= marker.labelRange.start ||
                    !isUtf16Boundary(line.text, marker.labelRange.start) || !isUtf16Boundary(line.text, marker.labelRange.end)) fail();
                alternatives.set(key, owner.question);
                record.hasAlternatives = true;
              } else if (alternatives.get(key) !== owner.question) fail();
            }
          }
          offset = end;
        }
        if (offset !== line.text.length) fail();
        const indexed = { unit: value.unit, pieces: value.pieces };
        linePositions.set(indexed, documentPosition++);
        lines.push(indexed);
      }
    }
    if (lineIndex !== page.lines.length || sources.size !== 0) fail();
    const unresolvedBlocks: ContextPage['unresolved'] = page.unresolved;
    const localOnly = reading.bands.some((band: PdfReadingBand) => band?.localOnly);
    const hasUncertainty = localOnly || unresolvedBlocks.some(({ block }) =>
      block.lines.some(line => line.association === 'INCONCLUSIVE_CORRIDOR'));
    const order = hasUncertainty ? inspectSegmentationOrder(reading) : undefined;
    if (localOnly && order) localOrders.set(pageNumber!, order);
    pageIndexes.set(pageNumber!, pageIndex);
    localPageCount.push(localPageCount[pageIndex] + Number(localOnly));
    pages.push({ source: page.source, lines, unresolved: page.unresolved, unassigned: page.unassigned,
      pageNumber: pageNumber!, reliable: reading.kind !== 'AMBIGUOUS' && !page.unresolved.length,
      ...(order?.onlyLocatedUncertainty && { localBarriers: order }), explicitEnds });
    previousPage = pageNumber!;
  }
  if (questionPosition !== source.questions.length) fail();
  function contextTargetOutsideLocalOrder(origin: QuestionLineUnit, target: QuestionLineUnit): boolean {
    const from = origin.line.pageNumber;
    const to = target.line.pageNumber;
    if (from === to) return localOrders.get(from)?.crossesLocalScope(origin.line, target.line) ?? false;
    const first = pageIndexes.get(from)!;
    const last = pageIndexes.get(to)!;
    return localPageCount[Math.max(first, last) + 1] > localPageCount[Math.min(first, last)];
  }
  return { pages, records, numbers, scopes, linePositions, contextTargetOutsideLocalOrder };
}
