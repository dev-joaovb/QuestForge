import type { DocumentLayout, DocumentPage, DocumentTextBlock } from '../contracts/index.ts';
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
  }[];
}

export type PdfReadingLayoutAdaptation =
  | { readonly status: 'ADAPTED'; readonly layout: DocumentLayout; readonly source: PdfReadingLayoutInput }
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
  for (const { reading, requiresOcr } of input.pages) {
    const { pageNumber, columnCount, source } = reading;
    // Cada bloco gera no mínimo 13 nós, contando a caixa e suas propriedades.
    blockNodes += 13 * source.blocks.length;
    if (source.blocks.length > LIMITS.MAX_TEXT_BLOCKS_PER_PAGE || blockNodes > LIMITS.MAX_AGGREGATE_NODES) {
      return { status: 'UNREPRESENTABLE', reason: 'CONTRACT_LIMIT', pageNumber, source: input };
    }
    if (reading.kind === 'AMBIGUOUS' || reading.unresolved.length > 0 ||
        source.unassigned.some(entry => entry.item.source.text.length > 0)) {
      return { status: 'UNREPRESENTABLE', reason: 'UNRESOLVED_CONTENT', pageNumber, source: input };
    }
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
      textBlocks.push({
        id: block.id, pageNumber: block.pageNumber, boundingBox, text: block.text,
        source: 'PDF_TEXT', readingOrder: textBlocks.length, columnIndex: columnCount === null ? null : columnIndex,
        confidence: null,
      });
    }
    if (remaining.size > 0) {
      return { status: 'UNREPRESENTABLE', reason: 'UNRESOLVED_CONTENT', pageNumber, source: input };
    }
    pages.push({
      pageNumber, geometry: source.source.geometry, classification: 'UNKNOWN', requiresOcr,
      columnCount, textBlocks, regions: [],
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
  return { status: 'ADAPTED', layout: validation.data, source: input };
}
