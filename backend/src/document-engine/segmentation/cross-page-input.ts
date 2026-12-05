import { MAX_PDF_SPATIAL_RECORDS } from '../spatial/pdf-spatial-limits.ts';
import { matchesCanonicalPdfSpatialPage } from '../spatial/pdf-spatial-normalization.ts';
import { PdfSpatialNormalizationError, type NormalizedPdfSpatialPage, type NormalizedPdfTextItem } from '../spatial/pdf-spatial-normalization.types.ts';
import { findCoincidentTextRepresentatives, replayPdfTextMaterialization } from '../spatial/pdf-text-reconstruction.ts';
import { reconstructPdfReadingOrder } from '../spatial/pdf-reading-order.ts';
import { PdfReadingLayoutError, type PdfReadingBand, type PdfReadingPage } from '../spatial/pdf-reading-layout.types.ts';
import {
  PdfTextReconstructionError, type ReconstructedPdfTextGeometry, type ReconstructedPdfTextPage,
} from '../spatial/pdf-text-reconstruction.types.ts';
import { DOCUMENT_VALIDATION_LIMITS as LIMITS } from '../validators/document-validation-limits.ts';
import { MAX_ALTERNATIVE_MARKERS_PER_LINE } from './alternative-marker-recognizer.ts';
import { CrossPageReconstructionError } from './cross-page.types.ts';
import type { AlternativeReconstruction, AlternativeTextPiece } from './alternative-reconstruction.types.ts';
import type {
  CrossPageInput, CrossPageLine, CrossPageOwner, CrossPagePage, CrossPageProvenance, CrossPageQuestionAnchor, CrossPageTextPiece,
} from './cross-page.types.ts';
import { segmentationRecognizer, segmentPdfQuestions } from './question-segmentation.ts';
import {
  QuestionSegmentationError, type QuestionLineUnit, type QuestionMarker, type QuestionMarkerRecognizer,
  type QuestionSegmentationPage, type QuestionTextRange,
} from './question-segmentation.types.ts';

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

function sameGeometry(actual: ReconstructedPdfTextGeometry, expected: ReconstructedPdfTextGeometry): boolean {
  if (!actual || actual.availability !== expected.availability) return false;
  const a = actual.originalBounds;
  const b = expected.originalBounds;
  const x = actual.visibleBounds;
  const y = expected.visibleBounds;
  return (b === null ? a === null : !!a && a.minX === b.minX && a.minY === b.minY &&
    a.maxX === b.maxX && a.maxY === b.maxY) &&
    (y === null ? x === null : !!x && x.x === y.x && x.y === y.y && x.width === y.width && x.height === y.height);
}

function verifyMaterializedText(reading: PdfReadingPage, represented: ReadonlySet<NormalizedPdfTextItem>): void {
  const page = reading.source;
  const expected = (() => {
    try {
      return replayPdfTextMaterialization(page.source, represented, true);
    } catch (error) {
      if (error instanceof PdfTextReconstructionError) {
        if (error.code === 'LIMIT_EXCEEDED') limit();
        fail();
      }
      throw error;
    }
  })();
  const linesById = new Map(expected.lines.map(line => [line.id, line]));
  if (page.lines.length !== expected.lines.length || page.unassigned.length !== expected.unassigned.length) fail();
  for (const line of page.lines) {
    const original = linesById.get(line.id);
    if (!original || line.text !== original.text || line.direction !== original.direction ||
        line.association !== original.association ||
        line.viewportAngle !== original.viewportAngle || line.items.length !== original.items.length ||
        line.separators.length !== original.separators.length ||
        !sameGeometry(line.geometry, original.geometry)) fail();
    for (const [index, item] of original.items.entries()) {
      if (line.items[index] !== item) fail();
    }
    for (const [index, separator] of original.separators.entries()) {
      const actual = line.separators[index];
      if (!actual || actual.beforeSourceIndex !== separator.beforeSourceIndex ||
          actual.kind !== separator.kind || actual.text !== separator.text) fail();
    }
  }
  const reasons = new Map(expected.unassigned.map(({ item, reason }) => [item, reason]));
  for (const { item, reason } of page.unassigned) {
    if (reasons.get(item) !== reason) fail();
  }
  const blocks = new Map(expected.blocks.map(block => [block.id, block]));
  for (const block of page.blocks) {
    const original = blocks.get(block.id);
    if (!original || block.text !== original.text || block.direction !== original.direction ||
        block.viewportAngle !== original.viewportAngle || !sameGeometry(block.geometry, original.geometry) ||
        block.lines.length !== original.lines.length ||
        block.lines.some((line, index) => line.id !== original.lines[index].id)) fail();
    blocks.delete(block.id);
  }
  if (blocks.size) fail();
  // Faixas, partições e ordem determinam a posição efetiva de barreiras e delimitadores.
  verifyReadingOrder(reading, { ...page, ...expected });
}

function verifyReadingOrder(reading: PdfReadingPage, source: ReconstructedPdfTextPage): void {
  let expected: PdfReadingPage;
  try {
    expected = reconstructPdfReadingOrder(source);
  } catch (error) {
    if (error instanceof PdfReadingLayoutError) {
      if (error.code === 'LIMIT_EXCEEDED') limit();
      fail();
    }
    throw error;
  }
  if (reading.kind !== expected.kind || reading.columnCount !== expected.columnCount ||
      reading.bands.length !== expected.bands.length || reading.readingOrder.length !== expected.readingOrder.length ||
      reading.unresolved.length !== expected.unresolved.length) fail();
  for (const [index, band] of expected.bands.entries()) {
    const actual = reading.bands[index];
    if (!actual || actual.index !== band.index || actual.kind !== band.kind || actual.direction !== band.direction ||
        actual.localOnly !== band.localOnly ||
        actual.minY !== band.minY || actual.maxY !== band.maxY || !Array.isArray(actual.columns) ||
        actual.columns.length !== band.columns.length || band.columns.some((column, i) => {
          const other = actual.columns[i];
          return !other || other.index !== column.index || other.minX !== column.minX || other.maxX !== column.maxX;
        })) fail();
  }
  for (const [index, entry] of expected.readingOrder.entries()) {
    const actual = reading.readingOrder[index];
    if (actual.block.id !== entry.block.id || actual.bandIndex !== entry.bandIndex ||
        actual.columnIndex !== entry.columnIndex || actual.evidence !== entry.evidence) fail();
  }
  const unresolved = new Map(expected.unresolved.map(entry => [entry.block.id, entry]));
  for (const actual of reading.unresolved) {
    const entry = unresolved.get(actual.block.id);
    if (!entry || actual.bandIndex !== entry.bandIndex || actual.reason !== entry.reason) fail();
  }
}

function sameUnit(actual: QuestionLineUnit, expected: QuestionLineUnit): boolean {
  return !!actual && actual.entry === expected.entry && actual.line === expected.line &&
    actual.lineIndex === expected.lineIndex && actual.lineBreakAfter === expected.lineBreakAfter &&
    actual.range?.start === expected.range.start && actual.range.end === expected.range.end;
}

function sameMarker(actual: QuestionMarker, expected: QuestionMarker): boolean {
  return !!actual && sameUnit(actual.unit, expected.unit) && actual.evidence === expected.evidence &&
    actual.originalNumber === expected.originalNumber &&
    actual.range?.start === expected.range.start && actual.range.end === expected.range.end;
}

function verifySegmentEndings(page: QuestionSegmentationPage, fallback?: QuestionMarkerRecognizer): void {
  let expected: QuestionSegmentationPage;
  try {
    expected = segmentPdfQuestions(page.source, segmentationRecognizer(page) ?? fallback);
  } catch (error) {
    if (error instanceof QuestionSegmentationError) {
      if (error.code === 'LIMIT_EXCEEDED') limit();
      fail();
    }
    throw error;
  }
  if (page.segments.length !== expected.segments.length || page.unassociated.length !== expected.unassociated.length) fail();
  for (const [index, segment] of expected.segments.entries()) {
    const actual = page.segments[index];
    if (!actual || actual.id !== segment.id || actual.status !== segment.status || actual.hasBody !== segment.hasBody ||
        actual.end?.reason !== segment.end.reason || actual.end.continuation !== segment.end.continuation ||
        !sameMarker(actual.marker, segment.marker) || !Array.isArray(actual.units) ||
        actual.units.length !== segment.units.length ||
        segment.units.some((unit, i) => !sameUnit(actual.units[i], unit))) fail();
    if ('boundary' in segment.end &&
        (!('boundary' in actual.end) || !sameMarker(actual.end.boundary, segment.end.boundary))) fail();
  }
  // Delimitadores fora de um segmento também podem terminar um prefixo de outra página.
  const unassociated = new Map(expected.unassociated.map(entry => [entry.unit.line, entry]));
  for (const actual of page.unassociated) {
    const entry = unassociated.get(actual?.unit?.line);
    if (!entry || actual.reason !== entry.reason || !sameUnit(actual.unit, entry.unit)) fail();
    unassociated.delete(actual.unit.line);
  }
}

/** A normalização conserva cada objeto capturado, inclusive itens vazios e sem geometria. */
function verifyCaptureCoverage(page: NormalizedPdfSpatialPage, budget: { records: number; characters: number }): void {
  const { textItems, fontStyles } = page.source;
  budget.records += textItems.length + fontStyles.length;
  if (budget.records > MAX_PDF_SPATIAL_RECORDS) limit();
  if (textItems.length !== page.textItems.length) fail();

  const fontByName = new Map<string, (typeof fontStyles)[number]>();
  for (const style of fontStyles) {
    if (!style || typeof style.fontName !== 'string' || typeof style.fontFamily !== 'string' ||
        fontByName.has(style.fontName)) fail();
    budget.characters += style.fontName.length + style.fontFamily.length;
    if (budget.characters > LIMITS.MAX_AGGREGATE_TEXT_CHARS) limit();
    fontByName.set(style.fontName, style);
  }

  const remaining = new Set<(typeof textItems)[number]>();
  let previousIndex = -1;
  for (const item of textItems) {
    if (!item || item.pageNumber !== page.source.pageNumber || !Number.isSafeInteger(item.sourceIndex) ||
        item.sourceIndex <= previousIndex || typeof item.fontName !== 'string' ||
        typeof item.text !== 'string' || typeof item.hasEOL !== 'boolean' ||
        (item.direction !== 'ltr' && item.direction !== 'rtl' && item.direction !== 'ttb')) fail();
    budget.records += item.sourceIndex - previousIndex - 1;
    budget.characters += item.text.length + item.fontName.length;
    if (budget.records > MAX_PDF_SPATIAL_RECORDS || budget.characters > LIMITS.MAX_AGGREGATE_TEXT_CHARS) limit();
    previousIndex = item.sourceIndex;
    remaining.add(item);
  }
  for (const item of page.textItems) {
    if (!item || !remaining.delete(item.source) || item.fontStyle !== (fontByName.get(item.source.fontName) ?? null)) fail();
  }
  if (remaining.size) fail();
}

export function indexCrossPages(
  input: CrossPageInput, provenance?: CrossPageProvenance, fallbackRecognizer?: QuestionMarkerRecognizer,
): IndexedCrossPage[] {
  if (!input || typeof input.documentId !== 'string' || !input.documentId.trim() ||
      input.documentId.length > LIMITS.MAX_IDENTIFIER_LENGTH || !Array.isArray(input.pages)) {
    throw new CrossPageReconstructionError('INVALID_DOCUMENT');
  }
  if (input.pages.length > LIMITS.MAX_PAGES) limit();
  if (provenance && provenance.size !== input.pages.length) fail();

  let previous = 0;
  let recordCount = 0;
  const captureBudget = { records: 0, characters: 0 };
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

    const represented = reading.source.represented;
    if (represented !== undefined && !Array.isArray(represented)) fail();
    if (spatial.textItems.length > MAX_PDF_SPATIAL_RECORDS ||
        (represented?.length ?? 0) > MAX_PDF_SPATIAL_RECORDS ||
        reading.source.lines.length > MAX_PDF_SPATIAL_RECORDS || reading.source.blocks.length > MAX_PDF_SPATIAL_RECORDS ||
        source.segments.length > MAX_PDF_SPATIAL_RECORDS || segmentation.unassociated.length > MAX_PDF_SPATIAL_RECORDS ||
        segmentation.ambiguous.length > MAX_PDF_SPATIAL_RECORDS || reading.bands.length > MAX_PDF_SPATIAL_RECORDS ||
        reading.readingOrder.length + reading.unresolved.length > MAX_PDF_SPATIAL_RECORDS) limit();
    const expectedPage = provenance?.get(number);
    if (provenance && expectedPage !== null && expectedPage !== spatial.source) fail();
    if (!Array.isArray(spatial.source.textItems) || !Array.isArray(spatial.source.fontStyles)) fail();
    if (expectedPage === null && (spatial.source.textItems.length || spatial.textItems.length)) fail();
    verifyCaptureCoverage(spatial, captureBudget);
    if (expectedPage || spatial.textItems.length) {
      try {
        if (!matchesCanonicalPdfSpatialPage(spatial, expectedPage ?? spatial.source)) fail();
      } catch (error) {
        if (error instanceof PdfSpatialNormalizationError) {
          if (error.code === 'LIMIT_EXCEEDED') limit();
          fail();
        }
        throw error;
      }
    }
    const { width, height } = spatial.geometry?.orientedDimensions ?? {};
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) fail();

    const lines: IndexedLine[] = [];
    const coordinates = new Map<QuestionLineUnit['line'], Pick<QuestionLineUnit, 'entry' | 'lineIndex'>>();
    const ids = new Set<string>();
    const blocks = new Set(reading.source.blocks);
    const originalLines = new Set(reading.source.lines);
    const originalItems = new Set(spatial.textItems);
    if (originalLines.size !== reading.source.lines.length || originalItems.size !== spatial.textItems.length) fail();
    const materialized = represented?.length ? new Set<NormalizedPdfTextItem>() : undefined;
    const representedItems = new Set<NormalizedPdfTextItem>();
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

    function inspectLine(line: QuestionLineUnit['line'], block: QuestionLineUnit['entry']['block'], index: number,
      permitsInconclusive = false): void {
      if (++recordCount > MAX_PDF_SPATIAL_RECORDS) limit();
      if (!line || !originalLines.delete(line) || line.pageNumber !== number || typeof line.id !== 'string' || !line.id ||
          line.id.length > LIMITS.MAX_IDENTIFIER_LENGTH || ids.has(line.id) || typeof line.text !== 'string' ||
          !Array.isArray(line.separators) || !Array.isArray(line.items)) fail();
      if (line.association !== undefined &&
          (line.association !== 'INCONCLUSIVE_CORRIDOR' || !permitsInconclusive || block.lines.length !== 1 ||
            !line.items.length)) fail();
      for (const item of line.items) {
        if (!originalItems.delete(item) || item.source?.pageNumber !== number) fail();
        materialized?.add(item);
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
      const permitsInconclusive = entry.reason === 'ANALYSIS_LIMIT' && entry.bandIndex === null;
      for (const [index, line] of entry.block.lines.entries()) inspectLine(line, entry.block, index, permitsInconclusive);
    }
    if (represented?.length && materialized) {
      if (represented.length !== originalItems.size ||
          !Number.isFinite(spatial.source.userSpace?.userUnit) || spatial.source.userSpace.userUnit <= 0) fail();
      for (const relation of represented) {
        if (!relation || !materialized.has(relation.representative) || !originalItems.delete(relation.item)) fail();
        representedItems.add(relation.item);
        characters += relation.item.source.text.length;
      }
      if (characters > LIMITS.MAX_AGGREGATE_TEXT_CHARS + MAX_PDF_SPATIAL_RECORDS) limit();
      const admissible = findCoincidentTextRepresentatives(spatial);
      for (const { item, representative } of represented) {
        if (admissible.get(item) !== representative) fail();
      }
    }
    if (blocks.size !== 0 || originalLines.size !== 0 || originalItems.size !== 0) fail();
    // Só a procedência do chamador permite exigir a reexecução mesmo com captura vazia.
    if (expectedPage || spatial.textItems.length) verifyMaterializedText(reading, representedItems);
    else if (reading.bands.some((band: PdfReadingBand) => band?.localOnly)) verifyReadingOrder(reading, reading.source);
    verifySegmentEndings(segmentation, fallbackRecognizer);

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
      const units: readonly QuestionLineUnit[] = segment.units;
      const segmentLines = units.map(register);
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
