import type { PdfSpatialPage } from '../spatial/pdf-spatial.types.ts';
import type { AlternativeMarkerMatch, AlternativeReconstruction, AlternativeReconstructionPage } from './alternative-reconstruction.types.ts';
import type { QuestionLineUnit, QuestionSegmentEnd, QuestionTextRange } from './question-segmentation.types.ts';

/** Os tipos espaciais não carregam identidade documental. O chamador deve fornecer a procedência real. */
export interface CrossPageInput {
  readonly documentId: string;
  readonly pages: readonly {
    readonly documentId: string;
    readonly source: AlternativeReconstructionPage;
  }[];
}

/**
 * Contexto do chamador, separado da entrada a validar e indexado pelo número da página.
 * Fluxos de captura fornecem as páginas originais. null autoriza uma página genuinamente legada.
 * A ausência do contexto conserva a chamada histórica e não comprova procedência de captura.
 */
export type CrossPageProvenance = ReadonlyMap<number, PdfSpatialPage | null>;

export interface CrossPageQuestionAnchor {
  readonly pageNumber: number;
  readonly segmentId: string;
}

export interface CrossPageAlternativeAnchor {
  readonly pageNumber: number;
  readonly lineId: string;
  readonly offset: number;
}

export type CrossPageOwner =
  | { readonly kind: 'UNASSOCIATED' | 'AMBIGUOUS' | 'PERIPHERAL' }
  | { readonly kind: 'QUESTION_MARKER' | 'STEM' | 'SEGMENT_AMBIGUOUS' | 'SEGMENT_UNASSOCIATED'; readonly question: CrossPageQuestionAnchor }
  | {
      readonly kind: 'ALTERNATIVE_MARKER' | 'ALTERNATIVE_BODY';
      readonly question: CrossPageQuestionAnchor;
      readonly alternative: CrossPageAlternativeAnchor;
      /** Referência auxiliar ao rótulo. Sua propriedade textual pertence ao intervalo do marcador. */
      readonly marker?: AlternativeMarkerMatch;
    };

export interface CrossPageTextPiece {
  readonly range: QuestionTextRange;
  readonly lineBreakAfter: boolean;
  readonly owner: CrossPageOwner;
}

export interface CrossPageLine {
  readonly unit: QuestionLineUnit;
  /** Intervalos absolutos em UTF-16. Esta é a visão efetiva da propriedade do texto resolvido. */
  readonly pieces: readonly CrossPageTextPiece[];
}

export interface CrossPagePage {
  /** Referência auxiliar aos resultados intrapágina e seus diagnósticos. */
  readonly source: AlternativeReconstructionPage;
  readonly lines: readonly CrossPageLine[];
  /** Propriedade efetiva do conteúdo sem posição determinada na ordem de leitura. */
  readonly unresolved: AlternativeReconstructionPage['source']['source']['unresolved'];
  readonly unassigned: AlternativeReconstructionPage['source']['upstreamUnassigned'];
}

export type CrossPageEvidence =
  | 'PAGE_GAP' | 'NO_OPEN_QUESTION' | 'EXPLICIT_END' | 'SUSPENDED' | 'ALTERNATIVE_SUSPENSION'
  | 'UNRELIABLE_ORDER' | 'EMPTY_PAGE' | 'NEW_QUESTION' | 'INDEPENDENT_SECTION'
  | 'AMBIGUOUS_PREFIX' | 'INCOMPATIBLE_LAYOUT' | 'COMPATIBLE_LAYOUT' | 'LAYOUT_CHANGED'
  | 'PAGE_EDGE_ALIGNMENT' | 'EXPLICIT_CONTINUATION' | 'SYNTACTIC_CONTINUATION' | 'EMPTY_ALTERNATIVE'
  | 'ALTERNATIVE_SEQUENCE' | 'CHOICE_PROMPT' | 'CONTRADICTORY_CUE' | 'INSUFFICIENT_EVIDENCE'
  | 'CUSTOM_EVIDENCE' | 'INVALID_STRATEGY';

export interface CrossPageStrategyContext {
  readonly fromPage: number;
  readonly toPage: number;
  readonly target: 'STEM' | 'ALTERNATIVE_BODY';
  /** Amostras de até 512 unidades UTF-16 de cada extremidade, sem dados de outras questões. */
  readonly previousText: string;
  readonly nextText: string;
  readonly evidence: readonly CrossPageEvidence[];
}

export type CrossPageContinuityStrategy =
  (context: CrossPageStrategyContext) => 'CONTINUE' | 'AMBIGUOUS' | 'REJECT';

export interface CrossPageBoundary {
  readonly fromPage: number;
  readonly toPage: number;
  readonly question: CrossPageQuestionAnchor | null;
  readonly decision: 'CONTINUED' | 'AMBIGUOUS' | 'REJECTED' | 'NOT_EVALUABLE';
  readonly evidence: readonly CrossPageEvidence[];
  readonly suspension?: QuestionSegmentEnd['reason'];
  /** Por que a associação parou dentro da página de destino, quando houve extensão parcial. */
  readonly prefixStop?: 'NEW_QUESTION' | 'EXPLICIT_END' | 'INDEPENDENT_SECTION' | 'AMBIGUOUS_PREFIX';
}

export interface CrossPageQuestion {
  readonly anchor: CrossPageQuestionAnchor;
  /** Referência auxiliar. Os intervalos efetivos ficam em pages. */
  readonly original: AlternativeReconstruction;
  readonly extensions: readonly { readonly pageNumber: number; readonly startLine: number; readonly endLine: number }[];
  readonly end: 'PAGE_END' | 'NEXT_QUESTION' | 'EXPLICIT_END' | 'INTERRUPTED';
  readonly continuation: QuestionSegmentEnd['continuation'];
  /** Última associação efetiva, independente dos corpos das alternativas intrapágina. */
  readonly tail: { readonly kind: 'STEM' } | {
    readonly kind: 'ALTERNATIVE_BODY';
    readonly alternative: CrossPageAlternativeAnchor;
    readonly hasBody: boolean;
  } | null;
}

export interface CrossPageDiagnostic {
  readonly pageNumber: number;
  readonly lineId: string;
  readonly code: 'DUPLICATE_LABEL' | 'OUT_OF_ORDER' | 'SEQUENCE_GAP' | 'MIXED_FORMAT' | 'EMPTY_BODY';
}

export interface CrossPageReconstruction {
  readonly documentId: string;
  readonly pages: readonly CrossPagePage[];
  readonly questions: readonly CrossPageQuestion[];
  readonly boundaries: readonly CrossPageBoundary[];
  readonly diagnostics: readonly CrossPageDiagnostic[];
  readonly omittedDiagnosticCount: number;
}

const messages = {
  INVALID_DOCUMENT: 'A identidade ou sequência documental é inconsistente.',
  INVALID_PAGE: 'A página contém referências ou intervalos de propriedade incompatíveis.',
  LIMIT_EXCEEDED: 'O documento excede os limites defensivos da reconstrução multipágina.',
} as const;

export class CrossPageReconstructionError extends Error {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code]);
    this.name = 'CrossPageReconstructionError';
  }
}
