import type { CrossPageBoundary, SharedContextLocation, SharedContextOptions } from '../../segmentation/index.ts';
import type { EnemLanguage, EnemLocation } from './enem-detection.types.ts';
import type { EnemObjectiveExtraction, EnemObjectiveQuestion } from './enem-objective.types.ts';

export type EnemLanguageResolution = 'RESOLVED' | 'UNDETERMINED' | 'AMBIGUOUS' | 'CONTRADICTORY' | 'SUSPENDED';

export type EnemLanguageIssue =
  | 'INSUFFICIENT_HEADING' | 'OWNED_LABEL' | 'CONFLICTING_LABELS' | 'NUMBER_RESTART' | 'REPEATED_VARIANT_NUMBER'
  | 'MULTIPLE_LANGUAGE_OPTIONS' | 'UNRELIABLE_ORDER' | 'UNVERIFIED_BOUNDARY' | 'UNRESOLVED_SOURCE';

export interface EnemLanguageEvidence {
  readonly location: EnemLocation;
  readonly kind: 'HEADING' | 'LANGUAGE_OPTIONS' | 'OWNED_LABEL' | 'QUESTION_MARKER';
  readonly language: EnemLanguage | null;
}

export interface EnemLanguageScope {
  readonly opening: EnemLocation;
  readonly evidence: readonly EnemLanguageEvidence[];
  readonly omittedEvidenceCount: number;
  readonly questions: readonly EnemObjectiveQuestion['anchor'][];
  readonly status: EnemLanguageResolution;
  readonly language: EnemLanguage | null;
  readonly closing: {
    readonly reason: 'SECTION' | 'EXPLICIT_END' | 'NEW_SCOPE' | 'NUMBER_RESTART' | 'SUSPENSION' | 'PAGE_BOUNDARY' | 'DOCUMENT_END';
    readonly location?: EnemLocation;
    readonly boundary?: CrossPageBoundary;
  };
}

export interface EnemLanguageCandidate {
  readonly question: EnemObjectiveQuestion;
  /** Índice na lista de escopos deste resultado. A identidade da questão permanece sua âncora efetiva. */
  readonly scopeIndex: number;
  readonly status: EnemLanguageResolution;
  readonly language: EnemLanguage | null;
  readonly textualStructure: EnemObjectiveQuestion['structure'];
  readonly issues: readonly EnemLanguageIssue[];
  readonly externalScope?: NonNullable<SharedContextOptions['questionScopes']>[number];
}

export interface EnemLanguageContextLink {
  readonly context: SharedContextLocation;
  readonly target: EnemObjectiveQuestion['anchor'];
  readonly documentaryAssociation: 'CONFIRMED' | 'PARTIAL';
  readonly linguisticCompatibility: 'COMPATIBLE' | 'INCOMPATIBLE' | 'PENDING' | 'NOT_APPLICABLE';
  readonly originEvidenceLanguage: EnemLanguage | null;
  readonly targetEvidenceLanguage: EnemLanguage | null;
}

export interface EnemForeignLanguageExtraction {
  readonly objective: EnemObjectiveExtraction;
  readonly candidates: readonly EnemLanguageCandidate[];
  readonly scopes: readonly EnemLanguageScope[];
  readonly contextLinks: readonly EnemLanguageContextLink[];
  readonly diagnostics: readonly { readonly anchor: EnemObjectiveQuestion['anchor']; readonly code: EnemLanguageIssue }[];
  readonly omittedDiagnosticCount: number;
  readonly requiresHumanReview: true;
}
