import type { DocumentExtractionResult } from '../document-engine/contracts/index.ts';
import { DocumentEngineComposition } from '../document-engine/pipeline/document-engine-composition.ts';
import { buildDocumentProcessingEvidence, capturedText, checksumPdf } from '../document-engine/pipeline/document-processing-pipeline.ts';
import { PdfDocumentVisualCaptureService } from './pdf-document-visual-capture.service.ts';
import type { PdfSpatialCaptureOptions } from '../document-engine/spatial/pdf-spatial.types.ts';

export interface ProcessPdfDocumentInput {
  readonly sourceDocumentId: string;
  readonly bytes: Buffer;
  readonly signal?: AbortSignal;
  readonly enableSpatialOcr?: boolean;
  readonly limits?: Omit<PdfSpatialCaptureOptions, 'signal'>;
}

export interface ProcessedPdfDocument {
  readonly status: 'COMPLETED' | 'PARTIAL' | 'NEEDS_OCR';
  readonly pageCount: number;
  readonly extractedText: string;
  readonly extractedCharCount: number;
  readonly requiresOcr: boolean;
  readonly extractionRunId: string;
  readonly result?: DocumentExtractionResult;
}

export interface IDocumentProcessingOrchestrator {
  process(input: ProcessPdfDocumentInput): Promise<ProcessedPdfDocument>;
}

/** One active orchestration path for capture, ENEM structure, visual assets and persistence. */
export class DocumentProcessingOrchestrator implements IDocumentProcessingOrchestrator {
  constructor(private readonly capture: PdfDocumentVisualCaptureService,
    private readonly composition: DocumentEngineComposition = new DocumentEngineComposition()) {}

  async process(input: ProcessPdfDocumentInput): Promise<ProcessedPdfDocument> {
    const processingVersion = '04.6.1';
    const identity = { sourceDocumentId: input.sourceDocumentId, profileId: 'enem', profileVersion: '0.1.0',
      extractorId: 'enem-structural', extractorVersion: '0.1.0' };
    const completed = await this.capture.findCompletedRun({ ...identity, checksumSha256: checksumPdf(input.bytes) });
    if (completed) {
      const extractedText = completed.result.layout.pages.map(page => page.textBlocks
        .slice().sort((a, b) => a.readingOrder - b.readingOrder).map(block => block.text).join('')).join('\n').trim();
      return { status: 'COMPLETED', pageCount: completed.result.layout.pageCount, extractedText,
        extractedCharCount: extractedText.length, requiresOcr: false,
        extractionRunId: completed.extractionRunId, result: completed.result };
    }
    const built = await buildDocumentProcessingEvidence(this.capture, {
      bytes: input.bytes,
      ...identity, processingVersion, signal: input.signal, limits: input.limits,
      enableSpatialOcr: input.enableSpatialOcr,
    });
    input.signal?.throwIfAborted();
    const result = await this.composition.extract(built.evidence.layout, built.evidence, input.signal);
    input.signal?.throwIfAborted();
    const persisted = await this.capture.persistEvidence({ ...built.captureInput,
      ...(result ? { contexts: result.sharedContexts } : { contexts: [] }),
      layout: result?.layout ?? built.evidence.layout }, built.capturedAssets, result ?? undefined,
      built.partialReasons.length + (result?.outcome === 'PARTIAL' || !result ? 1 : 0));
    const extractedText = capturedText(built.evidence);
    const requiresOcr = built.evidence.capture.pages.some(page => page.textItems.every(item => item.source !== 'PDF_TEXT') &&
      !page.textItems.some(item => item.source === 'OCR' && /\S/u.test(item.text)));
    return { status: requiresOcr ? 'NEEDS_OCR' :
      result?.outcome === 'COMPLETED' && built.partialReasons.length === 0 ? 'COMPLETED' : 'PARTIAL',
      pageCount: built.evidence.capture.pageCount, extractedText, extractedCharCount: extractedText.length,
      requiresOcr,
      extractionRunId: persisted.extractionRunId, ...(result ? { result } : {}) };
  }
}
