import type { DocumentDetectionResult, DocumentLayout } from '../contracts/index.ts';
import type { EnemStructuralDetection } from '../extractors/enem/enem-detection.types.ts';
import type { AlternativeReconstructionPage, CrossPageReconstruction, SharedContextConsolidation } from '../segmentation/index.ts';
import type { NormalizedPdfSpatialDocument } from '../spatial/pdf-spatial-normalization.types.ts';
import type { PdfReadingPage } from '../spatial/pdf-reading-layout.types.ts';
import type { PdfSpatialDocument } from '../spatial/pdf-spatial.types.ts';
import type { ReconstructedPdfTextPage } from '../spatial/pdf-text-reconstruction.types.ts';
import type { QuestionSegmentationPage } from '../segmentation/question-segmentation.types.ts';

/** Evidence produced by the trusted, single-document pipeline. Binary asset bytes are deliberately excluded. */
export interface DocumentProcessingEvidence {
  readonly sourceDocumentId: string;
  readonly checksumSha256: string;
  readonly capture: PdfSpatialDocument;
  readonly normalizedPages: NormalizedPdfSpatialDocument['pages'];
  readonly reconstructedPages: readonly ReconstructedPdfTextPage[];
  readonly readingPages: readonly PdfReadingPage[];
  readonly segmentationPages: readonly QuestionSegmentationPage[];
  readonly alternativePages: readonly AlternativeReconstructionPage[];
  readonly continuity: CrossPageReconstruction;
  readonly sharedContexts: SharedContextConsolidation;
  readonly layout: DocumentLayout;
  readonly partialReasons: readonly string[];
  readonly detection?: DocumentDetectionResult;
  readonly enemRecognition?: EnemStructuralDetection;
}

export interface DocumentExtractorExecutionContext {
  readonly evidence: DocumentProcessingEvidence;
}
