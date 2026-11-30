import type {
  QuestionCandidateSegment, QuestionLineUnit, QuestionSegmentationPage, QuestionSegmentEnd, QuestionTextRange,
} from './question-segmentation.types.ts';

export interface AlternativeMarkerContext {
  /** Apenas o texto elegível. Os intervalos retornados usam offsets absolutos de line.text. */
  readonly text: string;
  readonly range: QuestionTextRange;
  readonly pageNumber: number;
  readonly unitIndex: number;
  readonly bandIndex: number;
  readonly columnIndex: number | null;
  readonly direction: 'ltr' | 'rtl';
  readonly viewportAngle: number;
  readonly left: number | null;
  readonly orderEvidence: QuestionLineUnit['entry']['evidence'];
}

export interface AlternativeMarkerMatch {
  readonly range: QuestionTextRange;
  readonly labelRange: QuestionTextRange;
  readonly format: 'PARENTHESIZED' | 'CLOSING_PAREN' | 'PERIOD' | 'DASH' | 'CUSTOM';
}

export type AlternativeRecognition =
  | { readonly kind: 'NONE' | 'AMBIGUOUS' | 'SATURATED' }
  | {
      readonly kind: 'CANDIDATE' | 'CONFIRMED';
      readonly evidence: 'LINE_LABEL' | 'COMPACT_SCALARS' | 'CUSTOM';
      /** Em ordem textual, sem sobreposição. O primeiro marcador começa após apenas espaços. */
      readonly markers: readonly AlternativeMarkerMatch[];
    };

/** Estratégia interna, síncrona e determinística. CONFIRMED expressa uma regra própria do chamador. */
export type AlternativeMarkerRecognizer = (context: AlternativeMarkerContext) => AlternativeRecognition;

export interface AlternativeTextPiece {
  readonly unit: QuestionLineUnit;
  readonly unitIndex: number;
  /** Intervalo semiaberto em unidades UTF-16 da linha reconstruída. */
  readonly range: QuestionTextRange;
  /** A quebra inserida pelo reconstrutor pertence somente ao último fragmento da unidade. */
  readonly lineBreakAfter: boolean;
}

export interface AlternativeMarker {
  /** Propriedade textual efetiva do marcador. labelRange é apenas uma referência auxiliar. */
  readonly text: AlternativeTextPiece;
  readonly original: string;
  readonly originalLabel: string;
  readonly labelRange: QuestionTextRange;
  readonly identity: string;
  readonly kind: 'ALPHABETIC' | 'NUMERIC';
  readonly format: AlternativeMarkerMatch['format'];
  readonly evidence: 'ALIGNED_LABELS' | 'CHOICE_PROMPT' | 'COMPACT_SCALARS' | 'CUSTOM';
}

export interface AlternativeCandidate {
  /** Posição observada, iniciada em zero e independente do valor do rótulo. */
  readonly position: number;
  readonly marker: AlternativeMarker;
  readonly body: readonly AlternativeTextPiece[];
  readonly hasBody: boolean;
  readonly status: 'DELIMITED' | 'INCOMPLETE' | 'AMBIGUOUS';
  readonly end:
    | { readonly reason: 'NEXT_MARKER'; readonly continuation: 'NONE' }
    | { readonly reason: 'AMBIGUOUS_BOUNDARY'; readonly continuation: 'UNDETERMINED' }
    | { readonly reason: 'SEGMENT_END'; readonly continuation: QuestionSegmentEnd['continuation'] };
}

export interface AlternativeDiagnostic {
  readonly code: 'INSUFFICIENT_EVIDENCE' | 'AMBIGUOUS_MARKERS' | 'INVALID_RECOGNITION' |
    'MARKER_LIMIT' | 'DUPLICATE_LABEL' | 'OUT_OF_ORDER' | 'SEQUENCE_GAP' | 'MIXED_FORMAT' | 'EMPTY_BODY';
  readonly unitIndex: number;
  readonly offset: number;
}

export interface AlternativeReconstruction {
  /** Referência auxiliar à identidade, evidências e motivos de suspensão da PR 03.1. */
  readonly source: QuestionCandidateSegment;
  /** Propriedade estrutural do marcador da questão, fora dos intervalos elegíveis ao reconhecimento. */
  readonly questionMarker: AlternativeTextPiece;
  readonly stem: {
    readonly status: 'IDENTIFIED' | 'INCOMPLETE' | 'AMBIGUOUS';
    readonly pieces: readonly AlternativeTextPiece[];
  };
  readonly alternatives: readonly AlternativeCandidate[];
  readonly ambiguous: readonly {
    readonly text: AlternativeTextPiece;
    readonly reason: 'INSUFFICIENT_EVIDENCE' | 'AMBIGUOUS_MARKERS' | 'INVALID_RECOGNITION' | 'MARKER_LIMIT';
  }[];
  readonly unassociated: readonly {
    readonly text: AlternativeTextPiece;
    readonly reason: 'BEFORE_QUESTION_MARKER' | 'AFTER_AMBIGUITY';
  }[];
  readonly diagnostics: readonly AlternativeDiagnostic[];
  readonly omittedDiagnosticCount: number;
}

export interface AlternativeReconstructionPage {
  /** Referência auxiliar aos diagnósticos e registros espaciais e de segmentação, sem associá-los. */
  readonly source: QuestionSegmentationPage;
  readonly segments: readonly AlternativeReconstruction[];
  readonly omittedDiagnosticCount: number;
}

const messages = {
  INVALID_SEGMENT: 'O segmento contém referências ou intervalos inconsistentes.',
  LIMIT_EXCEEDED: 'O segmento excede os limites defensivos da reconstrução de alternativas.',
} as const;

export class AlternativeReconstructionError extends Error {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code]);
    this.name = 'AlternativeReconstructionError';
  }
}
