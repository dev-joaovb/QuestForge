import type {
  OrderedPdfReadingBlock, PdfReadingPage, ReconstructedPdfTextLine, UnresolvedPdfReadingBlock,
} from '../spatial/index.ts';

/** Intervalo [start, end) em unidades UTF-16 de line.text. */
export interface QuestionTextRange {
  readonly start: number;
  readonly end: number;
}

export type QuestionMarkerEvidence =
  | 'EXPLICIT_LABEL'
  | 'NUMERIC_PATTERN'
  | 'EXPLICIT_END'
  | 'AMBIGUOUS_INLINE'
  | 'CUSTOM';

export type QuestionMarkerRecognition =
  | { readonly kind: 'NONE' }
  | {
      readonly kind: 'START' | 'END' | 'UNCERTAIN';
      readonly evidence: QuestionMarkerEvidence;
      readonly range: QuestionTextRange;
      readonly numberRange?: QuestionTextRange;
    };

export interface QuestionMarkerContext {
  readonly text: string;
  readonly pageNumber: number;
  readonly blockId: string;
  readonly lineId: string;
  readonly lineIndex: number;
  readonly bandIndex: number;
  readonly columnIndex: number | null;
  readonly orderEvidence: OrderedPdfReadingBlock['evidence'];
  readonly direction: ReconstructedPdfTextLine['direction'];
  readonly viewportAngle: number;
  readonly hasVisibleGeometry: boolean;
}

/**
 * Regra interna, síncrona e determinística, chamada uma vez por linha elegível.
 * START exige prefixo apenas em branco. END deve cobrir toda a parte não branca.
 */
export type QuestionMarkerRecognizer = (context: QuestionMarkerContext) => QuestionMarkerRecognition;

export interface QuestionLineUnit {
  readonly entry: OrderedPdfReadingBlock;
  readonly line: ReconstructedPdfTextLine;
  readonly lineIndex: number;
  readonly range: QuestionTextRange;
  /** A unidade possui a quebra reconstruída que vem após a linha, quando presente. */
  readonly lineBreakAfter: boolean;
}

export interface QuestionMarker {
  readonly unit: QuestionLineUnit;
  readonly range: QuestionTextRange;
  readonly evidence: QuestionMarkerEvidence;
  readonly originalNumber: string | null;
}

export type QuestionSegmentEnd =
  | { readonly reason: 'NEW_START' | 'EXPLICIT_END'; readonly boundary: QuestionMarker; readonly continuation: 'NONE' }
  | { readonly reason: 'PAGE_END'; readonly continuation: 'POSSIBLE' }
  | {
      readonly reason: 'SPATIAL_INTERRUPTION' | 'AMBIGUOUS_MARKER' | 'INVALID_RECOGNITION';
      readonly continuation: 'UNDETERMINED';
    };

export interface QuestionCandidateSegment {
  /** Identidade da linha inicial, independente da numeração encontrada no PDF. */
  readonly id: string;
  readonly pageNumber: number;
  readonly marker: QuestionMarker;
  readonly units: readonly QuestionLineUnit[];
  readonly end: QuestionSegmentEnd;
  readonly status: 'DELIMITED' | 'INCOMPLETE' | 'AMBIGUOUS';
  /** Presença de texto após o marcador. A completude da questão exige análise posterior. */
  readonly hasBody: boolean;
}

export type AmbiguousQuestionLineReason =
  | 'AMBIGUOUS_MARKER'
  | 'SPATIAL_INTERRUPTION'
  | 'AMBIGUOUS_ORDER'
  | 'INVALID_RECOGNITION'
  | 'AWAITING_RECOVERY';

export type AmbiguousQuestionContent =
  | { readonly kind: 'LINE'; readonly unit: QuestionLineUnit; readonly reason: AmbiguousQuestionLineReason; readonly marker?: QuestionMarker }
  | { readonly kind: 'UNRESOLVED_BLOCK'; readonly source: UnresolvedPdfReadingBlock };

export interface QuestionSegmentationDiagnostic {
  readonly code: AmbiguousQuestionLineReason | 'END_WITHOUT_OPEN_SEGMENT' | 'UNPOSITIONED_CONTENT';
  readonly blockId?: string;
  readonly lineId?: string;
}

export interface QuestionSegmentationPage {
  /** Preserva os diagnósticos de layout e de reconstrução nos respectivos níveis. */
  readonly source: PdfReadingPage;
  readonly pageNumber: number;
  readonly segments: readonly QuestionCandidateSegment[];
  readonly unassociated: readonly { readonly unit: QuestionLineUnit; readonly reason: 'OUTSIDE_SEGMENT' | 'END_MARKER' }[];
  readonly ambiguous: readonly AmbiguousQuestionContent[];
  readonly upstreamUnassigned: PdfReadingPage['source']['unassigned'];
  readonly diagnostics: readonly QuestionSegmentationDiagnostic[];
  readonly omittedDiagnosticCount: number;
}

const messages = {
  INVALID_PAGE: 'A página não contém uma partição consistente da ordem de leitura.',
  LIMIT_EXCEEDED: 'A página excede os limites defensivos da segmentação de questões.',
} as const;

export class QuestionSegmentationError extends Error {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code]);
    this.name = 'QuestionSegmentationError';
  }
}
