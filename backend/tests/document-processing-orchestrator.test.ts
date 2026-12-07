// @vitest-environment node

import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { DocumentExtractionResult } from '../src/document-engine/contracts/index.ts';
import { DocumentEngineComposition } from '../src/document-engine/pipeline/document-engine-composition.ts';
import type { DocumentProcessingEvidence } from '../src/document-engine/pipeline/document-processing-evidence.types.ts';
import { DocumentProcessingOrchestrator } from '../src/services/document-processing-orchestrator.ts';
import type { PdfDocumentVisualCaptureService } from '../src/services/pdf-document-visual-capture.service.ts';
import type { PdfSpatialDocument } from '../src/document-engine/spatial/pdf-spatial.types.ts';

const pdfPage = {
  pageNumber: 1, rotation: 0,
  userSpace: { unit: 'PDF_USER_UNIT', bounds: [0, 0, 612, 792], width: 612, height: 792, userUnit: 1 },
  physicalDimensions: { unit: 'PDF_POINT', width: 612, height: 792 },
  viewport: { unit: 'PDFJS_VIEWPORT_UNIT', scale: 1, width: 612, height: 792, transform: [1, 0, 0, -1, 0, 792] },
  textItems: [], fontStyles: [], visualAssets: [],
} as const;

describe('orquestração documental PR 04.6', () => {
  it('registra explicitamente o perfil ENEM e seu extrator no resolver', () => {
    const composition = new DocumentEngineComposition();
    expect(composition.profiles.resolve('enem', '0.1.0')).toBeDefined();
    expect(composition.extractors.resolve('enem-structural')).toMatchObject({ version: expect.any(String) });
  });

  it('não seleciona o extrator ENEM quando a detecção não retorna MATCH', async () => {
    const composition = new DocumentEngineComposition();
    const detection = { profileId: 'enem', profileVersion: '0.1.0', extractorId: 'enem-structural',
      extractorVersion: '0.1.0', status: 'NO_MATCH' as const, confidence: null, reasons: [], sources: [] };
    vi.spyOn(composition.enemExtractor, 'detect').mockResolvedValue(detection);
    const extract = vi.spyOn(composition.enemExtractor, 'extract');
    const result = await composition.extract({} as never, {} as never);
    expect(result).toBeNull();
    expect(extract).not.toHaveBeenCalled();
  });

  it('captura uma vez, compartilha evidências espaciais com o extrator e persiste somente após a extração', async () => {
    const bytes = Buffer.from('%PDF-1.4\n%%EOF');
    const checksumSha256 = createHash('sha256').update(bytes).digest('hex');
    const document: PdfSpatialDocument = { pageCount: 1, pages: [pdfPage] };
    const calls: string[] = [];
    const layout = { sourceDocumentId: 'doc-1', checksumSha256, pageCount: 1, classification: 'UNKNOWN', pages: [] } as const;
    let result = { sourceDocumentId: 'doc-1', profileId: 'enem', profileVersion: '0.1.0',
      extractorId: 'enem-structural', extractorVersion: '0.1.0', outcome: 'PARTIAL', layout,
      metadata: null, questions: [], answerKeys: [], sharedContexts: [], visualAssets: [], issues: [],
      requiresHumanReview: true, extractedAt: new Date() } as unknown as DocumentExtractionResult;
    const capture = {
      findCompletedRun: vi.fn().mockResolvedValue(null),
      captureEvidence: vi.fn(async () => { calls.push('capture'); return { document, assets: [], checksumSha256 }; }),
      persistEvidence: vi.fn(async (input, captured, extracted) => {
        calls.push('persist');
        expect(input.layout).toBe(result.layout);
        expect(captured.document).toBe(document);
        expect(extracted).toBe(result);
        return { extractionRunId: 'run-1', reused: false };
      }),
    } as unknown as PdfDocumentVisualCaptureService;
    const composition = { async extract(_layout: unknown, evidence: DocumentProcessingEvidence) {
      calls.push('extract');
      expect(evidence.sourceDocumentId).toBe('doc-1');
      expect(evidence.checksumSha256).toBe(checksumSha256);
      expect(evidence.capture).toBe(document);
      expect(evidence.layout.sourceDocumentId).toBe('doc-1');
      expect(evidence.layout.checksumSha256).toBe(checksumSha256);
      result = { ...result, layout: evidence.layout };
      return result;
    } } as unknown as DocumentEngineComposition;

    const output = await new DocumentProcessingOrchestrator(capture, composition).process({
      sourceDocumentId: 'doc-1', bytes,
    });

    expect(capture.captureEvidence).toHaveBeenCalledTimes(1);
    expect(capture.persistEvidence).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(['capture', 'extract', 'persist']);
    expect(output).toMatchObject({ status: 'NEEDS_OCR', requiresOcr: true, extractionRunId: 'run-1', result });
  });
});
