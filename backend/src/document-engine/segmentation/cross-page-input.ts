import { MAX_PDF_SPATIAL_RECORDS } from '../spatial/pdf-spatial-limits.ts';
import { DOCUMENT_VALIDATION_LIMITS as LIMITS } from '../validators/document-validation-limits.ts';
import { MAX_ALTERNATIVE_MARKERS_PER_LINE } from './alternative-marker-recognizer.ts';
import { CrossPageReconstructionError } from './cross-page.types.ts';
import type { AlternativeReconstruction, AlternativeTextPiece } from './alternative-reconstruction.types.ts';
import type {
  CrossPageInput, CrossPageLine, CrossPageOwner, CrossPagePage, CrossPageQuestionAnchor, CrossPageTextPiece,
} from './cross-page.types.ts';
import type { QuestionLineUnit, QuestionTextRange } from './question-segmentation.types.ts';

interface IndexedLine extends CrossPageLine {
  pieces: CrossPageTextPiece[];
}

export interface IndexedCrossPage extends CrossPagePage {
  readonly pageNumber: number;
  readonly lines: readonly IndexedLine[];
  readonly questions: readonly { readonly anchor: CrossPageQuestionAnchor; readonly original: AlternativeReconstruction }[];
  readonly explicitEnds: ReadonlySet<CrossPageLine>;
}

function fail(): never {
  throw new CrossPageReconstructionError('INVALID_PAGE');
}

function limit(): never {
  throw new CrossPageReconstructionError('LIMIT_EXCEEDED');
}

function isBoundary(text: string, offset: number): boolean {
  const a = text.charCodeAt(offset - 1);
  const b = text.charCodeAt(offset);
  return !(a >= 0xd800 && a <= 0xdbff && b >= 0xdc00 && b <= 0xdfff);
}

function validRange(text: string, range: QuestionTextRange): boolean {
  return !!range && Number.isSafeInteger(range.start) && Number.isSafeInteger(range.end) &&
    range.start >= 0 && range.end >= range.start && range.end <= text.length &&
    isBoundary(text, range.start) && isBoundary(text, range.end);
}

export function indexCrossPages(input: CrossPageInput): IndexedCrossPage[] {
  if (!input || typeof input.documentId !== 'string' || !input.documentId.trim() ||
      input.documentId.length > LIMITS.MAX_IDENTIFIER_LENGTH || !Array.isArray(input.pages)) {
    throw new CrossPageReconstructionError('INVALID_DOCUMENT');
  }
  if (input.pages.length > LIMITS.MAX_PAGES) limit();

  let previous = 0;
  let recordCount = 0;
  let capturedItems = 0;
  let characters = 0;
  let pieceCount = 0;
  const pages: IndexedCrossPage[] = [];
  for (const item of input.pages) {
    const source = item?.source;
    const segmentation = source?.source;
    const reading = segmentation?.source;
    const spatial = reading?.source?.source;
    const pageNumber = segmentation?.pageNumber;
    if (item?.documentId !== input.documentId || !Number.isSafeInteger(pageNumber) ||
        pageNumber! <= previous || pageNumber! > LIMITS.MAX_PAGES) {
      throw new CrossPageReconstructionError('INVALID_DOCUMENT');
    }
    const number = pageNumber!;
    previous = number;
    if (!source || !segmentation || !reading || !spatial ||
        reading.pageNumber !== number || reading.source.pageNumber !== number || spatial.source?.pageNumber !== number ||
        !Array.isArray(reading.source.blocks) || !Array.isArray(reading.source.lines) || !Array.isArray(spatial.textItems) ||
        !Array.isArray(reading.readingOrder) || !Array.isArray(reading.unresolved) ||
        !Array.isArray(reading.bands) || !Array.isArray(segmentation.unassociated) ||
        !Array.isArray(segmentation.ambiguous) || !Array.isArray(segmentation.upstreamUnassigned) ||
        !Array.isArray(segmentation.segments) || !Array.isArray(source.segments) ||
        source.segments.length !== segmentation.segments.length ||
        segmentation.upstreamUnassigned !== reading.source.unassigned) fail();

    capturedItems += spatial.textItems.length;
    if (capturedItems > MAX_PDF_SPATIAL_RECORDS ||
        reading.source.lines.length > MAX_PDF_SPATIAL_RECORDS || reading.source.blocks.length > MAX_PDF_SPATIAL_RECORDS ||
        source.segments.length > MAX_PDF_SPATIAL_RECORDS ||
        reading.readingOrder.length + reading.unresolved.length > MAX_PDF_SPATIAL_RECORDS) limit();
    const { width, height } = spatial.geometry?.orientedDimensions ?? {};
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) fail();

    const lines: IndexedLine[] = [];
    const coordinates = new Map<QuestionLineUnit['line'], Pick<QuestionLineUnit, 'entry' | 'lineIndex'>>();
    const ids = new Set<string>();
    const blocks = new Set(reading.source.blocks);
    const originalLines = new Set(reading.source.lines);
    const originalItems = new Set(spatial.textItems);
    if (originalLines.size !== reading.source.lines.length || originalItems.size !== spatial.textItems.length) fail();
    const blockIds = new Set<string>();
    const owned = new Map<QuestionLineUnit['line'], IndexedLine>();
    const explicitEnds = new Set<IndexedLine>();
    const unresolved = new Set(reading.unresolved);
    recordCount += segmentation.upstreamUnassigned.length;
    if (recordCount > MAX_PDF_SPATIAL_RECORDS) limit();
    for (const { item: unassigned } of segmentation.upstreamUnassigned) {
      if (!unassigned || !originalItems.delete(unassigned) ||
          unassigned.source?.pageNumber !== number || typeof unassigned.source.text !== 'string') fail();
      characters += unassigned.source.text.length;
      if (characters > LIMITS.MAX_AGGREGATE_TEXT_CHARS + MAX_PDF_SPATIAL_RECORDS) limit();
    }

    function inspectLine(line: QuestionLineUnit['line'], block: QuestionLineUnit['entry']['block'], index: number): void {
      if (++recordCount > MAX_PDF_SPATIAL_RECORDS) limit();
      if (!line || !originalLines.delete(line) || line.pageNumber !== number || typeof line.id !== 'string' || !line.id ||
          line.id.length > LIMITS.MAX_IDENTIFIER_LENGTH || ids.has(line.id) || typeof line.text !== 'string' ||
          !Array.isArray(line.separators) || !Array.isArray(line.items)) fail();
      for (const item of line.items) {
        if (!originalItems.delete(item) || item.source?.pageNumber !== number) fail();
      }
      ids.add(line.id);
      characters += line.text.length + Number(index < block.lines.length - 1);
      if (characters > LIMITS.MAX_AGGREGATE_TEXT_CHARS + MAX_PDF_SPATIAL_RECORDS) limit();
    }

    function inspectBlock(block: QuestionLineUnit['entry']['block']): void {
      if (!block || block.pageNumber !== number || !blocks.delete(block) ||
          typeof block.id !== 'string' || !block.id || blockIds.has(block.id) ||
          !Array.isArray(block.lines) || block.lines.length === 0) fail();
      blockIds.add(block.id);
    }

    for (const entry of reading.readingOrder) {
      const band = reading.bands[entry?.bandIndex];
      if (!band || band.index !== entry.bandIndex || !Array.isArray(band.columns) ||
          (entry.columnIndex !== null && band.columns[entry.columnIndex]?.index !== entry.columnIndex)) fail();
      inspectBlock(entry.block);
      for (const [lineIndex, line] of entry.block.lines.entries()) {
        inspectLine(line, entry.block, lineIndex);
        coordinates.set(line, { entry, lineIndex });
      }
    }
    for (const entry of reading.unresolved) {
      inspectBlock(entry?.block);
      for (const [index, line] of entry.block.lines.entries()) inspectLine(line, entry.block, index);
    }
    if (blocks.size !== 0 || originalLines.size !== 0 || originalItems.size !== 0) fail();

    function register(unit: QuestionLineUnit): IndexedLine {
      const coordinate = coordinates.get(unit?.line);
      if (!coordinate || coordinate.entry !== unit.entry || coordinate.lineIndex !== unit.lineIndex ||
          !validRange(unit.line.text, unit.range) || unit.range.start !== 0 || unit.range.end !== unit.line.text.length ||
          unit.lineBreakAfter !== (unit.lineIndex < unit.entry.block.lines.length - 1) || owned.has(unit.line)) fail();
      const indexed = { unit, pieces: [] };
      owned.set(unit.line, indexed);
      return indexed;
    }

    function add(line: IndexedLine, range: QuestionTextRange, lineBreakAfter: boolean, owner: CrossPageOwner): void {
      if (++pieceCount > MAX_PDF_SPATIAL_RECORDS * 3) limit();
      if (!validRange(line.unit.line.text, range) || typeof lineBreakAfter !== 'boolean' ||
          line.pieces.length >= MAX_ALTERNATIVE_MARKERS_PER_LINE * 2 + 3) fail();
      line.pieces.push({ range, lineBreakAfter, owner });
    }

    for (const entry of segmentation.unassociated) {
      if (entry.reason !== 'OUTSIDE_SEGMENT' && entry.reason !== 'END_MARKER') fail();
      const line = register(entry.unit);
      if (entry.reason === 'END_MARKER') explicitEnds.add(line);
      add(line, entry.unit.range, entry.unit.lineBreakAfter, { kind: 'UNASSOCIATED' });
    }
    for (const entry of segmentation.ambiguous) {
      if (entry.kind === 'LINE') {
        const line = register(entry.unit);
        add(line, entry.unit.range, entry.unit.lineBreakAfter, { kind: 'AMBIGUOUS' });
      } else if (entry.kind !== 'UNRESOLVED_BLOCK' || !unresolved.delete(entry.source)) {
        fail();
      }
    }
    if (unresolved.size !== 0) fail();

    const questions: IndexedCrossPage['questions'][number][] = [];
    for (const [index, original] of source.segments.entries()) {
      const segment = segmentation.segments[index];
      if (!segment || original?.source !== segment || segment.pageNumber !== number || !segment.end ||
          !Array.isArray(segment.units) || segment.units.length === 0 ||
          segment.marker?.unit !== segment.units[0] || segment.id !== segment.units[0].line.id ||
          !Array.isArray(original.stem?.pieces) || !Array.isArray(original.alternatives) ||
          !Array.isArray(original.ambiguous) || !Array.isArray(original.unassociated)) fail();

      const anchor = { pageNumber: number, segmentId: segment.id };
      const segmentLines = segment.units.map(register);
      function assign(piece: AlternativeTextPiece, owner: CrossPageOwner): void {
        const indexed = segmentLines[piece?.unitIndex];
        if (!indexed || indexed.unit !== piece.unit) fail();
        add(indexed, piece.range, piece.lineBreakAfter, owner);
      }

      if (original.questionMarker?.unit !== segment.marker.unit ||
          original.questionMarker.range?.start !== segment.marker.range.start ||
          original.questionMarker.range.end !== segment.marker.range.end) fail();
      assign(original.questionMarker, { kind: 'QUESTION_MARKER', question: anchor });
      for (const piece of original.stem.pieces) assign(piece, { kind: 'STEM', question: anchor });
      for (const option of original.alternatives) {
        const marker = option?.marker;
        if (!marker?.text?.unit?.line || !Array.isArray(option.body) ||
            !validRange(marker.text.unit.line.text, marker.labelRange) ||
            marker.labelRange.start < marker.text.range.start || marker.labelRange.end > marker.text.range.end) fail();
        const alternative = { pageNumber: number, lineId: marker.text.unit.line.id, offset: marker.text.range.start };
        assign(marker.text, { kind: 'ALTERNATIVE_MARKER', question: anchor, alternative, marker: {
          range: marker.text.range, labelRange: marker.labelRange, format: marker.format,
        } });
        for (const piece of option.body) assign(piece, { kind: 'ALTERNATIVE_BODY', question: anchor, alternative });
      }
      for (const entry of original.ambiguous) assign(entry.text, { kind: 'SEGMENT_AMBIGUOUS', question: anchor });
      for (const entry of original.unassociated) assign(entry.text, { kind: 'SEGMENT_UNASSOCIATED', question: anchor });
      questions.push({ anchor, original });
    }

    for (const line of coordinates.keys()) {
      const indexed = owned.get(line);
      if (!indexed?.pieces.length) fail();
      indexed.pieces.sort((a, b) => a.range.start - b.range.start);
      let offset = indexed.unit.range.start;
      for (const [index, piece] of indexed.pieces.entries()) {
        if (piece.range.start !== offset ||
            (piece.range.start === piece.range.end && indexed.pieces.length !== 1) ||
            piece.lineBreakAfter !== (index === indexed.pieces.length - 1 && indexed.unit.lineBreakAfter)) fail();
        offset = piece.range.end;
      }
      if (offset !== indexed.unit.range.end) fail();
      lines.push(indexed);
    }
    // Os segmentos têm de ser blocos contíguos de unidades já ordenadas pela PR 03.1.
    let lastRank = -1;
    const rank = new Map(lines.map((line, index) => [line.unit, index]));
    for (const { original } of questions) {
      for (const [index, unit] of original.source.units.entries()) {
        const position = rank.get(unit);
        if (position === undefined || position <= lastRank || (index > 0 && position !== lastRank + 1)) fail();
        lastRank = position;
      }
    }

    pages.push({ source, pageNumber: number, lines, questions, explicitEnds,
      unresolved: reading.unresolved, unassigned: segmentation.upstreamUnassigned });
  }
  return pages;
}
