import type { DocumentDetectionResult, DocumentLayout } from '../../contracts/index.ts';
import type {
  CrossPageQuestionAnchor, QuestionTextRange, SharedContextConsolidation, SharedContextLine,
} from '../../segmentation/index.ts';

export const ENEM_DETECTION_IDENTITY = Object.freeze({
  profileId: 'enem', profileVersion: '0.1.0', extractorId: 'enem-structural', extractorVersion: '0.1.0',
});

export type EnemArea = 'LINGUAGENS' | 'HUMANAS' | 'NATUREZA' | 'MATEMATICA';
export type EnemLanguage = 'INGLES' | 'ESPANHOL';
export type EnemNature = 'EXAM' | 'SIMULATION' | 'PREPARATORY' | 'ANSWER_KEY' | 'ADMINISTRATIVE' |
  'EDITORIAL' | 'OTHER_EXAM' | 'UNDETERMINED' | 'CONFLICTING';

export interface EnemLocation {
  readonly pageNumber: number;
  readonly blockId: string;
  readonly lineId: string;
  readonly range: QuestionTextRange;
  /** Referência auxiliar à linha efetiva e à sua origem espacial. */
  readonly source: SharedContextLine;
}

export interface EnemEvidence {
  readonly kind: 'EXAM_TITLE' | 'MENTION' | 'INSTITUTION' | 'BOOKLET' | 'APPLICATION_DAY' | 'INSTRUCTIONS' |
    'AREA' | 'QUESTION_MARKER' | 'POSSIBLE_QUESTION_MARKER' | 'ALTERNATIVE_MARKER' | 'FOREIGN_LANGUAGE' |
    'ESSAY' | 'MOTIVATING_TEXT' | 'DOCUMENT_NATURE' | 'METADATA';
  readonly strength: 'STRONG' | 'COMPLEMENTARY' | 'INSUFFICIENT' | 'CONTRADICTORY';
  readonly locations: readonly EnemLocation[];
  readonly value?: string;
  readonly question?: CrossPageQuestionAnchor;
  readonly questionEvidence?: 'EXPLICIT_LABEL' | 'NUMERIC_PATTERN' | 'AMBIGUOUS_INLINE' | 'CUSTOM';
}

export interface EnemMetadataObservation {
  readonly value: string;
  readonly location: EnemLocation;
}

export interface EnemMetadataField {
  readonly status: 'ABSENT' | 'RESOLVED' | 'OBSERVED_MULTIPLE' | 'CONFLICTING';
  readonly value: string | null;
  readonly observations: readonly EnemMetadataObservation[];
}

export type EnemMetadataKey = 'year' | 'bookletColor' | 'bookletNumber' | 'applicationDay' | 'institution' | 'variant';

export interface EnemDiagnostic {
  readonly code: 'INSUFFICIENT_EVIDENCE' | 'CONTRADICTORY_EVIDENCE' | 'DAY_UNDETERMINED' |
    'INCOMPATIBLE_AREA' | 'CONFLICTING_METADATA' | 'PARTIAL_DOCUMENT' | 'UNEXPECTED_NUMBER' |
    'FOREIGN_LANGUAGE_INDICATION' | 'POSSIBLE_FOREIGN_NUMBER_REPEAT' | 'ESSAY_INDICATION' |
    'UNRESOLVED_ORDER' | 'LIMITED_OBSERVABILITY' | 'NON_EXAM_NATURE' | 'UPSTREAM_SUSPENSION' | 'INVALID_MARKER_RANGE';
  readonly location?: EnemLocation;
  readonly pageNumber?: number;
  readonly value?: string;
}

export interface EnemStructuralDetection {
  readonly documentId: string;
  readonly source: SharedContextConsolidation;
  readonly detection: DocumentDetectionResult;
  readonly day: 'FIRST' | 'SECOND' | 'MULTIPLE' | 'UNDETERMINED' | 'CONFLICTING';
  readonly coverage: 'PARTIAL' | 'REFERENCE_RANGE_OBSERVED' | 'UNOBSERVABLE';
  readonly nature: EnemNature;
  readonly provenance: 'UNVERIFIED';
  readonly metadata: Readonly<Record<EnemMetadataKey, EnemMetadataField>>;
  readonly evidence: readonly EnemEvidence[];
  readonly diagnostics: readonly EnemDiagnostic[];
  readonly omittedEvidenceCount: number;
  readonly omittedDiagnosticCount: number;
  readonly omittedContractSourceCount: number;
}

export interface EnemDetectionOptions {
  /** Layout opcional conhecido para vincular somente regiões contratuais existentes. */
  readonly layout?: DocumentLayout;
}

const messages = {
  INVALID_INPUT: 'A visão documental consolidada possui identidade ou referências incompatíveis.',
  LIMIT_EXCEEDED: 'A visão documental excede os limites defensivos da detecção.',
  INVALID_LAYOUT: 'O layout fornecido é inválido ou pertence a outro documento.',
  INVALID_DETECTION: 'Não foi possível adaptar a detecção ao contrato documental.',
} as const;

export class EnemDetectionError extends Error {
  constructor(readonly code: keyof typeof messages) {
    super(messages[code]);
    this.name = 'EnemDetectionError';
  }
}
