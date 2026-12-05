import type { BoundingBox } from '../contracts/index.ts';
import type { NormalizedPdfSpatialPage, NormalizedPdfTextItem, UnclippedSpatialBounds } from './pdf-spatial-normalization.types.ts';

export type UnassignedPdfTextReason =
  | 'UNATTACHED_EOL'
  | 'EMPTY_WITHOUT_GEOMETRY'
  | 'WHITESPACE_WITHOUT_GEOMETRY'
  | 'UNATTACHED_WHITESPACE'
  | 'GEOMETRY_UNAVAILABLE'
  | 'DEGENERATE_GEOMETRY'
  | 'VERTICAL_GEOMETRY'
  | 'OUTSIDE_PAGE'
  | 'TOUCHING_PAGE';

export type PdfTextReconstructionDiagnosticCode = UnassignedPdfTextReason
  | 'BASELINE_ONLY'
  | 'PARTIALLY_VISIBLE'
  | 'AMBIGUOUS_SPACING'
  | 'WHITESPACE_CANDIDATE_LIMIT'
  | 'MIXED_DIRECTION'
  | 'OVERLAPPING_ITEMS'
  | 'EOL_CONFLICT'
  | 'BASELINE_DRIFT'
  | 'AMBIGUOUS_LINE'
  | 'LINE_CANDIDATE_LIMIT'
  | 'AMBIGUOUS_BLOCK'
  | 'BLOCK_CANDIDATE_LIMIT';

export interface PdfTextReconstructionDiagnostic {
  readonly code: PdfTextReconstructionDiagnosticCode;
  readonly sourceIndex: number;
  readonly lineId?: string;
}

export interface ReconstructedPdfTextGeometry {
  /** Disponibilidade de caixas aproximadas para os elementos do agrupamento. */
  readonly availability: 'COMPLETE' | 'PARTIAL' | 'UNAVAILABLE';
  readonly originalBounds: UnclippedSpatialBounds | null;
  readonly visibleBounds: BoundingBox | null;
}

export interface PdfTextSeparator {
  readonly beforeSourceIndex: number;
  readonly kind: 'INFERRED_SPACE' | 'CONTIGUOUS' | 'EXPLICIT_WHITESPACE' | 'AMBIGUOUS';
  /** Somente o caractere inserido durante a reconstrução. */
  readonly text: '' | ' ';
}

export interface ReconstructedPdfTextLine {
  readonly id: string;
  readonly pageNumber: number;
  readonly direction: 'ltr' | 'rtl';
  readonly viewportAngle: number;
  /** O início desta linha pode ser o sufixo de uma junção espacial inconclusiva. */
  readonly association?: 'INCONCLUSIVE_CORRIDOR';
  /** Ordem local dos fragmentos usados na composição da linha. */
  readonly items: readonly NormalizedPdfTextItem[];
  readonly separators: readonly PdfTextSeparator[];
  readonly text: string;
  readonly geometry: ReconstructedPdfTextGeometry;
}

export interface ReconstructedPdfTextBlock {
  readonly id: string;
  readonly pageNumber: number;
  readonly viewportAngle: number;
  readonly direction: ReconstructedPdfTextLine['direction'];
  /** Sequência geométrica local, sem atribuir ordem de leitura à página. */
  readonly lines: readonly ReconstructedPdfTextLine[];
  /** Texto das linhas separado por quebras inseridas pela reconstrução. */
  readonly text: string;
  readonly geometry: ReconstructedPdfTextGeometry;
}

export interface RepresentedPdfTextItem {
  /** A ocorrência original e seu representante pertencem à mesma página normalizada. */
  readonly item: NormalizedPdfTextItem;
  /** Item materializado em uma linha. A ocorrência representada não contribui texto adicional. */
  readonly representative: NormalizedPdfTextItem;
}

export interface ReconstructedPdfTextPage {
  readonly source: NormalizedPdfSpatialPage;
  readonly pageNumber: number;
  /** Listagem por identidade de origem. */
  readonly lines: readonly ReconstructedPdfTextLine[];
  readonly blocks: readonly ReconstructedPdfTextBlock[];
  /** Terceira população da página, disjunta dos itens de linha e de unassigned. Ausente ou vazia quando não há consolidação. */
  readonly represented?: readonly RepresentedPdfTextItem[];
  readonly unassigned: readonly { readonly item: NormalizedPdfTextItem; readonly reason: UnassignedPdfTextReason }[];
  readonly diagnostics: readonly PdfTextReconstructionDiagnostic[];
  readonly omittedDiagnosticCount: number;
}

const messages = {
  INVALID_PAGE: 'A página normalizada é incompatível com a reconstrução textual.',
  INVALID_ITEM: 'A identidade ou a estrutura textual de um item é inválida.',
  LIMIT_EXCEEDED: 'A página excede os limites defensivos da reconstrução textual.',
} as const;

export class PdfTextReconstructionError extends Error {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code]);
    this.name = 'PdfTextReconstructionError';
  }
}
