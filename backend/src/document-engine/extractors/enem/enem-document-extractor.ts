import { createHash } from 'node:crypto';
import type { DocumentExtractor, DocumentProfile, DocumentDetectionResult, DocumentExtractionResult, DocumentQuestionDraft, DocumentRegionReference } from '../../contracts/index.ts';
import type { DocumentExtractorExecutionContext, DocumentProcessingEvidence } from '../../pipeline/document-processing-evidence.types.ts';
import { extractEnemForeignLanguage } from './enem-foreign-language-extractor.ts';
import { ENEM_DETECTION_IDENTITY, EnemDetectionError } from './enem-detection.types.ts';
import type { EnemObjectiveText } from './enem-objective.types.ts';
import { validateDocumentExtractionResult, validateDocumentLayout } from '../../validators/index.ts';

export const ENEM_DOCUMENT_PROFILE: DocumentProfile = Object.freeze({
  id: ENEM_DETECTION_IDENTITY.profileId, name: 'Provas do ENEM', version: ENEM_DETECTION_IDENTITY.profileVersion,
  description: 'Reconhecimento estrutural conservador de provas do ENEM.', kind: 'SPECIALIZED', status: 'ACTIVE',
  extractorId: ENEM_DETECTION_IDENTITY.extractorId,
  capabilities: Object.freeze({ supportedQuestionTypes: ['MULTIPLE_CHOICE', 'DISCURSIVE'] as const,
    supportsSharedContexts: true, supportsVisualContent: true, supportsCrossPageQuestions: true,
    supportsOfficialAnswerKeys: false, supportsRepeatedQuestionNumbers: true }),
});

function stableId(prefix: string, value: string): string {
  return `${prefix}-${createHash('sha256').update(value).digest('hex').slice(0, 40)}`;
}

function verifyEvidence(document: Parameters<DocumentExtractor['detect']>[0], context?: DocumentExtractorExecutionContext): DocumentProcessingEvidence {
  const evidence = context?.evidence;
  if (!evidence || evidence.sourceDocumentId !== document.sourceDocumentId || evidence.checksumSha256.toLowerCase() !== document.checksumSha256.toLowerCase() ||
      evidence.layout.sourceDocumentId !== document.sourceDocumentId || evidence.layout.checksumSha256.toLowerCase() !== document.checksumSha256.toLowerCase() ||
      evidence.sharedContexts.documentId !== document.sourceDocumentId) throw new EnemDetectionError('INVALID_INPUT');
  const result = validateDocumentLayout(document);
  if (!result.success) throw new EnemDetectionError('INVALID_LAYOUT');
  return evidence;
}

function locationKey(location: { readonly pageNumber: number; readonly lineId: string; readonly range: { readonly start: number; readonly end: number } }): string {
  return `${location.pageNumber}:${location.lineId}:${location.range.start}:${location.range.end}`;
}

function referencesFor(text: EnemObjectiveText, sourceDocumentId: string, layout: DocumentExtractionResult['layout']): DocumentRegionReference[] {
  const refs = new Map<string, DocumentRegionReference>();
  for (const fragment of text.fragments) {
    const page = layout.pages.find(candidate => candidate.pageNumber === fragment.pageNumber);
    const regionId = `text:${fragment.blockId}`;
    const region = page?.regions.find(candidate => candidate.id === regionId && candidate.textBlockIds.includes(fragment.blockId));
    if (region) refs.set(`${fragment.pageNumber}:${regionId}`, { sourceDocumentId, pageNumber: fragment.pageNumber,
      regionId, boundingBox: region.boundingBox });
  }
  return [...refs.values()];
}

function textContent(text: EnemObjectiveText, sourceDocumentId: string, layout: DocumentExtractionResult['layout']) {
  return text.fragments.flatMap((fragment, position) => {
    const sources = referencesFor({ text: fragment.text, fragments: [fragment], omittedFragmentCount: 0 }, sourceDocumentId, layout);
    return fragment.text.length ? [{ kind: 'TEXT' as const, position, text: fragment.text, sources }] : [];
  });
}

function extractionResult(
  document: DocumentExtractionResult['layout'],
  evidence: DocumentProcessingEvidence,
  extracted: ReturnType<typeof extractEnemForeignLanguage>,
  options: Parameters<DocumentExtractor['extract']>[1],
): DocumentExtractionResult {
  const sourceDocumentId = document.sourceDocumentId;
  const contextIds = new Map(extracted.objective.contexts.map(context => [
    locationKey(context.source.anchor), stableId('ctx', `${sourceDocumentId}:${locationKey(context.source.anchor)}`),
  ]));
  const contexts = extracted.objective.contexts.map(context => {
    const references = referencesFor(context.body, sourceDocumentId, document);
    return { id: contextIds.get(locationKey(context.source.anchor))!, sourceDocumentId,
      title: context.markers.text || null,
      content: textContent(context.body, sourceDocumentId, document), sources: references };
  });
  const questions: DocumentQuestionDraft[] = extracted.objective.questions.map(question => {
    const id = stableId('q', `${sourceDocumentId}:${question.anchor.pageNumber}:${question.anchor.segmentId}`);
    const statementSources = referencesFor(question.statement, sourceDocumentId, document);
    const markerSources = referencesFor({ ...question.statement, fragments: [question.marker] }, sourceDocumentId, document);
    const sourcesByKey = new Map([...markerSources, ...statementSources, ...question.alternatives.flatMap(option =>
      referencesFor(option.body, sourceDocumentId, document))].map(reference => [`${reference.pageNumber}:${reference.regionId}`, reference]));
    const alternatives = question.alternatives.map((option, index) => {
      const sourceRefs = referencesFor(option.body, sourceDocumentId, document);
      const markerText = option.label.text.trim();
      const letter = /^[A-E]$/iu.test(markerText) ? markerText.toUpperCase() : null;
      return { id: stableId('alt', `${id}:${option.anchor.pageNumber}:${option.anchor.lineId}:${option.anchor.offset}`),
        letter, position: index + 1, text: option.body.text || null,
        content: textContent(option.body, sourceDocumentId, document), sources: sourceRefs };
    });
    const sharedContextIds = question.contexts.flatMap(context => {
      const key = locationKey(context);
      const contextId = contextIds.get(key);
      return contextId ? [contextId] : [];
    });
    const warnings = [...question.issues, ...question.missingLabels.map(label => `MISSING_ALTERNATIVE:${label}`)];
    return { id, sourceDocumentId,
      identity: { originalNumber: question.number, scope: question.foreignEvidence?.value ?
        stableId('scope', String(question.foreignEvidence.value)) : null },
      type: question.kind === 'ESSAY_SECTION' ? 'DISCURSIVE' as const :
        question.kind === 'OBJECTIVE_CANDIDATE' ? 'MULTIPLE_CHOICE' as const : 'UNKNOWN' as const,
      statement: question.statement.text || null, content: textContent(question.statement, sourceDocumentId, document), alternatives,
      sharedContextIds, sources: [...sourcesByKey.values()],
      structureStatus: question.structure === 'COMPLETE' ? 'COMPLETE' as const :
        question.structure === 'AMBIGUOUS' ? 'AMBIGUOUS' as const : 'INCOMPLETE' as const,
      status: 'NEEDS_REVIEW' as const, requiresHumanReview: true as const, reviewWarnings: warnings.slice(0, 100) };
  });
  const metadata = extracted.objective.recognition.metadata;
  const metadataValue = (key: keyof typeof metadata) => metadata[key].value;
  const issues = [
    ...extracted.objective.questions.flatMap((question, index) => question.issues.map(code => ({
      id: stableId('issue', `${sourceDocumentId}:${index}:${code}`),
      code: code.includes('ALTERNATIVE') ? 'MISSING_ALTERNATIVE' as const :
        code.includes('CONTINUITY') ? 'AMBIGUOUS_CONTINUATION' as const : 'UNCLASSIFIED_CONTENT' as const,
      severity: 'WARNING' as const, message: code,
      questionId: stableId('q', `${sourceDocumentId}:${question.anchor.pageNumber}:${question.anchor.segmentId}`),
      sources: referencesFor({ text: question.statement.text, fragments: [question.marker], omittedFragmentCount: 0 }, sourceDocumentId, document),
      requiresHumanReview: true,
    }))),
    ...extracted.diagnostics.map((item, index) => ({
      id: stableId('issue', `${sourceDocumentId}:diagnostic:${index}:${item.code}`),
      code: 'UNCLASSIFIED_CONTENT' as const, severity: 'WARNING' as const, message: item.code,
      questionId: stableId('q', `${sourceDocumentId}:${item.anchor.pageNumber}:${item.anchor.segmentId}`),
      sources: [], requiresHumanReview: true,
    })),
    ...evidence.partialReasons.map((reason, index) => ({
      id: stableId('issue', `${sourceDocumentId}:pipeline:${index}:${reason}`),
      code: 'UNCLASSIFIED_CONTENT' as const, severity: 'WARNING' as const, message: reason,
      questionId: null, sources: [], requiresHumanReview: true,
    })),
  ].slice(0, 500);
  const assets = evidence.capture.pages.flatMap(page => page.visualAssets ?? []);
  const result: DocumentExtractionResult = {
    sourceDocumentId, profileId: ENEM_DOCUMENT_PROFILE.id, profileVersion: ENEM_DOCUMENT_PROFILE.version,
    extractorId: ENEM_DETECTION_IDENTITY.extractorId, extractorVersion: ENEM_DETECTION_IDENTITY.extractorVersion,
    outcome: extracted.objective.outcome === 'INCOMPATIBLE' || issues.length ||
      questions.some(question => question.structureStatus !== 'COMPLETE') ? 'PARTIAL' : 'COMPLETED',
    layout: document,
    metadata: { title: metadataValue('variant'), institution: metadataValue('institution'), board: null,
      year: Number(metadataValue('year')) || null, position: null, description: metadataValue('bookletNumber'),
      bookletColor: metadataValue('bookletColor'), bookletNumber: metadataValue('bookletNumber'),
      examDay: Number(metadataValue('applicationDay')) || null, sources: [] },
    questions, answerKeys: [], sharedContexts: contexts, visualAssets: assets, issues,
    requiresHumanReview: true, extractedAt: new Date(),
  };
  const validated = validateDocumentExtractionResult(result, { profile: ENEM_DOCUMENT_PROFILE,
    options, expectedSourceDocumentId: sourceDocumentId,
    expectedExtractorId: ENEM_DETECTION_IDENTITY.extractorId,
    expectedExtractorVersion: ENEM_DETECTION_IDENTITY.extractorVersion });
  if (!validated.success) throw new EnemDetectionError('INVALID_INPUT');
  return validated.data;
}

/** Explicit DocumentExtractor adapter. The per-request WeakMap avoids running ENEM recognition twice. */
export class EnemDocumentExtractor implements DocumentExtractor {
  readonly id = ENEM_DETECTION_IDENTITY.extractorId;
  readonly name = 'ENEM structural extractor';
  readonly version = ENEM_DETECTION_IDENTITY.extractorVersion;
  readonly #results = new WeakMap<DocumentProcessingEvidence, ReturnType<typeof extractEnemForeignLanguage>>();

  async detect(document: Parameters<DocumentExtractor['detect']>[0], context?: DocumentExtractorExecutionContext): Promise<DocumentDetectionResult> {
    const evidence = verifyEvidence(document, context);
    const result = extractEnemForeignLanguage(evidence.sharedContexts, { layout: document });
    this.#results.set(evidence, result);
    return result.objective.recognition.detection;
  }

  async extract(document: Parameters<DocumentExtractor['extract']>[0], options: Parameters<DocumentExtractor['extract']>[1], context?: DocumentExtractorExecutionContext): Promise<DocumentExtractionResult> {
    const evidence = verifyEvidence(document, context);
    let result = this.#results.get(evidence);
    if (!result) {
      result = extractEnemForeignLanguage(evidence.sharedContexts, { layout: document });
      this.#results.set(evidence, result);
    }
    return extractionResult(document, evidence, result, options);
  }
}
