import { DocumentExtractorRegistry } from '../registry/document-extractor.registry.ts';
import { DocumentProfileRegistry } from '../registry/document-profile.registry.ts';
import { DocumentExtractorResolver } from '../registry/document-extractor-resolver.ts';
import { ENEM_DOCUMENT_PROFILE, EnemDocumentExtractor } from '../extractors/enem/enem-document-extractor.ts';
import { DOCUMENT_VALIDATION_LIMITS } from '../validators/document-validation-limits.ts';
import type { DocumentExtractionResult, DocumentLayout } from '../contracts/index.ts';
import type { DocumentProcessingEvidence } from './document-processing-evidence.types.ts';

/** Explicit, side-effect-free composition for the active document engine. */
export class DocumentEngineComposition {
  readonly profiles = new DocumentProfileRegistry();
  readonly extractors = new DocumentExtractorRegistry();
  readonly resolver: DocumentExtractorResolver;
  readonly enemExtractor: EnemDocumentExtractor;

  constructor() {
    this.enemExtractor = new EnemDocumentExtractor();
    this.profiles.register(ENEM_DOCUMENT_PROFILE);
    this.extractors.register(this.enemExtractor);
    this.resolver = new DocumentExtractorResolver(this.profiles, this.extractors);
  }

  async extract(document: DocumentLayout, evidence: DocumentProcessingEvidence,
    signal?: AbortSignal): Promise<DocumentExtractionResult | null> {
    const context = Object.freeze({ evidence });
    const detection = await this.enemExtractor.detect(document, context);
    const settings = { maxQuestions: DOCUMENT_VALIDATION_LIMITS.MAX_QUESTIONS, timeoutMs: 60_000, signal };
    if (detection.status === 'MATCH') {
      const resolved = this.resolver.resolveAutomatic([detection], settings);
      return resolved.extractor.extract(document, resolved.options, context);
    }
    // A possible/no match does not authorize selecting the ENEM profile. Keep the
    // source layout and assets for review, and let the orchestrator persist a partial run.
    return null;
  }
}
