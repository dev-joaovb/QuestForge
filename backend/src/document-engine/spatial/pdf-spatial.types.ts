import type {
  DocumentAffineTransform,
  DocumentDimensions,
  DocumentRotation,
} from '../contracts/index.ts';
import type { DocumentVisualAsset } from '../contracts/index.ts';

export interface PdfUserSpace {
  readonly unit: 'PDF_USER_UNIT';
  /** Região visível exposta por PDFPageProxy.view, no espaço original do PDF. */
  readonly bounds: readonly [xMin: number, yMin: number, xMax: number, yMax: number];
  readonly width: number;
  readonly height: number;
  /** Tamanho de uma unidade de usuário em pontos físicos (1/72 de polegada). */
  readonly userUnit: number;
}

export interface PdfViewportSnapshot {
  readonly unit: 'PDFJS_VIEWPORT_UNIT';
  readonly scale: 1;
  readonly width: number;
  readonly height: number;
  /** Matriz do PDF.js da página original para o viewport, com a rotação da página. */
  readonly transform: DocumentAffineTransform;
}

export interface PdfSpatialTextItem {
  readonly pageNumber: number;
  /** Índice de origem a partir de zero, incluindo posições de marcadores não textuais. */
  readonly sourceIndex: number;
  readonly text: string;
  readonly source?: 'PDF_TEXT' | 'OCR';
  readonly confidence?: number | null;
  readonly direction: 'ltr' | 'rtl' | 'ttb';
  readonly hasEOL: boolean;
  readonly fontName: string;
  /** Matriz de texto do PDF.js antes da aplicação do viewport. */
  readonly transform: DocumentAffineTransform;
  /** Translação da matriz de texto no espaço original da página. */
  readonly origin: readonly [x: number, y: number];
  /** Métricas de avanço/extensão do PDF.js, preservadas na unidade original da API. */
  readonly width: number;
  readonly height: number;
}

export interface PdfSpatialFontStyle {
  readonly fontName: string;
  readonly fontFamily: string;
  readonly vertical: boolean;
  /** Métricas de fonte expostas pelo PDF.js. Ausência é representada por null. */
  readonly ascent: number | null;
  readonly descent: number | null;
}

export interface PdfSpatialPage {
  /** Número da página no PDF, a partir de um. */
  readonly pageNumber: number;
  /** Rotação declarada conforme interpretada pela API pública do PDF.js. */
  readonly rotation: DocumentRotation;
  readonly userSpace: PdfUserSpace;
  /** Extensão visível em pontos físicos antes da rotação, derivada de UserUnit. */
  readonly physicalDimensions: DocumentDimensions & { readonly unit: 'PDF_POINT' };
  readonly viewport: PdfViewportSnapshot;
  /** Sequência original do PDF.js, anterior à ordenação de leitura. */
  readonly textItems: readonly PdfSpatialTextItem[];
  readonly fontStyles: readonly PdfSpatialFontStyle[];
  readonly visualAssets?: readonly DocumentVisualAsset[];
  /** Falhas focais de observabilidade visual; não invalidam a captura textual da página. */
  readonly visualCaptureIssues?: readonly ('RENDER_UNAVAILABLE' | 'RENDER_FAILED' | 'VISUAL_LIMIT')[];
}

export interface PdfSpatialDocument {
  readonly pageCount: number;
  readonly pages: readonly PdfSpatialPage[];
}

export interface PdfSpatialCaptureOptions {
  readonly maxBytes?: number;
  readonly maxPages?: number;
  readonly timeoutMs?: number;
  readonly maxRecords?: number;
  readonly maxTextCharacters?: number;
  /** Sinal operacional interno, fornecido pelo chamador. */
  readonly signal?: AbortSignal;
}

const errorMessages = {
  INVALID_OPTIONS: 'As opções de captura espacial do PDF são inválidas.',
  INVALID_PDF: 'O PDF está vazio, inacessível ou possui estrutura inválida.',
  FILE_SIZE_LIMIT: 'O PDF excede o limite de bytes para captura espacial.',
  INVALID_PAGE_COUNT: 'O PDF não possui uma quantidade válida de páginas.',
  PAGE_LIMIT: 'O PDF excede o limite de páginas para captura espacial.',
  INVALID_PAGE_GEOMETRY: 'A página possui dados geométricos incompatíveis.',
  INVALID_TEXT_CONTENT: 'A página possui metadados textuais incompatíveis.',
  RECORD_LIMIT: 'O PDF excede o limite de registros espaciais.',
  TEXT_LIMIT: 'O PDF excede o limite de caracteres da captura espacial.',
  CANCELLED: 'A captura espacial do PDF foi cancelada.',
  TIMEOUT: 'A captura espacial do PDF excedeu o tempo limite.',
  PDF_READ_FAILED: 'Falha ao ler o PDF para captura espacial.',
  PDF_CLEANUP_FAILED: 'Falha ao liberar os recursos do PDF.',
} as const;

export type PdfSpatialCaptureErrorCode = keyof typeof errorMessages;

export class PdfSpatialCaptureError extends Error {
  constructor(readonly code: PdfSpatialCaptureErrorCode) {
    super(errorMessages[code]);
    this.name = 'PdfSpatialCaptureError';
  }
}
