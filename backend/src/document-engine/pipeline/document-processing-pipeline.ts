import { createHash } from 'node:crypto';
import { consolidatePdfSharedContexts, reconstructPdfAlternatives, reconstructPdfCrossPageQuestions, segmentPdfQuestions } from '../segmentation/index.ts';
import { recognizeEnemAlternativeMarker, recognizeEnemQuestionMarker } from '../extractors/enem/index.ts';
import { adaptPdfReadingLayout } from '../spatial/pdf-reading-contract-adapter.ts';
import { normalizePdfSpatialDocument } from '../spatial/pdf-spatial-normalization.ts';
import { reconstructPdfSpatialTextPage } from '../spatial/pdf-text-reconstruction.ts';
import { reconstructPdfReadingOrder } from '../spatial/pdf-reading-order.ts';
import type { DocumentProcessingEvidence } from './document-processing-evidence.types.ts';
import { PdfDocumentVisualCaptureService, type CapturePdfVisualDocumentInput } from '../../services/pdf-document-visual-capture.service.ts';

export interface BuiltDocumentProcessingEvidence {
  readonly evidence: DocumentProcessingEvidence;
  readonly captureInput: CapturePdfVisualDocumentInput;
  readonly capturedAssets: Awaited<ReturnType<PdfDocumentVisualCaptureService['captureEvidence']>>;
  readonly partialReasons: readonly string[];
}

/** Runs the existing spatial and ENEM segmentation stages once, retaining their source objects. */
export async function buildDocumentProcessingEvidence(
  captureService: PdfDocumentVisualCaptureService,
  input: Omit<CapturePdfVisualDocumentInput, 'contexts' | 'layout'>,
): Promise<BuiltDocumentProcessingEvidence> {
  const capturedAssets = await captureService.captureEvidence(input);
  const captured = capturedAssets.document;
  const normalized = normalizePdfSpatialDocument(captured);
  const reconstructedPages = normalized.pages.map(reconstructPdfSpatialTextPage);
  const readingPages = reconstructedPages.map(reconstructPdfReadingOrder);
  const segmentationPages = readingPages.map(page => segmentPdfQuestions(page, recognizeEnemQuestionMarker));
  const alternativePages = segmentationPages.map(page => reconstructPdfAlternatives(page, recognizeEnemAlternativeMarker));
  const provenance = new Map(captured.pages.map(page => [page.pageNumber, page]));
  const continuity = reconstructPdfCrossPageQuestions({
    documentId: input.sourceDocumentId,
    pages: alternativePages.map(source => ({ documentId: input.sourceDocumentId, source })),
  }, undefined, recognizeEnemAlternativeMarker, provenance);
  const sharedContexts = consolidatePdfSharedContexts(continuity);
  const captureByPage = new Map(captured.pages.map(page => [page.pageNumber, page]));
  const adapted = adaptPdfReadingLayout({ sourceDocumentId: input.sourceDocumentId,
    checksumSha256: capturedAssets.checksumSha256, allowPartial: true, includeTextRegions: true,
    pages: readingPages.map(reading => ({ reading,
      requiresOcr: reading.kind === 'EMPTY' && !(captureByPage.get(reading.pageNumber)?.textItems.some(item => item.source === 'OCR')),
      visualAssets: captureByPage.get(reading.pageNumber)?.visualAssets ?? [],
    })) });
  if (adapted.status !== 'ADAPTED') throw new Error(`DOCUMENT_LAYOUT_${adapted.reason}`);
  const partialReasons = new Set<string>();
  if (adapted.partial) partialReasons.add('UNRESOLVED_SPATIAL_CONTENT');
  if (readingPages.some(page => page.bands.some(band => band.localOnly === true))) {
    // A projected DocumentLayout has one linear order. Keep the richer local-only
    // partition in the execution evidence and never report that projection as globally complete.
    partialReasons.add('LOCAL_ONLY_READING_ORDER');
  }
  for (const page of captured.pages) {
    if (page.visualCaptureIssues?.length) for (const issue of page.visualCaptureIssues) partialReasons.add(`VISUAL_${issue}`);
    const text = page.textItems.filter(item => /\S/u.test(item.text));
    if (!text.length) partialReasons.add('PAGE_WITHOUT_TEXT_EVIDENCE');
  }
  const evidence: DocumentProcessingEvidence = Object.freeze({
    sourceDocumentId: input.sourceDocumentId, checksumSha256: capturedAssets.checksumSha256,
    capture: captured, normalizedPages: normalized.pages, reconstructedPages, readingPages,
    segmentationPages, alternativePages, continuity, sharedContexts, layout: adapted.layout, partialReasons: [...partialReasons],
  });
  return { evidence, captureInput: input, capturedAssets, partialReasons: [...partialReasons] };
}

export function capturedText(evidence: DocumentProcessingEvidence): string {
  return evidence.capture.pages.map(page => page.textItems.map(item => item.text).join('')).join('\n').trim();
}

export function checksumPdf(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}
