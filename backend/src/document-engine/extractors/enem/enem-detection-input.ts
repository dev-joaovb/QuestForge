import type {
  CrossPageQuestionAnchor, CrossPagePage, QuestionTextRange, SharedContextConsolidation, SharedContextLine,
} from '../../segmentation/index.ts';
import { MAX_MARKER_LENGTH } from '../../segmentation/question-marker-recognizer.ts';
import { isUtf16Boundary } from '../../segmentation/shared-context-input.ts';
import { MAX_PDF_SPATIAL_RECORDS } from '../../spatial/pdf-spatial-limits.ts';
import { DOCUMENT_VALIDATION_LIMITS as LIMITS } from '../../validators/document-validation-limits.ts';
import { EnemDetectionError, type EnemLocation } from './enem-detection.types.ts';

function invalid(): never {
  throw new EnemDetectionError('INVALID_INPUT');
}

function limit(): never {
  throw new EnemDetectionError('LIMIT_EXCEEDED');
}

export function enemMarkerText(text: string, { start, end }: QuestionTextRange): string | null {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end > text.length ||
      end <= start || end - start > MAX_MARKER_LENGTH || !isUtf16Boundary(text, start) ||
      !isUtf16Boundary(text, end)) return null;
  const marker = text.slice(start, end);
  return /[\uD800-\uDFFF]/u.test(marker) ? null : marker;
}

export function enemLocation(line: SharedContextLine, range = line.unit.range): EnemLocation {
  const original = line.unit.line;
  return { pageNumber: original.pageNumber, blockId: line.unit.entry.block.id, lineId: original.id, range, source: line };
}

/** Valida as referências efetivamente consumidas, sem reprocessar as etapas anteriores. */
export function inspectEnemSource(source: SharedContextConsolidation) {
  if (!source || typeof source.documentId !== 'string' || !source.documentId.trim() ||
      source.documentId.length > LIMITS.MAX_IDENTIFIER_LENGTH || source.source?.documentId !== source.documentId ||
      !Array.isArray(source.pages) || !Array.isArray(source.source.pages) || !Array.isArray(source.source.questions) ||
      !Array.isArray(source.source.boundaries) || source.source.pages.length !== source.pages.length ||
      source.source.boundaries.length !== Math.max(0, source.pages.length - 1)) invalid();
  if (source.pages.length > LIMITS.MAX_PAGES || source.source.questions.length > MAX_PDF_SPATIAL_RECORDS) limit();

  const questions = new Map<CrossPageQuestionAnchor, SharedContextConsolidation['source']['questions'][number]>();
  const pending = new Set<CrossPageQuestionAnchor>();
  for (const question of source.source.questions) {
    const anchor = question?.anchor;
    if (!anchor || question.original?.source?.id !== anchor.segmentId ||
        question.original.source.pageNumber !== anchor.pageNumber || questions.has(anchor)) invalid();
    questions.set(anchor, question);
    pending.add(anchor);
  }

  let records = 0;
  let characters = 0;
  let pieces = 0;
  let before = 0;
  const pageResults: {
    readonly pageNumber: number;
    readonly page: SharedContextConsolidation['pages'][number];
    readonly observable: boolean;
    readonly unresolved: boolean;
  }[] = [];
  for (const [index, page] of source.pages.entries()) {
    const prior = source.source.pages[index];
    const pageNumber = page?.source?.source?.pageNumber;
    const reading = page?.source?.source?.source;
    const boundary = source.source.boundaries[index - 1];
    if (!Number.isSafeInteger(pageNumber) || pageNumber! <= before || pageNumber! > LIMITS.MAX_PAGES ||
        !reading || !Array.isArray(reading.bands) || !Array.isArray(page.source.source.ambiguous) ||
        reading.pageNumber !== pageNumber || page.source !== prior?.source ||
        !Array.isArray(page.lines) || !Array.isArray(prior.lines) || page.lines.length !== prior.lines.length ||
        !Array.isArray(page.unresolved) || !Array.isArray(page.unassigned) ||
        page.unresolved !== prior.unresolved || page.unassigned !== prior.unassigned ||
        (index > 0 && (boundary?.fromPage !== before || boundary.toPage !== pageNumber))) invalid();
    before = pageNumber!;
    records += page.lines.length + page.unassigned.length;
    if (records > MAX_PDF_SPATIAL_RECORDS) limit();

    function countText(text: unknown): void {
      if (typeof text !== 'string') invalid();
      characters += text.length;
      if (characters > LIMITS.MAX_AGGREGATE_TEXT_CHARS + MAX_PDF_SPATIAL_RECORDS) limit();
    }

    const unassigned: CrossPagePage['unassigned'] = page.unassigned;
    for (const entry of unassigned) countText(entry?.item?.source?.text);
    for (const entry of page.unresolved) {
      if (!Array.isArray(entry?.block?.lines)) invalid();
      records += entry.block.lines.length;
      if (records > MAX_PDF_SPATIAL_RECORDS) limit();
      for (const line of entry.block.lines) countText(line?.text);
    }

    let observable = false;
    for (const [lineIndex, line] of page.lines.entries()) {
      const originalLine = prior.lines[lineIndex];
      const original = line?.unit?.line;
      if (!original || line.unit !== originalLine?.unit || original.pageNumber !== pageNumber ||
          !line.unit.entry?.block || !reading.bands[line.unit.entry.bandIndex] ||
          typeof original.id !== 'string' || !original.id || original.id.length > LIMITS.MAX_IDENTIFIER_LENGTH ||
          typeof line.unit.entry.block.id !== 'string' || !line.unit.entry.block.id ||
          line.unit.entry.block.id.length > LIMITS.MAX_IDENTIFIER_LENGTH ||
          !Array.isArray(original.separators) || !Array.isArray(line.pieces) || line.pieces.length === 0 ||
          line.unit.range?.start !== 0 || line.unit.range.end !== original.text?.length) invalid();
      countText(original.text);
      observable ||= /\S/u.test(original.text);
      pieces += line.pieces.length;
      if (pieces > MAX_PDF_SPATIAL_RECORDS * 3) limit();
      let offset = 0;
      for (const [pieceIndex, piece] of line.pieces.entries()) {
        const end = piece?.range?.end;
        if (!piece?.owner || piece.range.start !== offset || !Number.isSafeInteger(end) || end < offset ||
            end > original.text.length || !isUtf16Boundary(original.text, end) ||
            (end === offset && line.pieces.length !== 1) ||
            piece.lineBreakAfter !== (pieceIndex === line.pieces.length - 1 && line.unit.lineBreakAfter)) invalid();
        const { owner } = piece;
        if ('question' in owner) {
          const priorPiece = originalLine.pieces[pieceIndex];
          // A consolidação de contextos só subdivide linhas sem proprietário de questão.
          if (!questions.has(owner.question) || priorPiece?.owner !== owner ||
              priorPiece.range.start !== offset || priorPiece.range.end !== end) invalid();
        }
        if (owner.kind === 'QUESTION_MARKER') {
          const marker = questions.get(owner.question)?.original.questionMarker;
          if (!marker || marker.unit !== line.unit || marker.range.start !== offset || marker.range.end !== end ||
              !pending.delete(owner.question)) invalid();
        }
        if (owner.kind === 'ALTERNATIVE_MARKER') {
          const label = owner.marker?.labelRange;
          const alternative = owner.alternative;
          if (alternative?.pageNumber !== pageNumber || alternative.lineId !== original.id ||
              alternative.offset !== offset || owner.marker?.range?.start !== offset || owner.marker.range.end !== end ||
              !label || !Number.isSafeInteger(label.start) || !Number.isSafeInteger(label.end) ||
              label.start < offset || label.end > end || label.end <= label.start ||
              !isUtf16Boundary(original.text, label.start) || !isUtf16Boundary(original.text, label.end)) invalid();
        }
        offset = end;
      }
      if (offset !== original.text.length) invalid();
    }
    pageResults.push({ pageNumber: pageNumber!, page, observable,
      unresolved: !!(page.unresolved.length || unassigned.some(entry => /\S/u.test(entry.item.source.text)) ||
        reading.kind === 'AMBIGUOUS') });
  }
  if (pending.size > 0) invalid();
  return { questions, pages: pageResults };
}
