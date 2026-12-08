// @vitest-environment node

import { createCanvas } from '@napi-rs/canvas';
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { DocumentVisualAssetService } from '../src/services/document-visual-asset.service.ts';
import type { DocumentVisualAsset } from '../src/document-engine/contracts/index.ts';

function fixture() {
  const bytes = createCanvas(3, 2).toBuffer('image/png');
  const checksumSha256 = createHash('sha256').update(bytes).digest('hex');
  const asset: DocumentVisualAsset = { id: 'asset-1', source: { sourceDocumentId: 'doc-1', pageNumber: 1,
    regionId: 'region-1', boundingBox: { x: 0.1, y: 0.2, width: 0.5, height: 0.3 } }, type: 'IMAGE',
    extractionMethod: 'REGION_RENDER', mimeType: 'image/png', width: 3, height: 2, sizeBytes: bytes.length,
    checksumSha256, caption: null, textRepresentation: null };
  const run = { id: 'run-1', status: 'PROCESSING' };
  const tx = { documentVisualContext: { upsert: vi.fn() }, documentVisualAsset: { create: vi.fn() },
    documentExtractionRun: { update: vi.fn() } };
  const prisma = {
    pdfDocument: { findUnique: vi.fn().mockResolvedValue({ checksumSha256: 'a'.repeat(64) }) },
    documentExtractionRun: { findUnique: vi.fn().mockResolvedValue(null), findMany: vi.fn().mockResolvedValue([]), create: vi.fn().mockResolvedValue(run),
      update: vi.fn().mockResolvedValue(undefined) },
    documentVisualAsset: { findUnique: vi.fn().mockResolvedValue({ id: asset.id,
      sourceDocumentId: asset.source.sourceDocumentId, pageNumber: asset.source.pageNumber,
      regionId: asset.source.regionId, boundingBoxX: asset.source.boundingBox.x,
      boundingBoxY: asset.source.boundingBox.y, boundingBoxWidth: asset.source.boundingBox.width,
      boundingBoxHeight: asset.source.boundingBox.height, type: asset.type,
      extractionMethod: asset.extractionMethod, mimeType: asset.mimeType, width: asset.width,
      height: asset.height, sizeBytes: asset.sizeBytes, checksumSha256: asset.checksumSha256,
      caption: asset.caption, textRepresentation: asset.textRepresentation,
      storageBucket: 'private', objectKey: 'key' }) },
    $transaction: vi.fn(async callback => { await callback(tx); }),
  };
  const storage = { getDefaultBucket: () => 'private', putPrivateObject: vi.fn(async input => ({ bucket: input.bucket, objectKey: input.objectKey })),
    deletePrivateObject: vi.fn(async (_key: string, _bucket?: string) => undefined),
    getPrivateObjectBuffer: vi.fn(async (_key: string, _bucket?: string) => bytes) };
  return { service: new DocumentVisualAssetService(prisma as never, storage as never), prisma, storage, tx, asset, bytes };
}

describe('persistência de ativos visuais', () => {
  it('sem resultado estrutural validado, persiste ativos como execução parcial', async () => {
    const f = fixture();
    const result = await f.service.persist({ pdfDocumentId: 'doc-1', sourceChecksumSha256: 'a'.repeat(64),
      profileId: 'enem', profileVersion: '1', extractorId: 'enem-structural', extractorVersion: '1',
      pageCount: 1, processingVersion: '1', assets: [{ asset: f.asset, bytes: f.bytes }] });
    expect(result.reused).toBe(false);
    expect(f.storage.putPrivateObject).toHaveBeenCalledOnce();
    expect(f.storage.putPrivateObject.mock.calls[0][0].objectKey).not.toContain('doc-1');
    expect(f.tx.documentVisualAsset.create).toHaveBeenCalledOnce();
    expect(f.tx.documentExtractionRun.update).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'PARTIAL' }) }));
  });

  it('rejeita metadados cujo checksum não corresponde ao documento original', async () => {
    const f = fixture(); f.prisma.pdfDocument.findUnique.mockResolvedValue({ checksumSha256: 'b'.repeat(64) });
    await expect(f.service.persist({ pdfDocumentId: 'doc-1', sourceChecksumSha256: 'a'.repeat(64),
      profileId: 'enem', profileVersion: '1', extractorId: 'enem', extractorVersion: '1', pageCount: 1,
      processingVersion: '1', assets: [{ asset: f.asset, bytes: f.bytes }] })).rejects.toMatchObject({ code: 'INVALID_INPUT' });
    expect(f.storage.putPrivateObject).not.toHaveBeenCalled();
  });

  it('remove objetos quando a transação de metadados falha', async () => {
    const f = fixture(); f.prisma.$transaction.mockRejectedValue(new Error('database unavailable'));
    await expect(f.service.persist({ pdfDocumentId: 'doc-1', sourceChecksumSha256: 'a'.repeat(64),
      profileId: 'enem', profileVersion: '1', extractorId: 'enem', extractorVersion: '1', pageCount: 1,
      processingVersion: '1', assets: [{ asset: f.asset, bytes: f.bytes }] })).rejects.toMatchObject({ code: 'PERSISTENCE_FAILED' });
    expect(f.storage.deletePrivateObject).toHaveBeenCalledOnce();
  });

  it('valida integridade dos bytes ao recuperar um ativo', async () => {
    const f = fixture();
    expect((await f.service.getAsset('asset-1')).bytes).toEqual(f.bytes);
    f.storage.getPrivateObjectBuffer.mockResolvedValue(Buffer.from('corrupted'));
    await expect(f.service.getAsset('asset-1')).rejects.toMatchObject({ code: 'CHECKSUM_MISMATCH' });
  });

  it('usa IDs persistidos por execução e remapeia todas as referências ao repetir uma tentativa parcial', async () => {
    const f = fixture();
    let runNumber = 0;
    const runHistory: { id: string; attempt: number; status: string }[] = [];
    const storedObjects = new Map<string, Buffer>();
    const storedRows = new Map<string, Record<string, unknown>>();
    const storedContexts: Record<string, unknown>[] = [];
    const persistedResults: unknown[] = [];
    f.prisma.documentExtractionRun.findMany.mockImplementation(async () => {
      const last = runHistory.at(-1);
      return last ? [{ ...last }] as never : [];
    });
    f.prisma.documentExtractionRun.create.mockImplementation(async ({ data }) => {
      runNumber++;
      const run = { id: `run-${runNumber}`, attempt: data.attempt, status: 'PROCESSING' };
      runHistory.push(run);
      return run as never;
    });
    f.prisma.$transaction.mockImplementation(async callback => {
      await callback({
        ...f.tx,
        documentVisualContext: { upsert: vi.fn(async ({ create }) => { storedContexts.push(create); }) },
        documentVisualAsset: { create: vi.fn(async ({ data }) => { storedRows.set(data.id, data); }) },
        documentExtractionRun: { update: vi.fn(async ({ data }) => {
          runHistory.at(-1)!.status = data.status;
          if (data.result) persistedResults.push(data.result);
        }) },
      } as never);
    });
    f.storage.putPrivateObject.mockImplementation(async input => {
      storedObjects.set(input.objectKey, input.buffer);
      return { bucket: input.bucket, objectKey: input.objectKey } as never;
    });
    f.storage.deletePrivateObject.mockImplementation(async key => { storedObjects.delete(key); });
    f.prisma.documentVisualAsset.findUnique.mockImplementation(async ({ where }) => {
      return (storedRows.get(where.id) ?? null) as never;
    });
    f.storage.getPrivateObjectBuffer.mockImplementation(async key => storedObjects.get(key)!);

    const box = f.asset.source.boundingBox;
    const layout = {
      sourceDocumentId: 'doc-1', checksumSha256: 'a'.repeat(64), pageCount: 1, classification: 'DIGITAL',
      pages: [{ pageNumber: 1, geometry: {
        originalDimensions: { width: 600, height: 800, unit: 'PDF_POINT' },
        orientedDimensions: { width: 600, height: 800, unit: 'PDF_POINT' }, rotation: 0,
        sourceToNormalizedTransform: [1 / 600, 0, 0, -1 / 800, 0, 1],
      }, classification: 'DIGITAL', requiresOcr: false, columnCount: 1, textBlocks: [], regions: [{
        id: 'region-1', pageNumber: 1, type: 'IMAGE', boundingBox: box, readingOrder: 0,
        columnIndex: null, textBlockIds: [], visualAssetIds: ['asset-1'],
      }] }],
    } as const;
    const result = {
      sourceDocumentId: 'doc-1', profileId: 'enem', profileVersion: '1', extractorId: 'enem-structural',
      extractorVersion: '1', outcome: 'PARTIAL', layout, metadata: null, questions: [{
        id: 'question-1', sourceDocumentId: 'doc-1', identity: { originalNumber: 1, scope: null },
        type: 'MULTIPLE_CHOICE', statement: null,
        content: [{ kind: 'VISUAL', position: 1, visualAssetId: 'asset-1', sources: [f.asset.source] }],
        alternatives: [], sharedContextIds: [], sources: [f.asset.source], structureStatus: 'INCOMPLETE',
        status: 'NEEDS_REVIEW', requiresHumanReview: true, reviewWarnings: [],
      }], answerKeys: [],
      sharedContexts: [{ id: 'context-1', sourceDocumentId: 'doc-1', title: null,
        content: [{ kind: 'VISUAL', position: 1, visualAssetId: 'asset-1', sources: [f.asset.source] }],
        sources: [f.asset.source] }], visualAssets: [f.asset], issues: [], requiresHumanReview: true, extractedAt: new Date(),
    } as const;
    const input = {
      pdfDocumentId: 'doc-1', sourceChecksumSha256: 'a'.repeat(64), profileId: 'enem', profileVersion: '1',
      extractorId: 'enem-structural', extractorVersion: '1', pageCount: 1, processingVersion: '1', issueCount: 1,
      assets: [{ asset: f.asset, bytes: f.bytes }], layout, result, contexts: result.sharedContexts,
    };

    const first = await f.service.persist(input);
    const firstRow = [...storedRows.values()][0];
    const firstResult = persistedResults[0] as typeof result;
    const second = await f.service.persist(input);
    const secondRow = [...storedRows.values()][1];
    const secondResult = persistedResults[1] as typeof result;

    expect(first.extractionRunId).not.toBe(second.extractionRunId);
    expect(firstRow.id).not.toBe(secondRow.id);
    expect(firstRow.regionId).toBe(secondRow.regionId);
    expect(firstRow.regionId).toBe(f.asset.source.regionId);
    expect(firstRow.objectKey).not.toBe(secondRow.objectKey);
    expect(firstResult.visualAssets[0].id).toBe(firstRow.id);
    expect(secondResult.visualAssets[0].id).toBe(secondRow.id);
    expect(firstResult.layout.pages[0].regions[0].visualAssetIds).toEqual([firstRow.id]);
    expect(secondResult.layout.pages[0].regions[0].visualAssetIds).toEqual([secondRow.id]);
    expect(firstResult.questions[0].content[0]).toMatchObject({ visualAssetId: firstRow.id });
    expect(secondResult.questions[0].content[0]).toMatchObject({ visualAssetId: secondRow.id });
    expect(storedContexts[0].id).not.toBe(storedContexts[1].id);
    expect((storedContexts[0].content as { visualAssetId: string }[])[0].visualAssetId).toBe(firstRow.id);
    expect((storedContexts[1].content as { visualAssetId: string }[])[0].visualAssetId).toBe(secondRow.id);
    expect(firstRow.contextId).toBe(storedContexts[0].id);
    expect(secondRow.contextId).toBe(storedContexts[1].id);

    const firstRecovered = await f.service.getAsset(String(firstRow.id));
    const secondRecovered = await f.service.getAsset(String(secondRow.id));
    expect(firstRecovered.metadata.source.regionId).toBe(secondRecovered.metadata.source.regionId);
    expect(firstRecovered.bytes).toEqual(f.bytes);
    expect(secondRecovered.bytes).toEqual(f.bytes);

    runHistory.at(-1)!.status = 'COMPLETED';
    const repeated = await f.service.persist(input);
    expect(repeated).toMatchObject({ extractionRunId: second.extractionRunId, reused: true });
    expect(storedRows.size).toBe(2);

    runHistory.at(-1)!.status = 'PARTIAL';
    f.prisma.$transaction.mockImplementationOnce(async () => { throw new Error('database transaction failed'); });
    await expect(f.service.persist(input)).rejects.toMatchObject({ code: 'PERSISTENCE_FAILED' });
    expect(storedObjects.size).toBe(2);
    expect(storedObjects.has(String(firstRow.objectKey))).toBe(true);
    expect(storedObjects.has(String(secondRow.objectKey))).toBe(true);
    expect(storedRows.size).toBe(2);
  });
});
