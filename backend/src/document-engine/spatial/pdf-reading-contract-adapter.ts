import type { DocumentLayout, DocumentPage, DocumentRegion, DocumentTextBlock, DocumentVisualAsset } from '../contracts/index.ts';
import { validateDocumentLayout } from '../validators/index.ts';
import { DOCUMENT_VALIDATION_LIMITS as LIMITS } from '../validators/document-validation-limits.ts';
import type { PdfReadingPage } from './pdf-reading-layout.types.ts';

export interface PdfReadingLayoutInput {
  readonly sourceDocumentId: string;
  readonly checksumSha256: string;
  readonly pages: readonly {
    readonly reading: PdfReadingPage;
    /** Decisão externa à análise geométrica. */
    readonly requiresOcr: boolean;
    readonly visualAssets?: readonly DocumentVisualAsset[];
  }[];
  /** Emits a validated projection of resolved blocks while retaining unresolved source in the internal evidence. */
  readonly allowPartial?: boolean;
  /** Emits source regions when a specialized extractor needs stable text anchors. */
  readonly includeTextRegions?: boolean;
}

export type PdfReadingLayoutAdaptation =
  | { readonly status: 'ADAPTED'; readonly layout: DocumentLayout; readonly source: PdfReadingLayoutInput; readonly partial?: true }
  | {
      readonly status: 'UNREPRESENTABLE';
      readonly reason: 'UNRESOLVED_CONTENT' | 'CONTRACT_LIMIT' | 'INVALID_CONTRACT';
      readonly pageNumber?: number;
      readonly source: PdfReadingLayoutInput;
    };

/** Adaptação integral. O resultado intermediário conserva faixas locais e proveniência. */
export function adaptPdfReadingLayout(input: PdfReadingLayoutInput): PdfReadingLayoutAdaptation {
  if (input.pages.length > LIMITS.MAX_PAGES) {
    return { status: 'UNREPRESENTABLE', reason: 'CONTRACT_LIMIT', source: input };
  }
  const pages: DocumentPage[] = [];
  let blockNodes = 0;
  let textLength = 0;
  let partial = false;
  for (const { reading, requiresOcr, visualAssets = [] } of input.pages) {
    const { pageNumber, columnCount, source } = reading;
    // Cada bloco gera no mínimo 13 nós, contando a caixa e suas propriedades.
    blockNodes += 13 * source.blocks.length;
    if (source.blocks.length > LIMITS.MAX_TEXT_BLOCKS_PER_PAGE || blockNodes > LIMITS.MAX_AGGREGATE_NODES) {
      return { status: 'UNREPRESENTABLE', reason: 'CONTRACT_LIMIT', pageNumber, source: input };
    }
    const hasUnresolved = reading.kind === 'AMBIGUOUS' || reading.unresolved.length > 0 ||
      source.unassigned.some(entry => entry.item.source.text.length > 0);
    if (hasUnresolved && !input.allowPartial) {
      return { status: 'UNREPRESENTABLE', reason: 'UNRESOLVED_CONTENT', pageNumber, source: input };
    }
    partial ||= hasUnresolved;
    const remaining = new Set(source.blocks);
    const textBlocks: DocumentTextBlock[] = [];
    for (const { block, columnIndex } of reading.readingOrder) {
      const boundingBox = block.geometry.visibleBounds;
      if (!boundingBox || !remaining.delete(block)) {
        return { status: 'UNREPRESENTABLE', reason: 'UNRESOLVED_CONTENT', pageNumber, source: input };
      }
      textLength += block.text.length;
      if (block.text.length > LIMITS.MAX_TEXT_LENGTH || textLength > LIMITS.MAX_AGGREGATE_TEXT_CHARS) {
        return { status: 'UNREPRESENTABLE', reason: 'CONTRACT_LIMIT', pageNumber, source: input };
      }
      const sourceItems = block.lines.flatMap(line => line.items.map(item => item.source));
      const isOcr = sourceItems.length > 0 && sourceItems.every(item => item.source === 'OCR');
      const confidenceValues = isOcr ? sourceItems.map(item => item.confidence).filter((value): value is number =>
        typeof value === 'number' && Number.isFinite(value)) : [];
      textBlocks.push({
        id: block.id, pageNumber: block.pageNumber, boundingBox, text: block.text,
        source: isOcr ? 'OCR' : 'PDF_TEXT', readingOrder: textBlocks.length, columnIndex: columnCount === null ? null : columnIndex,
        confidence: confidenceValues.length ? confidenceValues.reduce((sum, value) => sum + value, 0) / confidenceValues.length : null,
      });
    }
    if (remaining.size > 0 && !input.allowPartial) {
      return { status: 'UNREPRESENTABLE', reason: 'UNRESOLVED_CONTENT', pageNumber, source: input };
    }
    const textRegions: DocumentRegion[] = textBlocks.map((block, index) => ({
      id: `text:${block.id}`, pageNumber, type: 'UNKNOWN', boundingBox: block.boundingBox,
      readingOrder: index, columnIndex: block.columnIndex, textBlockIds: [block.id], visualAssetIds: [],
    }));
    const regions: DocumentRegion[] = [...(input.includeTextRegions ? textRegions : []), ...visualAssets.map((asset, index) => ({
      id: asset.source.regionId, pageNumber, type: asset.type === 'COMIC' ? 'CARTOON' : asset.type,
      boundingBox: asset.source.boundingBox, readingOrder: textBlocks.length + index,
      columnIndex: null, textBlockIds: [], visualAssetIds: [asset.id],
    }))];
    pages.push({
      pageNumber, geometry: source.source.geometry, classification: 'UNKNOWN', requiresOcr,
      columnCount, textBlocks, regions,
    });
  }
  const validation = validateDocumentLayout({
    sourceDocumentId: input.sourceDocumentId, checksumSha256: input.checksumSha256,
    pageCount: pages.length, classification: 'UNKNOWN', pages,
  });
  if (!validation.success) {
    const reason = validation.errors.some(issue => issue.code === 'LIMIT_EXCEEDED') ? 'CONTRACT_LIMIT' : 'INVALID_CONTRACT';
    return { status: 'UNREPRESENTABLE', reason, source: input };
  }
  return { status: 'ADAPTED', layout: validation.data, source: input, ...(partial ? { partial: true as const } : {}) };
}
