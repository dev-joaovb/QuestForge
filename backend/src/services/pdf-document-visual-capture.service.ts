import { createHash } from 'node:crypto';
import type { DocumentLayout, DocumentSharedContext } from '../document-engine/contracts/index.ts';
import { PdfSpatialCapture } from '../document-engine/spatial/pdf-spatial-capture.ts';
import { PdfVisualPageCapture, type CapturedPdfVisualAsset } from '../document-engine/spatial/pdf-visual-page-capture.ts';
import type { PdfSpatialCaptureOptions, PdfSpatialDocument } from '../document-engine/spatial/pdf-spatial.types.ts';
import type { IOcrService } from './ocr.service.ts';
import { DocumentVisualAssetService } from './document-visual-asset.service.ts';

export interface CapturePdfVisualDocumentInput {
  readonly sourceDocumentId: string;
  readonly bytes: Uint8Array;
  readonly profileId: string;
  readonly profileVersion: string;
  readonly extractorId: string;
  readonly extractorVersion: string;
  readonly processingVersion: string;
  readonly contexts?: readonly DocumentSharedContext[];
  readonly layout?: DocumentLayout;
  readonly signal?: AbortSignal;
  /** OCR permanece sob demanda, respeitando a política do upload e do endpoint OCR. */
  readonly enableSpatialOcr?: boolean;
  readonly limits?: Omit<PdfSpatialCaptureOptions, 'signal'>;
}

export interface CapturedPdfVisualDocument {
  readonly document: PdfSpatialDocument;
  readonly assets: readonly CapturedPdfVisualAsset[];
  readonly checksumSha256: string;
}

/** Integra captura PDF.js, OCR sob demanda e persistência privada sem criar outro leitor de páginas. */
export class PdfDocumentVisualCaptureService {
  constructor(private readonly assets: DocumentVisualAssetService, private readonly ocr?: IOcrService) {}

  findCompletedRun(input: Pick<CapturePdfVisualDocumentInput, 'sourceDocumentId' | 'profileId' | 'profileVersion' |
    'extractorId' | 'extractorVersion'> & { readonly checksumSha256: string }) {
    return this.assets.findCompletedRun({ pdfDocumentId: input.sourceDocumentId,
      sourceChecksumSha256: input.checksumSha256, profileId: input.profileId,
      profileVersion: input.profileVersion, extractorId: input.extractorId,
      extractorVersion: input.extractorVersion });
  }

  async captureEvidence(input: CapturePdfVisualDocumentInput): Promise<CapturedPdfVisualDocument> {
    const checksumSha256 = createHash('sha256').update(input.bytes).digest('hex');
    const captured: CapturedPdfVisualAsset[] = [];
    const visual = new PdfVisualPageCapture({
      sourceDocumentId: input.sourceDocumentId, documentChecksumSha256: checksumSha256,
      processingVersion: input.processingVersion,
      recognizeSpatialOcr: (input.enableSpatialOcr ?? true) && this.ocr?.extractSpatialLayoutFromPage
        ? async (page, signal) => {
          try {
            return await this.ocr!.extractSpatialLayoutFromPage!({ ...page, mimeType: 'image/png',
              totalPages: 1, cleanup: () => undefined }, { signal, language: 'por' });
          } catch {
            if (signal.aborted) throw signal.reason;
            return { pageNumber: page.pageNumber, width: page.width, height: page.height, words: [] };
          }
        }
        : undefined,
      onAsset: async asset => { captured.push(asset); },
    });
    const document = await new PdfSpatialCapture(undefined, visual).capture(input.bytes, {
      ...input.limits, signal: input.signal,
    });
    return { document, assets: captured, checksumSha256 };
  }

  async persistEvidence(input: CapturePdfVisualDocumentInput, evidence: CapturedPdfVisualDocument,
    result?: unknown, issueCount = 0): Promise<{ extractionRunId: string; reused: boolean }> {
    input.signal?.throwIfAborted();
    return this.assets.persist({
      pdfDocumentId: input.sourceDocumentId, sourceChecksumSha256: evidence.checksumSha256,
      profileId: input.profileId, profileVersion: input.profileVersion,
      extractorId: input.extractorId, extractorVersion: input.extractorVersion,
      processingVersion: input.processingVersion, pageCount: evidence.document.pageCount,
      assets: evidence.assets, contexts: input.contexts,
      layout: input.layout,
      ...(result ? { result: result as import('../document-engine/contracts/index.ts').DocumentExtractionResult } : {}),
      signal: input.signal,
      issueCount,
    });
  }

  /** Compatibility wrapper for existing callers; the active pipeline uses the two explicit phases. */
  async capture(input: CapturePdfVisualDocumentInput): Promise<{ document: PdfSpatialDocument; extractionRunId: string }> {
    const evidence = await this.captureEvidence(input);
    const issueCount = evidence.document.pages.filter(page => {
      const digitalChars = page.textItems.filter(item => item.source === 'PDF_TEXT' && /\S/u.test(item.text))
        .reduce((total, item) => total + item.text.length, 0);
      const missingSpatialOcr = digitalChars === 0 && !page.textItems.some(item => item.source === 'OCR' && /\S/u.test(item.text));
      return missingSpatialOcr || !!page.visualCaptureIssues?.length;
    }).length;
    const persisted = await this.persistEvidence(input, evidence, undefined, issueCount);
    return { document: evidence.document, extractionRunId: persisted.extractionRunId };
  }
}
