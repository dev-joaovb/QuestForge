import type { ReconstructedPdfTextBlock, ReconstructedPdfTextPage } from './pdf-text-reconstruction.types.ts';

export type PdfReadingIssue =
  | 'GEOMETRY_UNAVAILABLE'
  | 'DEGENERATE_GEOMETRY'
  | 'OUTSIDE_PAGE'
  | 'UNSUPPORTED_ORIENTATION'
  | 'PARTIAL_GEOMETRY'
  | 'PARTIALLY_VISIBLE'
  | 'INSUFFICIENT_COLUMN_EVIDENCE'
  | 'UNCLEAR_ALIGNMENT'
  | 'OVERLAPPING_BLOCKS'
  | 'MIXED_DIRECTION'
  | 'GUTTER_CROSSING'
  | 'ANALYSIS_LIMIT'
  | 'UPSTREAM_UNASSIGNED';

export interface PdfReadingDiagnostic {
  readonly code: PdfReadingIssue;
  readonly blockId?: string;
  readonly bandIndex?: number;
}

export interface PdfReadingColumn {
  /** Índice físico local, da esquerda para a direita mesmo em regiões RTL. */
  readonly index: number;
  readonly minX: number;
  readonly maxX: number;
}

export interface PdfReadingBand {
  readonly index: number;
  readonly kind: 'SINGLE_COLUMN' | 'MULTIPLE_COLUMNS' | 'SPANNING' | 'AMBIGUOUS';
  readonly minY: number;
  readonly maxY: number;
  readonly direction: 'ltr' | 'rtl' | 'MIXED';
  readonly columns: readonly PdfReadingColumn[];
  /** A sequência prova ordem interna em cada pista recuperada. As transições entre pistas e faixas ficam suspensas. */
  readonly localOnly?: true;
}

export interface OrderedPdfReadingBlock {
  readonly block: ReconstructedPdfTextBlock;
  readonly bandIndex: number;
  /** Índice local à faixa. Blocos que atravessam colunas ficam sem índice. */
  readonly columnIndex: number | null;
  readonly evidence: 'GEOMETRIC' | 'HEURISTIC';
}

export interface UnresolvedPdfReadingBlock {
  readonly block: ReconstructedPdfTextBlock;
  readonly bandIndex: number | null;
  readonly reason: PdfReadingIssue;
}

export interface PdfReadingPage {
  /** Preserva linhas, itens, diagnósticos de reconstrução e registros sem associação. */
  readonly source: ReconstructedPdfTextPage;
  readonly pageNumber: number;
  readonly kind: 'EMPTY' | 'SINGLE_COLUMN' | 'MULTIPLE_COLUMNS' | 'MIXED' | 'AMBIGUOUS';
  /** Preenchido somente quando o mapa de colunas é uniforme em toda a página. */
  readonly columnCount: number | null;
  /** Sequência dos blocos resolvidos. Cada bloco aparece uma vez nesta lista ou em unresolved. */
  readonly readingOrder: readonly OrderedPdfReadingBlock[];
  /** Listagem técnica por ID, sem informação de ordem de leitura. */
  readonly unresolved: readonly UnresolvedPdfReadingBlock[];
  readonly bands: readonly PdfReadingBand[];
  readonly diagnostics: readonly PdfReadingDiagnostic[];
  readonly omittedDiagnosticCount: number;
}

const messages = {
  INVALID_PAGE: 'A página reconstruída é incompatível com a análise de leitura.',
  INVALID_BLOCK: 'A identidade ou o conteúdo de um bloco é inválido.',
  LIMIT_EXCEEDED: 'A página excede os limites defensivos da análise de leitura.',
} as const;

export class PdfReadingLayoutError extends Error {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code]);
    this.name = 'PdfReadingLayoutError';
  }
}
