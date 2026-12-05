import type {
  CrossPageAlternativeAnchor, CrossPageQuestion, SharedContextConsolidation, SharedContextLine,
} from '../../segmentation/index.ts';
import { MAX_PDF_SPATIAL_RECORDS } from '../../spatial/pdf-spatial-limits.ts';
import { DOCUMENT_VALIDATION_LIMITS as LIMITS } from '../../validators/document-validation-limits.ts';
import { enemLocation } from './enem-detection-input.ts';
import { EnemDetectionError, type EnemArea, type EnemEvidence, type EnemLocation } from './enem-detection.types.ts';
import { inspectEnemStructure, type EnemStructureObserver } from './enem-detector.ts';
import { reconcileEssaySections } from './enem-objective-essay.ts';
import { indexObjectiveRegions, type EnemRegionLink } from './enem-objective-regions.ts';
import { crossesEnemBarrier, verifyObjectiveSource, type EnemLocalBarriers } from './enem-objective-source.ts';
import type {
  EnemObjectiveAlternative, EnemObjectiveExtraction, EnemObjectiveExtractionOptions, EnemObjectiveFragment, EnemObjectiveIssue, EnemObjectiveQuestion,
} from './enem-objective.types.ts';

const expectedLabels = 'ABCDE';
const blockingAmbiguities = new Set<EnemObjectiveIssue>([
  'CONTRADICTORY_SECTION', 'REPEATED_NUMBER', 'INVALID_ALTERNATIVE_LABEL', 'DUPLICATE_LABEL',
  'OUT_OF_ORDER_LABEL', 'UNRESOLVED_CONTENT', 'STRUCTURAL_HEADING_IN_BODY', 'UNRESOLVED_CONTEXT',
]);

export function objectiveStructure(issues: readonly EnemObjectiveIssue[]): EnemObjectiveQuestion['structure'] {
  return issues.some(issue => blockingAmbiguities.has(issue)) ? 'AMBIGUOUS' : issues.length ? 'PARTIAL' : 'COMPLETE';
}

class TextBuffer {
  readonly fragments: EnemObjectiveFragment[] = [];
  omittedFragmentCount = 0;
  hasText = false;

  append(fragment: EnemObjectiveFragment, budget: FragmentBudget): void {
    this.hasText ||= /\S/u.test(fragment.text);
    if (budget.retained >= LIMITS.MAX_FRAGMENTS_PER_ENTITY) {
      this.omittedFragmentCount++;
      budget.omitted++;
    } else {
      this.fragments.push(fragment);
      budget.retained++;
    }
  }

  result() {
    const parts: string[] = [];
    let previous: EnemObjectiveFragment | undefined;
    for (const fragment of this.fragments) {
      if (previous && (previous.lineBreakAfter || previous.source !== fragment.source)) parts.push('\n');
      parts.push(fragment.text);
      previous = fragment;
    }
    return { text: parts.join(''), fragments: this.fragments, omittedFragmentCount: this.omittedFragmentCount };
  }
}

interface FragmentBudget {
  retained: number;
  omitted: number;
}

interface AlternativeState {
  readonly anchor: CrossPageAlternativeAnchor;
  readonly marker: EnemObjectiveFragment;
  readonly label: EnemObjectiveFragment;
  readonly body: TextBuffer;
  ambiguous: boolean;
}

interface QuestionState {
  readonly source: CrossPageQuestion;
  readonly observation: Parameters<EnemStructureObserver['question']>[1];
  readonly alternatives: AlternativeState[];
  readonly labels: Map<string, AlternativeState>;
  readonly statement: TextBuffer;
  readonly unclassified: TextBuffer;
  readonly budget: FragmentBudget;
  readonly issues: Set<EnemObjectiveIssue>;
  readonly regions: Map<string, EnemRegionLink>;
  omittedRegionCount: number;
  lastBlock?: SharedContextLine['unit']['entry']['block'];
  lastLocatedUnit?: SharedContextLine['unit'];
  lastLabel: number;
  marker?: EnemObjectiveFragment;
}

function fragment(line: SharedContextLine, range: EnemObjectiveFragment['range'], lineBreakAfter: boolean): EnemObjectiveFragment {
  const text = line.unit.line.text.slice(range.start, range.end);
  if (/[\uD800-\uDFFF]/u.test(text)) throw new EnemDetectionError('INVALID_INPUT');
  return { ...enemLocation(line, range), text, lineBreakAfter };
}

function initialize(source: CrossPageQuestion, observation: QuestionState['observation']): QuestionState {
  return { source, observation, alternatives: [], labels: new Map(), statement: new TextBuffer(),
    unclassified: new TextBuffer(), budget: { retained: 0, omitted: 0 }, issues: new Set(),
    regions: new Map(), omittedRegionCount: 0, lastLabel: -1 };
}

function addAlternative(state: QuestionState, option: AlternativeState): void {
  state.alternatives.push(option);
  const label = option.label.text.toUpperCase();
  const position = label.length === 1 ? expectedLabels.indexOf(label) : -1;
  if (position < 0) {
    state.issues.add('INVALID_ALTERNATIVE_LABEL');
    option.ambiguous = true;
    return;
  }
  const previous = state.labels.get(label);
  if (previous) {
    state.issues.add('DUPLICATE_LABEL');
    option.ambiguous = previous.ambiguous = true;
  } else {
    state.labels.set(label, option);
  }
  if (position < state.lastLabel) {
    state.issues.add('OUT_OF_ORDER_LABEL');
    option.ambiguous = true;
  }
  state.lastLabel = position;
}

function finishQuestion(state: QuestionState, contexts: EnemObjectiveQuestion['contexts']): EnemObjectiveQuestion {
  const { source, observation, issues } = state;
  const { anchor, end, continuation, extensions } = source;
  const kind = observation.essay ? 'ESSAY_SECTION' : observation.foreign ? 'FOREIGN_LANGUAGE_PENDING'
    : observation.number === null || observation.number > 180 ? 'UNVERIFIED' : 'OBJECTIVE_CANDIDATE';
  const area = observation.area?.value as EnemArea | undefined;
  if (kind === 'UNVERIFIED') issues.add('UNVERIFIED_MARKER');
  if (!area && kind !== 'ESSAY_SECTION') issues.add('UNKNOWN_AREA');
  if (observation.conflict) issues.add('CONTRADICTORY_SECTION');
  if (!state.statement.hasText && kind !== 'ESSAY_SECTION') issues.add('UNOBSERVED_STATEMENT');
  if (state.budget.omitted) issues.add('FRAGMENT_LIMIT');
  if (state.omittedRegionCount) issues.add('REGION_LIMIT');
  if (end === 'INTERRUPTED' || continuation === 'UNDETERMINED') issues.add('CONTINUITY_INTERRUPTED');
  else if (continuation === 'POSSIBLE') issues.add('CONTINUITY_OPEN');
  const missingLabels = kind === 'ESSAY_SECTION' ? [] : [...expectedLabels].filter(label => !state.labels.has(label));
  if (missingLabels.length) issues.add('INCOMPLETE_ALTERNATIVES');

  const alternatives = state.alternatives.map((option): EnemObjectiveAlternative => {
    const potentiallyOpen = continuation !== 'NONE' && source.tail?.kind === 'ALTERNATIVE_BODY' &&
      source.tail.alternative === option.anchor;
    if (!option.body.hasText) issues.add('EMPTY_ALTERNATIVE');
    return { anchor: option.anchor, marker: option.marker, label: option.label, body: option.body.result(),
      status: option.ambiguous ? 'AMBIGUOUS' : !option.body.hasText ? 'EMPTY'
        : potentiallyOpen || option.body.omittedFragmentCount ? 'PARTIAL' : 'IDENTIFIED' };
  });
  const structure = kind !== 'OBJECTIVE_CANDIDATE' ? 'NOT_EXTRACTABLE' : objectiveStructure([...issues]);
  if (!state.marker) throw new EnemDetectionError('INVALID_INPUT');
  const regions = [...state.regions.values()];
  return {
    anchor, originalNumber: source.original.source.marker.originalNumber, number: observation.number, marker: state.marker,
    area: observation.conflict ? null : area ?? null, areaEvidence: observation.area, day: observation.day,
    foreignEvidence: observation.foreign, kind, structure,
    statement: state.statement.result(), alternatives, missingLabels, unclassified: state.unclassified.result(), contexts,
    regions: regions.map(link => link.reference),
    visualRegions: regions.filter(link => link.visual).map(link => link.reference), documentaryCompleteness: 'UNVERIFIED',
    omittedRegionCount: state.omittedRegionCount,
    continuity: { end, continuation, extensions }, issues: [...issues], requiresHumanReview: true,
  };
}

/** Resultado especializado para revisão. O estado documental mantém a decisão do detector. */
export function extractEnemObjective(
  source: SharedContextConsolidation, options: EnemObjectiveExtractionOptions = {},
): EnemObjectiveExtraction {
  return reconstructEnemObjective(source, options);
}

/** A especialização linguística observa seções sem remover rótulos de conteúdo com proprietário. */
type SectionObservation = Pick<EnemEvidence, 'kind' | 'strength' | 'value'> & {
  readonly locations: readonly Omit<EnemLocation, 'source'>[];
};

export function reconstructEnemObjective(
  source: SharedContextConsolidation, options: EnemObjectiveExtractionOptions,
  observeSection?: (evidence: SectionObservation) => void,
): EnemObjectiveExtraction {
  return reconstructEnemObjectiveWithLocality(source, options, observeSection).objective;
}

export function reconstructEnemObjectiveWithLocality(
  source: SharedContextConsolidation, options: EnemObjectiveExtractionOptions,
  observeSection?: (evidence: SectionObservation) => void,
): { readonly objective: EnemObjectiveExtraction; readonly localBarriers: EnemLocalBarriers } {
  const observations = new Map<CrossPageQuestion['anchor'], QuestionState['observation']>();
  const structuralLines = new Set<SharedContextLine>();
  const essayLines = new Set<SharedContextLine>();
  const essayOpenings = new Set<SharedContextLine>();
  const areaHeadings = new Map<SharedContextLine, EnemEvidence>();
  const recognition = inspectEnemStructure(source, options, {
    question: (anchor, observation) => observations.set(anchor, observation),
    section: evidence => {
      if (observeSection) {
        const { kind, strength, value } = evidence;
        const locations = evidence.locations.map(({ pageNumber, blockId, lineId, range }) =>
          Object.freeze({ pageNumber, blockId, lineId, range: Object.freeze({ start: range.start, end: range.end }) }));
        observeSection(Object.freeze({ kind, strength, value, locations: Object.freeze(locations) }));
        if (kind === 'FOREIGN_LANGUAGE') return;
        if (kind === 'ESSAY') essayOpenings.add(evidence.locations[0].source);
        if (kind === 'AREA') areaHeadings.set(evidence.locations[0].source, evidence);
      }
      for (const location of evidence.locations) structuralLines.add(location.source);
    },
    essayLine: line => essayLines.add(line),
  });
  const { contexts, links, pending, ambiguousQuestions, localBarriers } = verifyObjectiveSource(source, options);
  const base = { recognition, ...(options.layout && { layout: options.layout }), requiresHumanReview: true as const };
  if (recognition.detection.status === 'NO_MATCH') {
    return { localBarriers, objective: { ...base, outcome: 'INCOMPATIBLE', questions: [], contexts: [], diagnostics: [],
      omittedDiagnosticCount: 0, omittedFragmentCount: 0, omittedRegionCount: 0 } };
  }

  if (essayOpenings.size) reconcileEssaySections(source, essayOpenings, areaHeadings, observations, essayLines);

  const regionIndex = indexObjectiveRegions(source.documentId, options.layout);
  const states = new Map(source.source.questions.map(question => {
    const observation = observations.get(question.anchor);
    if (!observation) throw new EnemDetectionError('INVALID_INPUT');
    const state = initialize(question, observation);
    const marker = observation.marker.source.unit;
    if (localBarriers.has(marker.line.pageNumber) &&
        (question.original.source.end.reason === 'SPATIAL_INTERRUPTION' ||
          observation.area?.locations.some(location => crossesEnemBarrier(localBarriers, location.source.unit, marker)))) {
      state.issues.add('UNRESOLVED_CONTENT');
    }
    return [question.anchor, state];
  }));
  const contextText = new Map([...contexts].map(([anchor, context]) => [
    anchor, { source: context, markers: new TextBuffer(), body: new TextBuffer(), budget: { retained: 0, omitted: 0 } },
  ]));
  const optionsByAnchor = new Map<CrossPageAlternativeAnchor, { question: QuestionState; option: AlternativeState }>();
  let retainedRegionCount = 0;
  const numbers = new Map<number, QuestionState>();
  for (const state of states.values()) {
    const { number } = state.observation;
    if (number === null || state.observation.essay) continue;
    const earlier = numbers.get(number);
    if (earlier) {
      earlier.issues.add('REPEATED_NUMBER');
      state.issues.add('REPEATED_NUMBER');
    } else {
      numbers.set(number, state);
    }
  }

  for (const page of source.pages) {
    const localized = localBarriers.has(page.source.source.pageNumber);
    const unresolved = !localized &&
      (page.unresolved.length > 0 || page.unassigned.some(({ item }) => /\S/u.test(item.source.text)));
    for (const line of page.lines) {
      for (const piece of line.pieces) {
        const { owner } = piece;
        if ('context' in owner) {
          const context = contextText.get(owner.context)!;
          const buffer = owner.kind === 'CONTEXT_MARKER' ? context.markers : context.body;
          buffer.append(fragment(line, piece.range, piece.lineBreakAfter), context.budget);
          continue;
        }
        if (!('question' in owner)) continue;
        const state = states.get(owner.question)!;
        if (unresolved || line.unit.line.separators.some(value => value.kind === 'AMBIGUOUS')) {
          state.issues.add('UNRESOLVED_CONTENT');
        }
        if (localized && state.lastLocatedUnit !== line.unit) {
          const previous = state.lastLocatedUnit;
          if (crossesEnemBarrier(localBarriers, line.unit, line.unit) ||
              (previous && crossesEnemBarrier(localBarriers, previous, line.unit))) {
            state.issues.add('UNRESOLVED_CONTENT');
          }
          state.lastLocatedUnit = line.unit;
        }
        const block = line.unit.entry.block;
        if (state.lastBlock !== block) {
          state.lastBlock = block;
          const visual = regionIndex(line);
          if (visual.requiresOcr || visual.visual) state.issues.add('VISUAL_DEPENDENCY');
          for (const [i, link] of visual.regions.entries()) {
            if (retainedRegionCount >= MAX_PDF_SPATIAL_RECORDS ||
                state.regions.size >= LIMITS.MAX_SOURCE_REFERENCES_PER_ENTITY) {
              state.omittedRegionCount += visual.regions.length - i;
              break;
            }
            const key = link.reference.pageNumber + ':' + link.reference.regionId;
            if (state.regions.has(key)) continue;
            state.regions.set(key, link);
            retainedRegionCount++;
          }
        }

        const text = fragment(line, piece.range, piece.lineBreakAfter);
        if (state.observation.essay && owner.kind !== 'QUESTION_MARKER') {
          state.unclassified.append(text, state.budget);
          continue;
        }
        const body = owner.kind === 'ALTERNATIVE_BODY' ? optionsByAnchor.get(owner.alternative) : undefined;
        if (owner.kind === 'ALTERNATIVE_BODY' &&
            (!body || body.question !== state || body.option !== state.alternatives.at(-1))) {
          throw new EnemDetectionError('INVALID_INPUT');
        }
        if (owner.kind === 'STEM' && state.alternatives.length > 0) throw new EnemDetectionError('INVALID_INPUT');
        if (owner.kind === 'QUESTION_MARKER') {
          state.marker = text;
        } else if (owner.kind === 'ALTERNATIVE_MARKER') {
          const option = { anchor: owner.alternative, marker: text,
            label: fragment(line, owner.marker!.labelRange, false), body: new TextBuffer(), ambiguous: false };
          if (optionsByAnchor.has(owner.alternative)) throw new EnemDetectionError('INVALID_INPUT');
          optionsByAnchor.set(owner.alternative, { question: state, option });
          addAlternative(state, option);
        } else if (structuralLines.has(line) || (essayLines.has(line) && !state.observation.essay)) {
          state.issues.add('STRUCTURAL_HEADING_IN_BODY');
          if (body) body.option.ambiguous = true;
          state.unclassified.append(text, state.budget);
        } else if (owner.kind === 'STEM') {
          state.statement.append(text, state.budget);
        } else if (owner.kind === 'ALTERNATIVE_BODY') {
          body!.option.body.append(text, state.budget);
        } else {
          if (/\S/u.test(text.text)) state.issues.add('UNRESOLVED_CONTENT');
          state.unclassified.append(text, state.budget);
        }
      }
    }
  }

  const diagnostics: EnemObjectiveExtraction['diagnostics'][number][] = [];
  let omittedDiagnosticCount = 0;
  let omittedFragmentCount = 0;
  let omittedRegionCount = 0;
  const contextResults = [...contextText.values()].map(context => {
    omittedFragmentCount += context.budget.omitted;
    return { source: context.source, markers: context.markers.result(), body: context.body.result() };
  });
  const questions = [...states.values()].map(state => {
    const { anchor } = state.source;
    const anchoredContexts = [...links.get(anchor) ?? []];
    if (pending.has(anchor) || ambiguousQuestions.has(anchor) ||
        anchoredContexts.some(context => contextText.get(context)!.budget.omitted > 0)) {
      state.issues.add('UNRESOLVED_CONTEXT');
    }
    const result = finishQuestion(state, anchoredContexts);
    omittedFragmentCount += state.budget.omitted;
    omittedRegionCount += state.omittedRegionCount;
    for (const code of result.issues) {
      if (diagnostics.length < LIMITS.MAX_VALIDATION_DIAGNOSTICS) diagnostics.push({ anchor, code });
      else omittedDiagnosticCount++;
    }
    return result;
  });
  return { localBarriers, objective: { ...base, outcome: 'REVIEW_REQUIRED', questions, contexts: contextResults, diagnostics,
    omittedDiagnosticCount, omittedFragmentCount, omittedRegionCount } };
}
