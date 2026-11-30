import type { BoundingBox, DocumentAffineTransform, DocumentPageGeometry } from '../contracts/index.ts';
import type { PdfSpatialFontStyle, PdfSpatialPage, PdfSpatialTextItem } from './pdf-spatial.types.ts';

/** Coordenadas normalizadas com eixo Y crescente para baixo. Podem ficar fora de [0, 1]. */
export interface SpatialPoint {
  readonly x: number;
  readonly y: number;
}

export type SpatialQuadrilateral = readonly [SpatialPoint, SpatialPoint, SpatialPoint, SpatialPoint];

export interface UnclippedSpatialBounds {
  readonly minX: number;
  readonly minY: number;
  readonly maxX: number;
  readonly maxY: number;
}

export type NormalizedPdfTextBounds =
  | {
      readonly kind: 'APPROXIMATE';
      readonly vertices: SpatialQuadrilateral;
      readonly unclippedBounds: UnclippedSpatialBounds;
      readonly visibleBounds: BoundingBox | null;
      readonly visibility: 'INSIDE' | 'PARTIAL' | 'OUTSIDE' | 'TOUCHING';
      /** A classificação tolerou apenas excedentes de até GEOMETRY_EPSILON. */
      readonly withinBoundaryTolerance: boolean;
    }
  | { readonly kind: 'DEGENERATE' }
  | {
      readonly kind: 'UNAVAILABLE';
      readonly reason: 'FONT_METRICS' | 'VERTICAL_METRICS';
    };

export interface NormalizedPdfTextItem {
  readonly source: PdfSpatialTextItem;
  readonly fontStyle: PdfSpatialFontStyle | null;
  readonly position: SpatialPoint;
  /** Estimativa do segmento de avanço horizontal na linha de base. */
  readonly baseline: { readonly start: SpatialPoint; readonly end: SpatialPoint } | null;
  readonly orientation: {
    /** Ângulo em radianos nos eixos do viewport, antes da escala não uniforme para [0, 1]. */
    readonly viewportAngle: number;
  } | null;
  readonly bounds: NormalizedPdfTextBounds;
}

export interface NormalizedPdfSpatialPage {
  readonly source: PdfSpatialPage;
  /** A matriz do contrato recebe coordenadas físicas em pontos, na origem do PDF. */
  readonly geometry: DocumentPageGeometry;
  /** Matriz que recebe as coordenadas originais de page.view e TextItem.transform. */
  readonly pdfUserToNormalizedTransform: DocumentAffineTransform;
  readonly textItems: readonly NormalizedPdfTextItem[];
}

export interface NormalizedPdfSpatialDocument {
  readonly pageCount: number;
  readonly pages: readonly NormalizedPdfSpatialPage[];
}

const messages = {
  INVALID_DOCUMENT: 'O documento espacial possui estrutura incompatível.',
  INVALID_PAGE_GEOMETRY: 'A geometria da página não é compatível com o viewport.',
  INVALID_TEXT_GEOMETRY: 'O item ou o estilo textual possui geometria incompatível.',
  NUMERIC_GEOMETRY_ERROR: 'A operação afim excedeu a precisão numérica disponível.',
  LIMIT_EXCEEDED: 'O documento excede os limites de normalização espacial.',
} as const;

export type PdfSpatialNormalizationErrorCode = keyof typeof messages;

export class PdfSpatialNormalizationError extends Error {
  constructor(readonly code: PdfSpatialNormalizationErrorCode) {
    super(messages[code]);
    this.name = 'PdfSpatialNormalizationError';
  }
}
