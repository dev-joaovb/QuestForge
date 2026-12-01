import type {
  CrossPageBoundary, CrossPageLine, CrossPageOwner, CrossPagePage, CrossPageQuestionAnchor,
  CrossPageReconstruction, CrossPageTextPiece,
} from './cross-page.types.ts';
import type { QuestionTextRange } from './question-segmentation.types.ts';

export interface SharedContextLocation {
  readonly pageNumber: number;
  readonly lineId: string;
  readonly range: QuestionTextRange;
}

export type SharedContextRecognition =
  | { readonly kind: 'NONE' | 'END' | 'AMBIGUOUS' }
  | { readonly kind: 'CONTINUE'; readonly markerEnd: number }
  | { readonly kind: 'START'; readonly reference: QuestionTextRange; readonly markerEnd: number; readonly scope?: string };

export interface SharedContextRecognitionInput {
  /** Amostra inicial com até 512 unidades UTF-16. Os offsets são relativos à linha de origem. */
  readonly text: string;
  readonly truncated: boolean;
  readonly pageNumber: number;
  readonly lineId: string;
  readonly bandIndex: number;
  readonly orderEvidence: CrossPageLine['unit']['entry']['evidence'];
  readonly owners: readonly SharedContextOwner['kind'][];
}

export type SharedContextRecognizer = (input: SharedContextRecognitionInput) => SharedContextRecognition;

export interface SharedContextOptions {
  readonly expectedDocumentId?: string;
  readonly recognize?: SharedContextRecognizer;
  /** Escopos só existem quando informados pelo chamador para âncoras reais deste documento. */
  readonly questionScopes?: readonly {
    readonly documentId: string;
    readonly question: CrossPageQuestionAnchor;
    readonly scope: string;
  }[];
}

export type SharedContextOwner = CrossPageOwner | {
  readonly kind: 'CONTEXT_MARKER' | 'CONTEXT_BODY';
  readonly context: SharedContextLocation;
};

export interface SharedContextLine extends Omit<CrossPageLine, 'pieces'> {
  readonly pieces: readonly (Omit<CrossPageTextPiece, 'owner'> & { readonly owner: SharedContextOwner })[];
}

export interface SharedContextPage extends Omit<CrossPagePage, 'lines'> {
  /** Propriedade efetiva. source, diagnósticos e âncoras são referências auxiliares. */
  readonly lines: readonly SharedContextLine[];
}

export interface SharedContextReferenceTerm {
  readonly range: QuestionTextRange;
  readonly first: number;
  readonly last: number;
}

export type SharedContextTarget =
  | { readonly number: number; readonly status: 'RESOLVED'; readonly question: CrossPageQuestionAnchor }
  | { readonly number: number; readonly status: 'NOT_FOUND' | 'AMBIGUOUS' | 'INCOMPATIBLE_SCOPE' | 'INCOMPATIBLE_POSITION' };

export interface SharedContextCandidate {
  readonly anchor: SharedContextLocation;
  readonly reference: QuestionTextRange;
  readonly scope?: string;
  readonly terms: readonly SharedContextReferenceTerm[];
  readonly referenceStatus: 'VALID' | 'INVALID' | 'EXCESSIVE';
  readonly delimiter: 'QUESTION' | 'NEW_CONTEXT' | 'EXPLICIT_END' | 'INTERRUPTION' | 'DOCUMENT_END';
  readonly ending: SharedContextLocation | null;
  readonly status: 'DELIMITED' | 'INCOMPLETE' | 'AMBIGUOUS' | 'CONFLICT';
  readonly hasBody: boolean;
  readonly association: 'CONFIRMED' | 'PARTIAL' | 'AMBIGUOUS' | 'REJECTED' | 'NOT_EVALUABLE';
  readonly targets: readonly SharedContextTarget[];
}

export interface SharedContextBoundary {
  readonly context: SharedContextLocation;
  readonly source: CrossPageBoundary;
  readonly decision: 'CONTINUED' | 'AMBIGUOUS' | 'NOT_EVALUABLE';
  readonly reason: 'EXPLICIT_CONTEXT_CONTINUATION' | 'INSUFFICIENT_CONTEXT_EVIDENCE' | 'UPSTREAM_INTERRUPTION' | 'INCOMPATIBLE_LAYOUT';
}

export interface SharedContextDiagnostic {
  readonly origin: 'CONTEXT' | 'STRUCTURE';
  readonly code: 'INVALID_RECOGNIZER' | 'AMBIGUOUS_MARKER' | 'INVALID_REFERENCE' | 'REFERENCE_LIMIT' |
    'SINGLE_TARGET' | 'DUPLICATE_REFERENCE' | 'REFERENCE_NOT_FOUND' | 'AMBIGUOUS_REFERENCE' | 'INCOMPATIBLE_SCOPE' |
    'INCOMPATIBLE_POSITION' |
    'OWNERSHIP_CONFLICT' | 'COMPETING_CONTEXTS' | 'CONTEXT_WITHOUT_BODY' | 'CONTEXT_WITHOUT_ASSOCIATION' |
    'CONTEXT_INTERRUPTED' | 'QUESTION_NUMBER_REPEATED' | 'QUESTION_NUMBER_GAP' | 'QUESTION_NUMBER_OUT_OF_ORDER' |
    'QUESTION_WITHOUT_TEXT' | 'QUESTION_WITHOUT_ALTERNATIVES' | 'QUESTION_PARTIALLY_DELIMITED' |
    'UNASSOCIATED_CONTENT' | 'UNRESOLVED_READING_ORDER';
  readonly pageNumber: number;
  readonly location?: SharedContextLocation;
  readonly question?: CrossPageQuestionAnchor;
  readonly number?: number;
  readonly count?: number;
}

type PriorDiagnosticSource =
  | { readonly origin: 'MULTIPAGE'; readonly source: CrossPageReconstruction }
  | { readonly origin: 'READING_ORDER' | 'SPATIAL' | 'SEGMENTATION' | 'ALTERNATIVES'; readonly page: CrossPagePage };

export interface SharedContextConsolidation {
  readonly documentId: string;
  /** Preserva candidatos, alternativas, fronteiras, suspensões e diagnósticos anteriores. */
  readonly source: CrossPageReconstruction;
  readonly pages: readonly SharedContextPage[];
  readonly contexts: readonly SharedContextCandidate[];
  readonly contextBoundaries: readonly SharedContextBoundary[];
  readonly contextsByQuestion: ReadonlyMap<CrossPageQuestionAnchor, readonly SharedContextLocation[]>;
  readonly diagnostics: readonly SharedContextDiagnostic[];
  readonly omittedDiagnosticCount: number;
  /** Consulta por origem, sem copiar lotes de diagnósticos ou atribuir severidades. */
  readonly priorDiagnosticSources: readonly PriorDiagnosticSource[];
}

const errors = {
  INVALID_DOCUMENT: 'A identidade ou a sequência do documento é incompatível.',
  INVALID_OWNERSHIP: 'A partição ou as referências textuais são inconsistentes.',
  LIMIT_EXCEEDED: 'O documento excede os limites defensivos da consolidação.',
} as const;

export class SharedContextError extends Error {
  constructor(readonly code: keyof typeof errors) {
    super(errors[code]);
    this.name = 'SharedContextError';
  }
}
