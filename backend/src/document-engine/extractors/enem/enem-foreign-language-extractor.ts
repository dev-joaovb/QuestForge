import type { SharedContextConsolidation, SharedContextLine, SharedContextLocation } from '../../segmentation/index.ts';
import { DOCUMENT_VALIDATION_LIMITS as LIMITS } from '../../validators/document-validation-limits.ts';
import { enemLocation } from './enem-detection-input.ts';
import { EnemDetectionError, type EnemLanguage } from './enem-detection.types.ts';
import { languageEvidence } from './enem-foreign-language-evidence.ts';
import { objectiveStructure, reconstructEnemObjectiveWithLocality } from './enem-objective-extractor.ts';
import { crossesEnemBarrier, effectiveExplicitEnds } from './enem-objective-source.ts';
import {
  continuesLanguageSection, endsQuestionAtNextPage, hasSectionReadingOrder, isSectionPeriphery,
} from './enem-section-boundary.ts';
import { compatibleFragments } from './enem-structure.ts';
import type { EnemObjectiveExtractionOptions, EnemObjectiveQuestion } from './enem-objective.types.ts';
import type {
  EnemForeignLanguageExtraction, EnemLanguageCandidate, EnemLanguageContextLink, EnemLanguageEvidence, EnemLanguageIssue,
  EnemLanguageResolution, EnemLanguageScope,
} from './enem-foreign-language.types.ts';

type Evidence = EnemLanguageScope['evidence'][number];
type Closing = EnemLanguageScope['closing'];
type Anchor = EnemObjectiveQuestion['anchor'];

interface Scope {
  index: number;
  readonly opening: Evidence['location'];
  readonly evidence: Evidence[];
  omittedEvidenceCount: number;
  readonly anchors: Anchor[];
  readonly languages: Set<EnemLanguage>;
  readonly issues: Set<EnemLanguageIssue>;
  closing?: Closing;
}

function retain(scope: Scope, evidence: Evidence): void {
  if (scope.evidence.length === LIMITS.MAX_SOURCE_REFERENCES_PER_ENTITY) scope.omittedEvidenceCount++;
  else scope.evidence.push(evidence);
  if (evidence.kind === 'HEADING' && evidence.language) scope.languages.add(evidence.language);
  if (evidence.kind === 'LANGUAGE_OPTIONS') scope.issues.add('MULTIPLE_LANGUAGE_OPTIONS');
}

function scopeLanguage(scope: Scope): EnemLanguage | null {
  return scope.languages.size === 1 ? scope.languages.values().next().value ?? null : null;
}

function hasVerifiedLanguageBinding(scope: Scope | undefined): boolean {
  return !!scope && scope.index >= 0 && scopeLanguage(scope) !== null &&
    !scope.issues.has('OWNED_LABEL') && !scope.issues.has('UNRELIABLE_ORDER') &&
    !scope.issues.has('UNVERIFIED_BOUNDARY');
}

function resolution(scope: Scope): EnemLanguageResolution {
  if (scope.languages.size > 1) return 'CONTRADICTORY';
  if (scope.issues.has('OWNED_LABEL') || (scope.languages.size === 0 && scope.issues.has('MULTIPLE_LANGUAGE_OPTIONS'))) {
    return 'AMBIGUOUS';
  }
  if (scope.issues.has('UNRELIABLE_ORDER') || scope.issues.has('UNVERIFIED_BOUNDARY')) return 'SUSPENDED';
  return scope.languages.size === 1 ? 'RESOLVED' : 'UNDETERMINED';
}

function trackIssue<T>(index: Map<T, Set<EnemLanguageIssue>>, key: T, issue: EnemLanguageIssue): void {
  const issues = index.get(key) ?? new Set<EnemLanguageIssue>();
  issues.add(issue);
  index.set(key, issues);
}

// Indexa somente marcadores da partição efetiva.
function markerOn(line: SharedContextLine, questions: ReadonlyMap<Anchor, EnemObjectiveQuestion>) {
  const marker = line.pieces.find(({ owner }) => owner.kind === 'QUESTION_MARKER');
  return marker?.owner.kind === 'QUESTION_MARKER' ? questions.get(marker.owner.question) : undefined;
}

export class EnemLanguageContextError extends EnemDetectionError {
  constructor(readonly link: EnemLanguageContextLink & { readonly linguisticCompatibility: 'INCOMPATIBLE' }) {
    super('INVALID_INPUT');
    this.name = 'EnemLanguageContextError';
  }
}

export function extractEnemForeignLanguage(
  source: SharedContextConsolidation, options: EnemObjectiveExtractionOptions = {},
): EnemForeignLanguageExtraction {
  const sections = new Map<string, 'AREA' | 'ESSAY'>();
  const { objective, localBarriers } = reconstructEnemObjectiveWithLocality(source, options, evidence => {
    const { kind } = evidence;
    if (kind === 'AREA' || kind === 'ESSAY') {
      const { pageNumber, lineId } = evidence.locations[0];
      sections.set(pageNumber + ':' + lineId, kind);
    }
  });
  const base = { objective, requiresHumanReview: true as const };
  if (objective.outcome === 'INCOMPATIBLE') {
    return { ...base, candidates: [], scopes: [], contextLinks: [], diagnostics: [], omittedDiagnosticCount: 0 };
  }

  const questions = new Map(objective.questions.map(question => [question.anchor, question]));
  const contextScopes = new Map<SharedContextLocation, Scope>();
  const byAnchor = new Map<Anchor, Scope>();
  const scopes: Scope[] = [];
  const issuesByAnchor = new Map<Anchor, Set<EnemLanguageIssue>>();
  const declarations = new Map(options.questionScopes?.map(entry => [
    entry.question.pageNumber + ':' + entry.question.segmentId, entry,
  ]));
  const declarationFor = (anchor: Anchor) => declarations.get(anchor.pageNumber + ':' + anchor.segmentId);
  let active: Scope | undefined;
  let pending: Scope | undefined;
  let previous: EnemObjectiveQuestion | undefined;
  let approach: SharedContextLine | undefined;
  let ownedLabel: EnemLanguageEvidence | undefined;

  function close(closing: Closing): void {
    if (active) active.closing = closing;
    active = pending = undefined;
    approach = ownedLabel = undefined;
    previous = undefined;
  }

  function start(evidence: Evidence): Scope {
    const scope: Scope = { index: -1, opening: evidence.location,
      evidence: [], languages: new Set(), anchors: [], issues: new Set(), omittedEvidenceCount: 0 };
    retain(scope, evidence);
    return scope;
  }

  for (const [pageIndex, page] of source.pages.entries()) {
    const boundary = source.source.boundaries[pageIndex - 1];
    const inherited = active;
    const predecessor = previous;
    close({ reason: 'PAGE_BOUNDARY', boundary });
    const wholePageOrder = hasSectionReadingOrder(page);
    const segmentation = page.source.source;
    const localized = localBarriers.has(segmentation.pageNumber);
    const unpositioned = !localized && !wholePageOrder;
    let previousContent: SharedContextLine | undefined;
    let spatialSuspension = false;
    const ends = effectiveExplicitEnds(page);
    const ambiguous = new Set(segmentation.ambiguous.flatMap(item => item.kind === 'LINE' ? [item.unit.line] : []));
    let canReferToPriorScope = !!inherited && !!predecessor && boundary?.decision === 'CONTINUED' &&
      boundary.prefixStop === 'NEW_QUESTION' && boundary.question === predecessor.anchor && !boundary.suspension;
    const penultimateAnchor = inherited?.anchors.at(-2);
    const penultimate = penultimateAnchor && questions.get(penultimateAnchor);
    // Uma sucessão já corroborada na origem sustenta a seção, mesmo sem extensão de texto.
    let sectionBridge = wholePageOrder && !!inherited && resolution(inherited) === 'RESOLVED' &&
      !!predecessor && penultimate?.number != null && predecessor.number === penultimate.number + 1 &&
      !!boundary && endsQuestionAtNextPage(boundary, predecessor.anchor);

    for (const line of page.lines) {
      const { pageNumber, id } = line.unit.line;
      if (localized && !isSectionPeriphery(line)) {
        if ((active || pending) && previousContent &&
            crossesEnemBarrier(localBarriers, previousContent.unit, line.unit)) {
          close({ reason: 'SUSPENSION', location: enemLocation(line) });
          canReferToPriorScope = sectionBridge = false;
          spatialSuspension = true;
        }
        previousContent = line;
      }
      const section = sections.get(pageNumber + ':' + id);
      if (ends.has(line.unit.line) || section || ambiguous.has(line.unit.line)) {
        const location = enemLocation(line);
        close({ reason: ends.has(line.unit.line) ? 'EXPLICIT_END' : section ? 'SECTION' : 'SUSPENSION', location });
        canReferToPriorScope = sectionBridge = false;
        if (ends.has(line.unit.line) || section) spatialSuspension = false;
        continue;
      }

      const cue = languageEvidence(line);
      if (cue && (cue.kind === 'HEADING' || cue.kind === 'LANGUAGE_OPTIONS')) {
        sectionBridge = canReferToPriorScope = false;
        if (pending && approach && compatibleFragments(approach, line)) retain(pending, cue);
        else {
          close({ reason: 'NEW_SCOPE', location: cue.location });
          pending = start(cue);
        }
        if (localized && crossesEnemBarrier(localBarriers, line.unit, line.unit)) {
          pending.issues.add('UNRELIABLE_ORDER');
        }
        spatialSuspension = false;
        approach = line;
        continue;
      }

      const question = markerOn(line, questions);
      if (!question) {
        const contextOwner = line.pieces[0]?.owner;
        if (contextOwner?.kind === 'CONTEXT_MARKER' && contextOwner.context.pageNumber === pageNumber &&
            contextOwner.context.lineId === id) {
          const contextScope = pending && approach && compatibleFragments(approach, line) ? pending : active;
          if (contextScope) contextScopes.set(contextOwner.context, contextScope);
        }
        const transparent = isSectionPeriphery(line);
        if (sectionBridge && !transparent && !line.pieces.every(({ owner }) =>
          boundary?.decision === 'CONTINUED' && 'question' in owner && owner.question === predecessor?.anchor)) {
          sectionBridge = false;
        }
        if (approach && !transparent) {
          if (contextOwner && 'context' in contextOwner && compatibleFragments(approach, line)) approach = line;
          else { approach = pending = undefined; }
        }
        if (!transparent) ownedLabel = cue && cue.kind === 'OWNED_LABEL' ? cue : undefined;
        continue;
      }

      if (question.kind === 'ESSAY_SECTION' || question.number === null ||
          (question.area !== null && question.area !== 'LINGUAGENS') || question.day === 2) {
        close({ reason: 'SECTION', location: question.marker });
        canReferToPriorScope = sectionBridge = false;
        continue;
      }
      const restart = previous?.number != null && question.number < previous.number;
      const laneChanged = !!previous && previous.marker.source.unit.entry.columnIndex !== line.unit.entry.columnIndex;
      const interrupted = previous?.continuity.end === 'INTERRUPTED';
      const ownedChange = !!ownedLabel && !!previous && !!active &&
        compatibleFragments(ownedLabel.location.source, line) && ownedLabel.language !== null &&
        !active.languages.has(ownedLabel.language) && previous.number !== null && question.number <= previous.number;
      const suspended = spatialSuspension || laneChanged || interrupted || (!active && !pending && canReferToPriorScope);
      if (pending && approach && compatibleFragments(approach, line)) {
        active = pending;
        if (unpositioned) active.issues.add('UNRELIABLE_ORDER');
      } else if (sectionBridge && inherited && predecessor &&
          (!ownedLabel || ownedLabel.language === scopeLanguage(inherited)) &&
          continuesLanguageSection(source.pages[pageIndex - 1], page, predecessor, question)) {
        active = inherited;
        active.closing = undefined;
      } else if (interrupted || laneChanged) {
        close({ reason: 'SUSPENSION', location: question.marker });
        active = start({ location: question.marker, kind: 'QUESTION_MARKER', language: null });
        active.issues.add('UNVERIFIED_BOUNDARY');
      } else if (active && previous?.number != null && previous.number <= 5 && question.number > 5) {
        // Sem novo cabeçalho, sair da faixa usual deixa sem prova a continuidade do escopo.
        close({ reason: 'SUSPENSION', location: question.marker });
      } else if (restart || ownedChange || suspended || (!active && question.foreignEvidence)) {
        const next = ownedChange ? ownedLabel! : { location: question.marker, kind: 'QUESTION_MARKER' as const, language: null };
        close({ reason: restart ? 'NUMBER_RESTART' : 'NEW_SCOPE', location: next.location });
        active = start(next);
        if (ownedChange) active.issues.add('OWNED_LABEL');
        if (restart) active.issues.add('NUMBER_RESTART');
        if (suspended) active.issues.add('UNVERIFIED_BOUNDARY');
        if (!ownedChange && !restart && !suspended) active.issues.add('INSUFFICIENT_HEADING');
        if (unpositioned) active.issues.add('UNRELIABLE_ORDER');
      }
      if (active) {
        if (active.index < 0) {
          active.index = scopes.length;
          scopes.push(active);
          if (active.languages.size === 0 && active.issues.size === 0) active.issues.add('INSUFFICIENT_HEADING');
        }
        active.anchors.push(question.anchor);
        byAnchor.set(question.anchor, active);
      }
      previous = active ? question : undefined;
      approach = pending = ownedLabel = undefined;
      canReferToPriorScope = sectionBridge = false;
      spatialSuspension = false;
    }
  }
  close({ reason: 'DOCUMENT_END' });

  const contextLinks: EnemLanguageContextLink[] = [];
  for (const { source: context } of objective.contexts) {
    const { association } = context;
    if (association !== 'CONFIRMED' && association !== 'PARTIAL') continue;
    const origin = contextScopes.get(context.anchor);
    for (const target of context.targets) {
      if (target.status !== 'RESOLVED') continue;
      const destination = byAnchor.get(target.question);
      const originEvidenceLanguage = origin ? scopeLanguage(origin) : null;
      const targetEvidenceLanguage = destination ? scopeLanguage(destination) : null;
      const link = { context: context.anchor, target: target.question, documentaryAssociation: association,
        originEvidenceLanguage, targetEvidenceLanguage } as const;
      // Referências numéricas globais inequívocas podem cruzar variantes. Um escopo
      // declarado seleciona a âncora documental, sem por si só comprovar seu idioma.
      if (context.scope === undefined) {
        contextLinks.push({ ...link, linguisticCompatibility: 'NOT_APPLICABLE' });
      } else if (!hasVerifiedLanguageBinding(origin) || !hasVerifiedLanguageBinding(destination)) {
        contextLinks.push({ ...link, linguisticCompatibility: 'PENDING' });
      } else if (originEvidenceLanguage !== targetEvidenceLanguage) {
        throw new EnemLanguageContextError({ ...link, linguisticCompatibility: 'INCOMPATIBLE' });
      } else {
        contextLinks.push({ ...link, linguisticCompatibility: 'COMPATIBLE' });
      }
    }
  }

  const byNumber = new Map<number, EnemObjectiveQuestion[]>();
  for (const question of objective.questions) {
    if (question.kind === 'ESSAY_SECTION' || question.number === null) continue;
    const group = byNumber.get(question.number) ?? [];
    group.push(question);
    byNumber.set(question.number, group);
  }
  const independentVariants = new Set<Anchor>();
  for (const group of byNumber.values()) {
    if (group.length < 2) continue;
    const languages = new Map<EnemLanguage, Anchor[]>();
    for (const { anchor } of group) {
      const scope = byAnchor.get(anchor);
      if (!scope || resolution(scope) !== 'RESOLVED') continue;
      const [value] = scope.languages;
      const sameLanguage = languages.get(value) ?? [];
      sameLanguage.push(anchor);
      languages.set(value, sameLanguage);
    }
    for (const anchors of languages.values()) {
      if (anchors.length > 1) {
        for (const anchor of anchors) trackIssue(issuesByAnchor, anchor, 'REPEATED_VARIANT_NUMBER');
      }
    }
    if (group.length === 2 && languages.size === 2) {
      for (const { anchor } of group) independentVariants.add(anchor);
    }
  }

  const candidates: EnemLanguageCandidate[] = [];
  const diagnostics: EnemForeignLanguageExtraction['diagnostics'][number][] = [];
  let omittedDiagnosticCount = 0;
  for (const question of objective.questions) {
    const scope = byAnchor.get(question.anchor);
    if (!scope) continue;
    const issues = new Set([...scope.issues, ...issuesByAnchor.get(question.anchor) ?? []]);
    if (scope.languages.size > 1) issues.add('CONFLICTING_LABELS');
    if (question.issues.some(issue => issue === 'FRAGMENT_LIMIT' || issue === 'UNRESOLVED_CONTENT' ||
        issue === 'UNRESOLVED_CONTEXT' || issue === 'CONTRADICTORY_SECTION' || issue === 'CONTINUITY_INTERRUPTED')) {
      issues.add('UNRESOLVED_SOURCE');
    }
    const status = issues.has('REPEATED_VARIANT_NUMBER') ? 'AMBIGUOUS'
        : issues.has('UNRESOLVED_SOURCE') && resolution(scope) === 'RESOLVED' ? 'SUSPENDED' : resolution(scope);
    const distinguishable = independentVariants.has(question.anchor) && status === 'RESOLVED';
    const textualIssues = question.issues.filter(issue => !distinguishable || issue !== 'REPEATED_NUMBER');
    const externalScope = declarationFor(question.anchor);
    candidates.push({ question, scopeIndex: scope.index, status, language: status === 'RESOLVED' ? scopeLanguage(scope) : null,
      textualStructure: objectiveStructure(textualIssues), issues: [...issues], ...(externalScope && { externalScope }) });
    for (const code of issues) {
      if (diagnostics.length === LIMITS.MAX_VALIDATION_DIAGNOSTICS) omittedDiagnosticCount++;
      else diagnostics.push({ anchor: question.anchor, code });
    }
  }
  return { ...base, candidates, contextLinks, diagnostics, omittedDiagnosticCount, scopes: scopes.map(scope => {
    const status = resolution(scope);
    return { opening: scope.opening, evidence: scope.evidence, omittedEvidenceCount: scope.omittedEvidenceCount,
      questions: scope.anchors, status, language: status === 'RESOLVED' ? scopeLanguage(scope) : null,
      closing: scope.closing ?? { reason: 'DOCUMENT_END' } };
  }) };
}
