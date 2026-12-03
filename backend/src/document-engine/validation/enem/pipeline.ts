import {
  EnemLanguageContextError, extractEnemForeignLanguage, recognizeEnemAlternativeMarker, recognizeEnemQuestionMarker,
  type EnemLocation, type EnemLanguageContextLink,
} from '../../extractors/enem/index.ts';
import {
  consolidatePdfSharedContexts, reconstructPdfAlternatives, reconstructPdfCrossPageQuestions, segmentPdfQuestions,
  type SharedContextLine, type SharedContextLocation,
} from '../../segmentation/index.ts';
import {
  adaptPdfReadingLayout, normalizePdfSpatialDocument, PdfSpatialCapture, reconstructPdfReadingOrder,
  reconstructPdfSpatialTextPage,
} from '../../spatial/index.ts';
import { EVALUATION_PARAMETERS, type Box, type CorpusDocument, textHashes } from './reference.ts';
import { retainByPhase, type EvidenceLocation, type EvidenceRecord, type TraceSelector } from './evidence.ts';

type Location = { readonly at: Box | null; readonly anchor: string };
type Text = ReturnType<typeof textHashes> & { readonly sources: readonly Box[]; readonly omitted: number };

export interface ObservedQuestion extends Location {
  readonly number: string | null;
  readonly language: string | null;
  readonly languageState: string;
  readonly kind: string;
  readonly area: string | null;
  readonly day: number | null;
  readonly statement: Text;
  readonly options: readonly { readonly label: string; readonly text: Text; readonly status: string }[];
  readonly pages: readonly number[];
  readonly structure: string;
  readonly issues: readonly string[];
}

export interface ObservedContext extends Location {
  readonly body: Text;
  readonly pages: readonly number[];
  readonly delimiter: string;
  readonly state?: string;
  readonly targets: readonly { readonly anchor: string; readonly linguisticCompatibility: string | null }[];
  readonly unresolvedTargets: number;
}

type PhaseCoverage = ReturnType<ReturnType<typeof retainByPhase>['result']>['coverage'];

export interface Observation {
  readonly status: 'MATCH' | 'POSSIBLE_MATCH' | 'NO_MATCH';
  readonly day: string;
  readonly areas: readonly string[];
  readonly metadata: Readonly<Record<string, string | null>>;
  readonly questions: readonly ObservedQuestion[];
  readonly contexts: readonly ObservedContext[];
  readonly sections: readonly (Location & { readonly kind: string; readonly value: string | null })[];
  readonly diagnostics: readonly EvidenceRecord[];
  readonly trace?: readonly EvidenceRecord[];
  readonly evidenceCoverage?: { readonly diagnostics: PhaseCoverage; readonly trace: PhaseCoverage };
  readonly diagnosticTotals?: Readonly<Record<string, number>>;
  readonly boundaries: readonly { readonly from: number; readonly to: number; readonly outcome: string; readonly evidence: readonly string[]; readonly anchor?: string; readonly suspension?: string; readonly prefixStop?: string }[];
  readonly omitted: Readonly<Record<string, number>>;
  readonly visualSupport: 'UNOBSERVABLE';
}

export function observedLanguage(
  question: Pick<ReturnType<typeof extractEnemForeignLanguage>['objective']['questions'][number], 'kind' | 'day' | 'area'>,
  variant: Pick<ReturnType<typeof extractEnemForeignLanguage>['candidates'][number], 'language' | 'status'> | undefined,
) {
  if (variant) return { language: variant.language, languageState: variant.status };
  if (question.kind === 'ESSAY_SECTION' || (question.kind === 'OBJECTIVE_CANDIDATE' &&
      (question.day === 2 || question.area === 'HUMANAS' || question.area === 'NATUREZA' || question.area === 'MATEMATICA'))) {
    return { language: 'NOT_APPLICABLE', languageState: 'NOT_APPLICABLE' };
  }
  return { language: null, languageState: question.kind === 'FOREIGN_LANGUAGE_PENDING' ? 'UNDETERMINED' : 'APPLICABILITY_UNKNOWN' };
}

function locationOf(location: EnemLocation) {
  const { line, entry } = location.source.unit;
  return { page: line.pageNumber, line: line.id, block: entry.block.id,
    band: entry.bandIndex, column: entry.columnIndex, order: entry.evidence, range: location.range };
}

export class EvaluationError extends Error {
  constructor(readonly stage: string, readonly code: string, readonly evidence?: EvidenceRecord) {
    super(code);
  }
}

function boxOf(line: SharedContextLine): Box | null {
  const box = line.unit.line.geometry.visibleBounds;
  return !box ? null : { page: line.unit.line.pageNumber, left: box.x, top: box.y,
    right: Math.min(1, box.x + box.width), bottom: Math.min(1, box.y + box.height) };
}

function anchorOf(anchor: { readonly pageNumber: number; readonly segmentId: string }): string {
  return anchor.pageNumber + ':' + anchor.segmentId;
}

function contextKey(anchor: SharedContextLocation): string {
  return anchor.pageNumber + ':' + anchor.lineId + ':' + anchor.range.start + ':' + anchor.range.end;
}

function observedText(text: {
  readonly text: string; readonly omittedFragmentCount: number; readonly fragments: readonly EnemLocation[];
}): Text {
  return { ...textHashes(text.text), omitted: text.omittedFragmentCount,
    sources: text.fragments.map(fragment => boxOf(fragment.source)).filter(box => box !== null) };
}

export async function observeDocument(doc: CorpusDocument, bytes: Uint8Array, selector?: TraceSelector): Promise<Observation> {
  let stage = 'pdf';
  try {
    const pdf = await new PdfSpatialCapture().capture(bytes);
    if (pdf.pageCount !== doc.pages) throw new EvaluationError('acquisition', 'PAGE_COUNT_MISMATCH');
    const provenance = new Map(pdf.pages.map(page => [page.pageNumber, page]));
    stage = 'normalization';
    const normalized = normalizePdfSpatialDocument(pdf);
    stage = 'spatial';
    const readings = normalized.pages.map(page => reconstructPdfSpatialTextPage(page));
    stage = 'reading-order';
    const order = readings.map(reconstructPdfReadingOrder);
    stage = 'segmentation';
    const segments = order.map(page => segmentPdfQuestions(page, recognizeEnemQuestionMarker));
    stage = 'alternatives';
    const alternatives = segments.map(page => reconstructPdfAlternatives(page, recognizeEnemAlternativeMarker));
    stage = 'continuity';
    const cross = reconstructPdfCrossPageQuestions({
      documentId: doc.id, pages: alternatives.map(source => ({ documentId: doc.id, source })),
    }, undefined, recognizeEnemAlternativeMarker, provenance);
    stage = 'contexts';
    const source = consolidatePdfSharedContexts(cross);
    stage = 'layout';
    const layout = adaptPdfReadingLayout({ sourceDocumentId: doc.id, checksumSha256: doc.sha256,
      pages: order.map(reading => ({ reading, requiresOcr: reading.kind === 'EMPTY' })) });
    stage = 'enem-extraction';
    const result = extractEnemForeignLanguage(source, layout.status === 'ADAPTED' ? { layout: layout.layout } : {});
    const { objective } = result;
    const recognition = objective.recognition;
    const variants = new Map(result.candidates.map(candidate => [candidate.question.anchor, candidate]));
    const links = new Map<string, Map<string, EnemLanguageContextLink>>();
    for (const link of result.contextLinks) {
      const key = contextKey(link.context);
      const targets = links.get(key) ?? new Map<string, EnemLanguageContextLink>();
      targets.set(anchorOf(link.target), link);
      links.set(key, targets);
    }
    const lines = new Map<string, SharedContextLine>();
    for (const page of source.pages) for (const line of page.lines) {
      lines.set(line.unit.line.pageNumber + ':' + line.unit.line.id, line);
    }
    const contextLocation = (location: SharedContextLocation): EvidenceLocation => {
      const unit = lines.get(location.pageNumber + ':' + location.lineId)?.unit;
      return { page: location.pageNumber, line: location.lineId, range: location.range, block: unit?.entry.block.id,
        sourceIndex: unit?.line.items.length === 1 ? unit.line.items[0].source.sourceIndex : undefined };
    };
    const contexts = objective.contexts.map(({ source: context, body }) => {
      const line = lines.get(context.anchor.pageNumber + ':' + context.anchor.lineId);
      const anchor = contextKey(context.anchor);
      const text = observedText(body);
      return {
        at: line ? boxOf(line) : null, anchor, body: text, delimiter: context.delimiter, state: context.status,
        pages: [...new Set(body.fragments.map(fragment => fragment.pageNumber).filter(page => page !== context.anchor.pageNumber))],
        targets: context.targets.flatMap(target => target.status === 'RESOLVED' &&
          source.contextsByQuestion.get(target.question)?.includes(context.anchor) ? [{
            anchor: anchorOf(target.question), linguisticCompatibility: links.get(anchor)?.get(anchorOf(target.question))?.linguisticCompatibility ?? null,
          }] : []),
        unresolvedTargets: context.targets.filter(target => target.status !== 'RESOLVED').length,
      };
    });
    const diagnostics = retainByPhase(['layout', 'spatial', 'reading-order', 'segmentation', 'alternatives',
      'continuity', 'contexts', 'recognition', 'objective', 'language'], EVALUATION_PARAMETERS.diagnostics);
    const trace = retainByPhase(['reading-order', 'language', 'objective', 'segmentation', 'contexts', 'context-boundaries',
      'context-targets', 'ownership', 'source'], EVALUATION_PARAMETERS.trace, selector);
    const diagnosticTotals: Record<string, number> = {};
    const report = (stage: string, code: string, detail: () => Omit<EvidenceRecord, 'stage' | 'code'>) => {
      const key = stage + ':' + code;
      diagnosticTotals[key] = (diagnosticTotals[key] ?? 0) + 1;
      diagnostics.add({ stage, code, ...detail() });
    };
    if (layout.status === 'UNREPRESENTABLE') report('layout', layout.reason, () => ({ page: layout.pageNumber }));
    for (const page of readings) for (const item of page.diagnostics) report('spatial', item.code,
      () => ({ page: page.pageNumber, line: item.lineId, sourceIndex: item.sourceIndex }));
    for (const page of order) for (const item of page.diagnostics) report('reading-order', item.code,
      () => ({ page: page.pageNumber, block: item.blockId, band: item.bandIndex }));
    for (const page of segments) for (const item of page.diagnostics) report('segmentation', item.code,
      () => ({ page: page.pageNumber, line: item.lineId, block: item.blockId }));
    for (const page of alternatives) for (const segment of page.segments) for (const item of segment.diagnostics) {
      report('alternatives', item.code, () => {
        const unit = segment.source.units[item.unitIndex];
        return { page: page.source.pageNumber, anchor: page.source.pageNumber + ':' + segment.source.id,
          line: unit?.line.id, block: unit?.entry.block.id, offset: item.offset };
      });
    }
    for (const item of cross.diagnostics) report('continuity', item.code, () => ({ page: item.pageNumber, line: item.lineId }));
    for (const item of source.diagnostics) report('contexts', item.code,
      () => ({ page: item.pageNumber, ...(item.location && contextLocation(item.location)), origin: item.origin,
        number: item.number, anchor: item.question && anchorOf(item.question) }));
    for (const item of recognition.diagnostics) report('recognition', item.code,
      () => item.location ? locationOf(item.location) : { page: item.pageNumber });
    for (const item of objective.diagnostics) report('objective', item.code,
      () => ({ page: item.anchor.pageNumber, anchor: anchorOf(item.anchor) }));
    for (const item of result.diagnostics) report('language', item.code,
      () => ({ page: item.anchor.pageNumber, anchor: anchorOf(item.anchor) }));
    for (const page of order) trace.add({ stage: 'reading-order', code: page.kind, page: page.pageNumber });
    for (const variant of result.candidates) trace.add({
      stage: 'language', code: variant.status, anchor: anchorOf(variant.question.anchor),
      ...locationOf(variant.question.marker), scope: String(variant.scopeIndex), language: variant.language,
    });
    for (const question of objective.questions) trace.add({
      stage: 'objective', code: question.kind, anchor: anchorOf(question.anchor),
      ...locationOf(question.marker), end: question.continuity.end,
    });
    for (const question of cross.questions) {
      const { unit, range } = question.original.source.marker;
      trace.add({ stage: 'segmentation', code: question.original.source.status, page: question.anchor.pageNumber,
        anchor: anchorOf(question.anchor), block: unit.entry.block.id, line: unit.line.id, range,
        order: unit.entry.evidence, end: question.original.source.end.reason });
    }
    for (const context of source.contexts) {
      const anchor = contextKey(context.anchor);
      const location = { ...contextLocation(context.anchor), anchor };
      trace.add({ stage: 'contexts', code: context.association, ...location,
        state: context.status, end: context.delimiter, scope: context.scope,
        ending: context.ending ? contextLocation(context.ending) : null });
      for (const term of context.terms) trace.add({ stage: 'contexts', code: context.referenceStatus,
        ...location, range: term.range });
      for (const target of context.targets) {
        const targetAnchor = target.status === 'RESOLVED' ? anchorOf(target.question) : undefined;
        const evidence = targetAnchor ? links.get(anchor)?.get(targetAnchor) : undefined;
        trace.add({ stage: 'context-targets', code: target.status, ...location, targetAnchor,
          number: target.number, scope: context.scope, association: evidence?.documentaryAssociation ?? context.association,
          compatibility: evidence?.linguisticCompatibility, originLanguage: evidence?.originEvidenceLanguage,
          targetLanguage: evidence?.targetEvidenceLanguage });
      }
    }
    for (const boundary of source.contextBoundaries) {
      trace.add({ stage: 'context-boundaries', code: boundary.decision, ...contextLocation(boundary.context),
        anchor: contextKey(boundary.context), origin: 'MULTIPAGE', reason: boundary.reason,
        from: boundary.source.fromPage, to: boundary.source.toPage, state: boundary.source.decision,
        evidence: boundary.source.evidence, suspension: boundary.source.suspension, prefixStop: boundary.source.prefixStop });
    }
    for (const page of order) for (const item of page.unresolved) trace.add({
      stage: 'reading-order', code: item.reason, page: page.pageNumber, block: item.block.id,
      band: item.bandIndex ?? undefined,
    });
    for (const page of source.pages) for (const { unit, pieces } of page.lines) {
      const ownerAnchor = (owner: typeof pieces[number]['owner']) => 'question' in owner ? anchorOf(owner.question)
        : 'context' in owner ? contextKey(owner.context) : undefined;
      const selectedAnchor = selector?.anchor && pieces.some(piece => ownerAnchor(piece.owner) === selector.anchor)
        ? selector.anchor : undefined;
      for (const piece of pieces) trace.add({
        stage: 'ownership', code: piece.owner.kind, page: unit.line.pageNumber, line: unit.line.id,
        block: unit.entry.block.id, band: unit.entry.bandIndex, column: unit.entry.columnIndex, order: unit.entry.evidence,
        anchor: ownerAnchor(piece.owner),
        range: piece.range,
      });
      for (const item of unit.line.items) trace.add({
        stage: 'source', code: 'LINE_ITEM', page: unit.line.pageNumber,
        line: unit.line.id, block: unit.entry.block.id, sourceIndex: item.source.sourceIndex, anchor: selectedAnchor,
      });
    }
    const diagnosticResult = diagnostics.result();
    const traceResult = trace.result();
    return {
      status: recognition.detection.status, day: recognition.day,
      areas: [...new Set(recognition.evidence.flatMap(item => item.kind === 'AREA' && item.value ? [item.value] : []))],
      metadata: Object.fromEntries(Object.entries(recognition.metadata).map(([key, item]) => [key, item.value])),
      questions: objective.questions.map(question => {
        const variant = variants.get(question.anchor);
        return {
          at: boxOf(question.marker.source), anchor: anchorOf(question.anchor), number: question.originalNumber,
          ...observedLanguage(question, variant),
          kind: question.kind, area: question.area, day: question.day, statement: observedText(question.statement),
          options: question.alternatives.map(option => ({ label: option.label.text.toUpperCase(), text: observedText(option.body),
            status: option.status })),
          pages: question.continuity.extensions.map(extension => extension.pageNumber),
          structure: variant?.textualStructure ?? question.structure, issues: question.issues,
        };
      }),
      contexts,
      sections: recognition.evidence.filter(item => ['AREA', 'ESSAY', 'FOREIGN_LANGUAGE'].includes(item.kind))
        .map((item, index) => ({ at: item.locations[0] ? boxOf(item.locations[0].source) : null,
          anchor: String(index), kind: item.kind, value: item.value ?? null })),
      diagnostics: diagnosticResult.records, trace: traceResult.records, diagnosticTotals,
      evidenceCoverage: { diagnostics: diagnosticResult.coverage, trace: traceResult.coverage },
      boundaries: cross.boundaries.map(b => ({
        from: b.fromPage, to: b.toPage, outcome: b.decision, evidence: b.evidence,
        anchor: b.question ? anchorOf(b.question) : undefined, suspension: b.suspension, prefixStop: b.prefixStop,
      })),
      omitted: {
        experimentalDiagnostics: diagnosticResult.omitted, experimentalTrace: traceResult.omitted,
        spatialDiagnostics: readings.reduce((sum, page) => sum + page.omittedDiagnosticCount, 0),
        alternativeDiagnostics: alternatives.reduce((sum, page) => sum + page.omittedDiagnosticCount, 0),
        detectorEvidence: recognition.omittedEvidenceCount,
        detectorSources: recognition.omittedContractSourceCount,
        detectorDiagnostics: recognition.omittedDiagnosticCount,
        readingDiagnostics: order.reduce((sum, page) => sum + page.omittedDiagnosticCount, 0),
        segmentationDiagnostics: segments.reduce((sum, page) => sum + page.omittedDiagnosticCount, 0),
        continuityDiagnostics: cross.omittedDiagnosticCount, contextDiagnostics: source.omittedDiagnosticCount,
        objectiveDiagnostics: objective.omittedDiagnosticCount, languageDiagnostics: result.omittedDiagnosticCount,
        fragments: objective.omittedFragmentCount, regions: objective.omittedRegionCount,
        languageEvidence: result.scopes.reduce((sum, scope) => sum + scope.omittedEvidenceCount, 0),
      },
      visualSupport: 'UNOBSERVABLE',
    };
  } catch (error) {
    if (error instanceof EvaluationError) throw error;
    if (error instanceof EnemLanguageContextError) {
      const link = error.link;
      throw new EvaluationError(stage, error.code, {
        stage: 'context-targets', code: link.linguisticCompatibility, page: link.context.pageNumber,
        line: link.context.lineId, anchor: contextKey(link.context), range: link.context.range,
        targetAnchor: anchorOf(link.target), association: link.documentaryAssociation,
        compatibility: link.linguisticCompatibility, originLanguage: link.originEvidenceLanguage,
        targetLanguage: link.targetEvidenceLanguage,
      });
    }
    const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' &&
      /^[A-Z][A-Z0-9_]*$/u.test(error.code) ? error.code : 'PROCESSING_FAILED';
    throw new EvaluationError(stage, code);
  }
}
