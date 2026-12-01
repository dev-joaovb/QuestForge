import type { DocumentLayout, DocumentRegionReference } from '../../contracts/index.ts';
import type { CrossPageAlternativeAnchor, CrossPageQuestion, SharedContextCandidate, SharedContextLocation, SharedContextOptions } from '../../segmentation/index.ts';
import type { EnemArea, EnemDetectionOptions, EnemEvidence, EnemLocation, EnemStructuralDetection } from './enem-detection.types.ts';

export interface EnemObjectiveFragment extends EnemLocation {
  readonly text: string;
  readonly lineBreakAfter: boolean;
}

export interface EnemObjectiveText {
  readonly text: string;
  readonly fragments: readonly EnemObjectiveFragment[];
  readonly omittedFragmentCount: number;
}

export type EnemObjectiveIssue =
  | 'UNVERIFIED_MARKER' | 'UNKNOWN_AREA' | 'CONTRADICTORY_SECTION' | 'REPEATED_NUMBER'
  | 'UNOBSERVED_STATEMENT' | 'INCOMPLETE_ALTERNATIVES' | 'EMPTY_ALTERNATIVE' | 'INVALID_ALTERNATIVE_LABEL'
  | 'DUPLICATE_LABEL' | 'OUT_OF_ORDER_LABEL' | 'UNRESOLVED_CONTENT' | 'STRUCTURAL_HEADING_IN_BODY'
  | 'UNRESOLVED_CONTEXT' | 'CONTINUITY_OPEN' | 'CONTINUITY_INTERRUPTED' | 'VISUAL_DEPENDENCY'
  | 'FRAGMENT_LIMIT' | 'REGION_LIMIT';

export interface EnemObjectiveAlternative {
  readonly anchor: CrossPageAlternativeAnchor;
  readonly marker: EnemObjectiveFragment;
  readonly label: EnemObjectiveFragment;
  readonly body: EnemObjectiveText;
  readonly status: 'IDENTIFIED' | 'EMPTY' | 'PARTIAL' | 'AMBIGUOUS';
}

export interface EnemObjectiveQuestion {
  readonly anchor: CrossPageQuestion['anchor'];
  readonly originalNumber: string | null;
  readonly number: number | null;
  readonly marker: EnemObjectiveFragment;
  readonly area: EnemArea | null;
  readonly areaEvidence: EnemEvidence | null;
  readonly day: 1 | 2 | null;
  readonly foreignEvidence: EnemEvidence | null;
  readonly kind: 'OBJECTIVE_CANDIDATE' | 'FOREIGN_LANGUAGE_PENDING' | 'ESSAY_SECTION' | 'UNVERIFIED';
  readonly structure: 'COMPLETE' | 'PARTIAL' | 'AMBIGUOUS' | 'NOT_EXTRACTABLE';
  readonly statement: EnemObjectiveText;
  readonly alternatives: readonly EnemObjectiveAlternative[];
  readonly missingLabels: readonly string[];
  readonly unclassified: EnemObjectiveText;
  readonly contexts: readonly SharedContextLocation[];
  /** Regiões verificadas nos blocos de origem, sem atribuir propriedade visual à questão. */
  readonly regions: readonly DocumentRegionReference[];
  readonly visualRegions: readonly DocumentRegionReference[];
  /** A extração textual não determina a completude dos elementos visuais. */
  readonly documentaryCompleteness: 'UNVERIFIED';
  /** Ocorrências de vínculos a regiões que excederam o orçamento de retenção. */
  readonly omittedRegionCount: number;
  readonly continuity: Pick<CrossPageQuestion, 'end' | 'continuation' | 'extensions'>;
  readonly issues: readonly EnemObjectiveIssue[];
  readonly requiresHumanReview: true;
}

export interface EnemObjectiveContext {
  readonly source: SharedContextCandidate;
  readonly markers: EnemObjectiveText;
  readonly body: EnemObjectiveText;
}

export interface EnemObjectiveExtraction {
  /** Contém a proveniência, os metadados, os diagnósticos e toda a visão efetiva de origem. */
  readonly recognition: EnemStructuralDetection;
  readonly outcome: 'REVIEW_REQUIRED' | 'INCOMPATIBLE';
  readonly questions: readonly EnemObjectiveQuestion[];
  readonly contexts: readonly EnemObjectiveContext[];
  readonly layout?: DocumentLayout;
  readonly diagnostics: readonly { readonly anchor: CrossPageQuestion['anchor']; readonly code: EnemObjectiveIssue }[];
  readonly omittedDiagnosticCount: number;
  readonly omittedFragmentCount: number;
  readonly omittedRegionCount: number;
  readonly requiresHumanReview: true;
}

export interface EnemObjectiveExtractionOptions extends EnemDetectionOptions {
  /** Mesmas declarações independentes de escopo usadas na consolidação, quando houver. */
  readonly questionScopes?: SharedContextOptions['questionScopes'];
  /** Estratégia da consolidação quando ela usar um reconhecedor diferente do padrão. */
  readonly recognizeContext?: SharedContextOptions['recognize'];
}
