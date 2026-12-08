import { createHash, randomUUID } from 'node:crypto';
import { loadImage } from '@napi-rs/canvas';
import { Prisma, type PrismaClient } from '@prisma/client';
import type { DocumentExtractionResult, DocumentLayout, DocumentSharedContext, DocumentVisualAsset, DocumentRegionReference } from '../document-engine/contracts/index.ts';
import { documentSharedContextSchema, documentVisualAssetSchema } from '../document-engine/validators/document-content.schema.ts';
import { validateDocumentExtractionResult, validateDocumentLayout } from '../document-engine/validators/index.ts';
import type { IObjectStorageService } from './storage.service.ts';

export interface PersistVisualExtractionInput {
  readonly pdfDocumentId: string;
  readonly sourceChecksumSha256: string;
  readonly profileId: string;
  readonly profileVersion: string;
  readonly extractorId: string;
  readonly extractorVersion: string;
  readonly pageCount: number;
  readonly processingVersion: string;
  readonly issueCount?: number;
  readonly result?: DocumentExtractionResult;
  readonly signal?: AbortSignal;
  readonly assets: readonly { readonly asset: DocumentVisualAsset; readonly bytes: Buffer }[];
  readonly contexts?: readonly DocumentSharedContext[];
  readonly layout?: DocumentLayout;
}

export class DocumentVisualAssetError extends Error {
  constructor(readonly code: 'INVALID_INPUT' | 'RUN_IN_PROGRESS' | 'PERSISTENCE_FAILED' | 'ASSET_NOT_FOUND' | 'CHECKSUM_MISMATCH' | 'CANCELLED',
    readonly orphanedObjectCount = 0) {
    super(`Falha de integridade de ativos visuais: ${code}.`);
    this.name = 'DocumentVisualAssetError';
  }
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function safeSegment(value: string): string {
  return digest(value).slice(0, 32);
}

function validBox(box: DocumentVisualAsset['source']['boundingBox']): boolean {
  return [box.x, box.y, box.width, box.height].every(Number.isFinite) && box.x >= 0 && box.y >= 0 &&
    box.width > 0 && box.height > 0 && box.x + box.width <= 1.000001 && box.y + box.height <= 1.000001;
}

function sameBox(a: DocumentVisualAsset['source']['boundingBox'], b: DocumentVisualAsset['source']['boundingBox']): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function pngDimensions(bytes: Buffer): { width: number; height: number } | null {
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) ||
      bytes.toString('ascii', 12, 16) !== 'IHDR') return null;
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function remapFragmentAssetIds<T extends { readonly kind: string }>(
  fragments: readonly T[], ids: ReadonlyMap<string, string>,
): readonly T[] {
  return fragments.map(fragment => {
    if (fragment.kind !== 'VISUAL' || !('visualAssetId' in fragment) || typeof fragment.visualAssetId !== 'string') {
      return fragment;
    }
    const visualAssetId = ids.get(fragment.visualAssetId);
    return visualAssetId ? { ...fragment, visualAssetId } : fragment;
  });
}

/** Converts capture-stable asset IDs into IDs scoped to the persisted extraction run. */
function remapResultAssetIds(result: DocumentExtractionResult, ids: ReadonlyMap<string, string>): DocumentExtractionResult {
  return {
    ...result,
    layout: { ...result.layout, pages: result.layout.pages.map(page => ({
      ...page,
      regions: page.regions.map(region => ({
        ...region,
        visualAssetIds: region.visualAssetIds.map(id => ids.get(id) ?? id),
      })),
    })) },
    visualAssets: result.visualAssets.map(asset => ({ ...asset, id: ids.get(asset.id) ?? asset.id })),
    sharedContexts: result.sharedContexts.map(context => ({
      ...context,
      content: remapFragmentAssetIds(context.content, ids),
    })),
    questions: result.questions.map(question => ({
      ...question,
      content: remapFragmentAssetIds(question.content, ids),
      alternatives: question.alternatives.map(alternative => ({
        ...alternative,
        content: remapFragmentAssetIds(alternative.content, ids),
      })),
    })),
  };
}

function remapSharedContextAssetIds(contexts: readonly DocumentSharedContext[] | undefined,
  ids: ReadonlyMap<string, string>): readonly DocumentSharedContext[] {
  return (contexts ?? []).map(context => ({
    ...context,
    content: remapFragmentAssetIds(context.content, ids),
  }));
}

/** Persiste primeiro os bytes privados e depois os metadados transacionais; não guarda bytes no Postgres. */
export class DocumentVisualAssetService {
  constructor(private readonly prisma: PrismaClient, private readonly storage: IObjectStorageService) {}

  async findCompletedRun(identity: Pick<PersistVisualExtractionInput, 'pdfDocumentId' | 'profileId' | 'profileVersion' |
    'extractorId' | 'extractorVersion' | 'sourceChecksumSha256'>): Promise<{ extractionRunId: string; result: DocumentExtractionResult } | null> {
    const run = await this.prisma.documentExtractionRun.findFirst({
      where: { ...identity, status: 'COMPLETED', result: { not: Prisma.DbNull } },
      orderBy: { attempt: 'desc' },
    });
    if (!run?.result) return null;
    const parsed = validateDocumentExtractionResult(run.result, {
      expectedSourceDocumentId: identity.pdfDocumentId,
      expectedExtractorId: identity.extractorId,
      expectedExtractorVersion: identity.extractorVersion,
    });
    if (!parsed.success || parsed.data.layout.checksumSha256.toLowerCase() !== identity.sourceChecksumSha256.toLowerCase()) {
      throw new DocumentVisualAssetError('INVALID_INPUT');
    }
    return { extractionRunId: run.id, result: parsed.data };
  }

  async persist(input: PersistVisualExtractionInput): Promise<{ extractionRunId: string; reused: boolean }> {
    if (!input.pdfDocumentId || !/^[a-f\d]{64}$/iu.test(input.sourceChecksumSha256) ||
        !Number.isSafeInteger(input.pageCount) || input.pageCount < 1 || input.pageCount > 150 || !input.processingVersion ||
        input.assets.length > 2_000) throw new DocumentVisualAssetError('INVALID_INPUT');
    const sourceDocument = await this.prisma.pdfDocument.findUnique({ where: { id: input.pdfDocumentId },
      select: { checksumSha256: true } });
    if (!sourceDocument || sourceDocument.checksumSha256.toLowerCase() !== input.sourceChecksumSha256.toLowerCase()) {
      throw new DocumentVisualAssetError('INVALID_INPUT');
    }
    const layoutResult = input.layout ? validateDocumentLayout(input.layout) : undefined;
    if ((input.contexts?.length ?? 0) > 0 && (!layoutResult?.success ||
        layoutResult.data.sourceDocumentId !== input.pdfDocumentId ||
        layoutResult.data.checksumSha256.toLowerCase() !== input.sourceChecksumSha256.toLowerCase())) {
      throw new DocumentVisualAssetError('INVALID_INPUT');
    }
    const layoutRegions = new Map<string, DocumentRegionReference>();
    if (layoutResult?.success) {
      for (const page of layoutResult.data.pages) for (const region of page.regions) {
        layoutRegions.set(`${page.pageNumber}:${region.id}`, { sourceDocumentId: layoutResult.data.sourceDocumentId,
          pageNumber: page.pageNumber, regionId: region.id, boundingBox: region.boundingBox });
      }
    }
    for (const context of input.contexts ?? []) {
      const parsed = documentSharedContextSchema.safeParse(context);
      if (!parsed.success || context.sourceDocumentId !== input.pdfDocumentId) throw new DocumentVisualAssetError('INVALID_INPUT');
      const references = [...context.sources, ...context.content.flatMap(fragment => [...fragment.sources])];
      if (references.some(reference => {
        const region = layoutRegions.get(`${reference.pageNumber}:${reference.regionId}`);
        return !region || reference.sourceDocumentId !== region.sourceDocumentId ||
          !sameBox(reference.boundingBox, region.boundingBox);
      })) throw new DocumentVisualAssetError('INVALID_INPUT');
    }
    let aggregateBytes = 0;
    for (const item of input.assets) {
      const parsed = documentVisualAssetSchema.safeParse(item.asset);
      const actual = createHash('sha256').update(item.bytes).digest('hex');
      const dimensions = Buffer.isBuffer(item.bytes) ? pngDimensions(item.bytes) : null;
      aggregateBytes += item.bytes.length;
      if (!parsed.success || item.asset.source.sourceDocumentId !== input.pdfDocumentId ||
          item.asset.source.pageNumber > input.pageCount || !validBox(item.asset.source.boundingBox) ||
          !Buffer.isBuffer(item.bytes) || item.bytes.length !== item.asset.sizeBytes || actual !== item.asset.checksumSha256 ||
          item.asset.mimeType !== 'image/png' || !dimensions || dimensions.width !== item.asset.width ||
          dimensions.height !== item.asset.height || dimensions.width * dimensions.height > 4_000_000 ||
          item.bytes.length > 8 * 1024 * 1024 || aggregateBytes > 64 * 1024 * 1024) {
        throw new DocumentVisualAssetError('INVALID_INPUT');
      }
      try {
        const decoded = await loadImage(item.bytes);
        if (decoded.width !== item.asset.width || decoded.height !== item.asset.height) {
          throw new DocumentVisualAssetError('INVALID_INPUT');
        }
      } catch (error) {
        if (error instanceof DocumentVisualAssetError) throw error;
        throw new DocumentVisualAssetError('INVALID_INPUT');
      }
    }

    if (input.result) {
      const parsed = validateDocumentExtractionResult(input.result, {
        expectedSourceDocumentId: input.pdfDocumentId,
        expectedExtractorId: input.extractorId,
        expectedExtractorVersion: input.extractorVersion,
      });
      if (!parsed.success || parsed.data.layout.checksumSha256.toLowerCase() !== input.sourceChecksumSha256.toLowerCase()) {
        throw new DocumentVisualAssetError('INVALID_INPUT');
      }
    }
    const logicalWhere = {
      pdfDocumentId: input.pdfDocumentId, profileId: input.profileId, profileVersion: input.profileVersion,
      extractorId: input.extractorId, extractorVersion: input.extractorVersion,
      sourceChecksumSha256: input.sourceChecksumSha256,
    } as const;
    const priorRuns = await this.prisma.documentExtractionRun.findMany({ where: logicalWhere, orderBy: { attempt: 'desc' }, take: 1 });
    const existing = priorRuns[0];
    if (existing?.status === 'COMPLETED') return { extractionRunId: existing.id, reused: true };
    if (existing?.status === 'PROCESSING') {
      throw new DocumentVisualAssetError(existing.status === 'PROCESSING' ? 'RUN_IN_PROGRESS' : 'PERSISTENCE_FAILED');
    }
    const attempt = (existing?.attempt ?? 0) + 1;
    const runId = `run-${randomUUID()}`;
    let run;
    try {
      run = await this.prisma.documentExtractionRun.create({ data: {
        id: runId, ...logicalWhere, attempt, status: 'PROCESSING', pageCount: input.pageCount,
      } });
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'P2002') {
        throw new DocumentVisualAssetError('RUN_IN_PROGRESS');
      }
      throw error;
    }
    const bucket = this.storage.getDefaultBucket();
    const attempted: string[] = [];
    const objectKeys = new Map<string, string>();
    const persistedIdByCaptureId = new Map(input.assets.map(({ asset }) => [
      asset.id,
      `asset-${createHash('sha256').update(`${run.id}:${asset.id}`).digest('hex').slice(0, 32)}`,
    ]));
    const persistedAssets = input.assets.map(({ asset, bytes }) => ({
      asset: { ...asset, id: persistedIdByCaptureId.get(asset.id)! }, bytes,
    }));
    const persistedResult = input.result
      ? remapResultAssetIds(input.result, persistedIdByCaptureId)
      : undefined;
    const persistedContexts = remapSharedContextAssetIds(input.contexts, persistedIdByCaptureId);
    try {
      if (persistedResult) {
        const remappedValidation = validateDocumentExtractionResult(persistedResult, {
          expectedSourceDocumentId: input.pdfDocumentId,
          expectedExtractorId: input.extractorId,
          expectedExtractorVersion: input.extractorVersion,
        });
        if (!remappedValidation.success ||
            remappedValidation.data.layout.checksumSha256.toLowerCase() !== input.sourceChecksumSha256.toLowerCase()) {
          throw new DocumentVisualAssetError('INVALID_INPUT');
        }
      }
      for (const { asset, bytes } of persistedAssets) {
        input.signal?.throwIfAborted();
        const key = `documents/${safeSegment(input.pdfDocumentId)}/visual/${run.id}/${safeSegment(input.processingVersion)}/${safeSegment(asset.id)}.png`;
        attempted.push(key);
        await this.storage.putPrivateObject({ bucket, objectKey: key, buffer: bytes, mimeType: asset.mimeType, sizeBytes: bytes.length });
        objectKeys.set(asset.id, key);
      }
      input.signal?.throwIfAborted();
      const issueCount = Math.max(input.issueCount ?? 0, input.result ? 0 : 1);
      await this.prisma.$transaction(async tx => {
        const contextIds = new Map<string, string | null>();
        for (const context of persistedContexts) {
          for (const source of context.sources) {
            if (source.sourceDocumentId !== input.pdfDocumentId || source.pageNumber > input.pageCount || !validBox(source.boundingBox)) continue;
            if (!layoutRegions.has(`${source.pageNumber}:${source.regionId}`)) continue;
            const contextId = `${safeSegment(run.id)}-${safeSegment(context.id)}-${source.pageNumber}-${safeSegment(source.regionId)}`;
            const sourceKey = `${source.pageNumber}:${source.regionId}`;
            contextIds.set(sourceKey, contextIds.has(sourceKey) ? null : contextId);
            await tx.documentVisualContext.upsert({
              where: { extractionRunId_sourceDocumentId_pageNumber_regionId: {
                extractionRunId: run.id, sourceDocumentId: source.sourceDocumentId,
                pageNumber: source.pageNumber, regionId: source.regionId,
              } },
              create: { id: contextId,
                extractionRunId: run.id, sourceDocumentId: source.sourceDocumentId, pageNumber: source.pageNumber,
                regionId: source.regionId, boundingBoxX: source.boundingBox.x, boundingBoxY: source.boundingBox.y,
                boundingBoxWidth: source.boundingBox.width, boundingBoxHeight: source.boundingBox.height,
                title: context.title, content: context.content as unknown as Prisma.InputJsonValue,
                sources: context.sources as unknown as Prisma.InputJsonValue, processingVersion: input.processingVersion },
              update: { title: context.title, content: context.content as unknown as Prisma.InputJsonValue,
                sources: context.sources as unknown as Prisma.InputJsonValue, processingVersion: input.processingVersion },
            });
          }
        }
        for (const { asset } of persistedAssets) {
          await tx.documentVisualAsset.create({ data: {
            id: asset.id, extractionRunId: run.id, pdfDocumentId: input.pdfDocumentId,
            contextId: contextIds.get(`${asset.source.pageNumber}:${asset.source.regionId}`) ?? null,
            sourceDocumentId: asset.source.sourceDocumentId, pageNumber: asset.source.pageNumber,
            regionId: asset.source.regionId, boundingBoxX: asset.source.boundingBox.x,
            boundingBoxY: asset.source.boundingBox.y, boundingBoxWidth: asset.source.boundingBox.width,
            boundingBoxHeight: asset.source.boundingBox.height, type: asset.type,
            sourceToAssetTransform: asset.sourceToAssetTransform
              ? asset.sourceToAssetTransform as unknown as Prisma.InputJsonValue : Prisma.DbNull,
            extractionMethod: asset.extractionMethod, mimeType: asset.mimeType, width: asset.width,
            height: asset.height, sizeBytes: asset.sizeBytes, checksumSha256: asset.checksumSha256,
            processingVersion: input.processingVersion, storageBucket: bucket, objectKey: objectKeys.get(asset.id)!,
            caption: asset.caption, textRepresentation: asset.textRepresentation,
          } });
        }
        await tx.documentExtractionRun.update({ where: { id: run.id }, data: {
          status: issueCount ? 'PARTIAL' : 'COMPLETED', completedAt: new Date(), issueCount,
          ...(persistedResult ? { result: persistedResult as unknown as Prisma.InputJsonValue } : {}),
        } });
      });
      return { extractionRunId: run.id, reused: false };
    } catch {
      const cancelled = input.signal?.aborted === true;
      let orphanedObjectCount = 0;
      for (const key of attempted.reverse()) {
        try { await this.storage.deletePrivateObject(key, bucket); }
        catch { orphanedObjectCount++; }
      }
      await this.prisma.documentExtractionRun.update({ where: { id: run.id }, data: {
        status: cancelled ? 'CANCELLED' : 'FAILED', completedAt: new Date(), issueCount: cancelled ? 0 : 1,
        result: { orphanedObjectCount },
      } }).catch(() => undefined);
      throw new DocumentVisualAssetError(cancelled ? 'CANCELLED' : 'PERSISTENCE_FAILED', orphanedObjectCount);
    }
  }

  async getAsset(assetId: string): Promise<{ metadata: DocumentVisualAsset; bytes: Buffer }> {
    const row = await this.prisma.documentVisualAsset.findUnique({ where: { id: assetId } });
    if (!row) throw new DocumentVisualAssetError('ASSET_NOT_FOUND');
    const metadataResult = documentVisualAssetSchema.safeParse({
      id: row.id, source: { sourceDocumentId: row.sourceDocumentId, pageNumber: row.pageNumber,
        regionId: row.regionId, boundingBox: { x: row.boundingBoxX, y: row.boundingBoxY,
          width: row.boundingBoxWidth, height: row.boundingBoxHeight } },
      ...(Array.isArray(row.sourceToAssetTransform) && row.sourceToAssetTransform.length === 6
        ? { sourceToAssetTransform: row.sourceToAssetTransform as unknown as DocumentVisualAsset['sourceToAssetTransform'] }
        : {}),
      type: row.type, extractionMethod: row.extractionMethod, mimeType: row.mimeType, width: row.width,
      height: row.height, sizeBytes: row.sizeBytes, checksumSha256: row.checksumSha256,
      caption: row.caption, textRepresentation: row.textRepresentation,
    });
    if (!metadataResult.success) throw new DocumentVisualAssetError('INVALID_INPUT');
    const bytes = await this.storage.getPrivateObjectBuffer(row.objectKey, row.storageBucket);
    if (bytes.length !== row.sizeBytes || createHash('sha256').update(bytes).digest('hex') !== row.checksumSha256) {
      throw new DocumentVisualAssetError('CHECKSUM_MISMATCH');
    }
    return { metadata: metadataResult.data, bytes };
  }
}
