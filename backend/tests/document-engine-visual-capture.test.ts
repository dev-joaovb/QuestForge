// @vitest-environment node

import { createCanvas } from '@napi-rs/canvas';
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { PdfVisualPageCapture } from '../src/document-engine/spatial/pdf-visual-page-capture.ts';
import { PdfSpatialCapture } from '../src/document-engine/spatial/pdf-spatial-capture.ts';
import type { PdfSpatialPage } from '../src/document-engine/spatial/pdf-spatial.types.ts';
import type { PdfSpatialPageSource } from '../src/document-engine/spatial/pdf-spatial-page.ts';

function spatialPage(textItems: PdfSpatialPage['textItems'] = []): PdfSpatialPage {
  return { pageNumber: 1, rotation: 0,
    userSpace: { unit: 'PDF_USER_UNIT', bounds: [0, 0, 100, 100], width: 100, height: 100, userUnit: 1 },
    physicalDimensions: { unit: 'PDF_POINT', width: 100, height: 100 },
    viewport: { unit: 'PDFJS_VIEWPORT_UNIT', scale: 1, width: 100, height: 100,
      transform: [1, 0, 0, -1, 0, 100] }, textItems, fontStyles: [] };
}

function page(imageCoordinates?: Float32Array): PdfSpatialPageSource {
  return {
    pageNumber: 1, rotate: 0, userUnit: 1, view: [0, 0, 100, 100],
    getViewport: ({ scale }: { scale: number }) => ({ width: 100 * scale, height: 100 * scale,
      transform: [scale, 0, 0, -scale, 0, 100 * scale] }),
    streamTextContent: () => new ReadableStream({ start: controller => controller.close() }), cleanup: () => undefined,
    imageCoordinates,
    render: (input: { canvasContext: unknown }) => {
      const context = input.canvasContext as ReturnType<ReturnType<typeof createCanvas>['getContext']>;
      context.fillStyle = '#d02020'; context.fillRect(20, 20, 30, 25);
      return { promise: Promise.resolve(), cancel: vi.fn() } as never;
    },
  } as unknown as PdfSpatialPageSource;
}

describe('captura determinística de ativos visuais e OCR espacial', () => {
  it('captura imagem incorporada em região delimitada com proveniência e checksum', async () => {
    const stored: { asset: unknown; bytes: Buffer }[] = [];
    const capture = new PdfVisualPageCapture({ sourceDocumentId: 'doc-1',
      documentChecksumSha256: 'a'.repeat(64), processingVersion: 'v1',
      onAsset: async item => { stored.push(item); } });
    const result = await capture.capturePage(page(new Float32Array([0.2, 0.2, 0.2, 0.45, 0.5, 0.2])),
      spatialPage(), new AbortController().signal);
    expect(result.assets).toHaveLength(1);
    expect(result.assets[0]).toMatchObject({ type: 'IMAGE', extractionMethod: 'REGION_RENDER',
      source: { sourceDocumentId: 'doc-1', pageNumber: 1 } });
    expect(result.assets[0].source.boundingBox.x).toBeCloseTo(0.2);
    expect(result.assets[0].source.boundingBox.y).toBeCloseTo(0.2);
    expect(result.assets[0].source.boundingBox.width).toBeCloseTo(0.3);
    expect(result.assets[0].source.boundingBox.height).toBeCloseTo(0.25);
    expect(result.assets[0].sourceToAssetTransform).toEqual([1, 0, 0, -1, -20, 80]);
    expect(stored[0].bytes.subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    expect(result.assets[0].checksumSha256).toBe(createHash('sha256').update(stored[0].bytes).digest('hex'));
  });

  it('usa renderização integral para página digitalizada sem imagem rastreada e conserva caixas OCR', async () => {
    const recognizeSpatialOcr = vi.fn(async input => ({ pageNumber: input.pageNumber, width: input.width,
      height: input.height, words: [{ text: 'Questão', boundingBox: { x: 0.1, y: 0.2, width: 0.3, height: 0.05 }, confidence: 0.91 }] }));
    const capture = new PdfVisualPageCapture({ sourceDocumentId: 'doc-2', documentChecksumSha256: 'b'.repeat(64),
      processingVersion: 'v1', recognizeSpatialOcr, onAsset: async () => undefined });
    const result = await capture.capturePage(page(), spatialPage(), new AbortController().signal);
    expect(result.assets).toHaveLength(1);
    expect(result.assets[0].extractionMethod).toBe('FULL_PAGE_RENDER');
    expect(result.ocrTextItems[0]).toMatchObject({ text: 'Questão', source: 'OCR', confidence: 0.91,
      pageNumber: 1, sourceIndex: 0 });
    expect(result.ocrTextItems[0].origin[0]).toBeCloseTo(10);
    expect(result.ocrTextItems[0].origin[1]).toBeCloseTo(80);
  });

  it('captura conteúdo vetorial como região desconhecida sem atribuir semântica', async () => {
    const { OPS } = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const vectorPage = { ...page(), getOperatorList: async () => ({ fnArray: [OPS.constructPath], argsArray: [[]] }),
      recordedBBoxes: { length: 1, isEmpty: () => false, minX: () => 10, minY: () => 20,
        maxX: () => 70, maxY: () => 80 } } as unknown as PdfSpatialPageSource;
    const capture = new PdfVisualPageCapture({ sourceDocumentId: 'doc-vector', documentChecksumSha256: 'd'.repeat(64),
      processingVersion: 'v1', onAsset: async () => undefined });
    const result = await capture.capturePage(vectorPage, spatialPage(), new AbortController().signal);
    expect(result.assets).toHaveLength(1);
    expect(result.assets[0]).toMatchObject({ type: 'UNKNOWN', extractionMethod: 'REGION_RENDER' });
    expect(result.assets[0].source.boundingBox.x).toBeCloseTo(0.1);
    expect(result.assets[0].source.boundingBox.y).toBeCloseTo(0.2);
    expect(result.assets[0].source.boundingBox.width).toBeCloseTo(0.6);
    expect(result.assets[0].source.boundingBox.height).toBeCloseTo(0.6);
  });

  it('aborta a captura sem emitir ativos', async () => {
    const controller = new AbortController(); controller.abort();
    const capture = new PdfVisualPageCapture({ sourceDocumentId: 'doc-3', documentChecksumSha256: 'c'.repeat(64),
      processingVersion: 'v1', onAsset: async () => undefined });
    await expect(capture.capturePage(page(), spatialPage(), controller.signal)).rejects.toMatchObject({ code: 'CANCELLED' });
  });

  it('encadeia a captura visual e as palavras OCR na captura espacial existente', async () => {
    const sourcePage = page(new Float32Array([0.2, 0.2, 0.2, 0.45, 0.5, 0.2]));
    const visual = new PdfVisualPageCapture({ sourceDocumentId: 'doc-flow', documentChecksumSha256: 'e'.repeat(64),
      processingVersion: 'v1', recognizeSpatialOcr: async input => ({ pageNumber: input.pageNumber,
        width: input.width, height: input.height, words: [{ text: 'OCR',
          boundingBox: { x: 0.1, y: 0.1, width: 0.2, height: 0.05 }, confidence: 0.8 }] }),
      onAsset: async () => undefined });
    const loader = () => ({ promise: Promise.resolve({ numPages: 1, getPage: async () => sourcePage }),
      destroy: async () => undefined });
    const captured = await new PdfSpatialCapture(loader, visual).capture(Buffer.from('%PDF-1.7'));
    expect(captured.pages[0].visualAssets).toHaveLength(1);
    expect(captured.pages[0].textItems).toHaveLength(1);
    expect(captured.pages[0].textItems[0]).toMatchObject({ source: 'OCR', text: 'OCR', confidence: 0.8 });
  });
});
