import { EVALUATION_PARAMETERS, EVALUATION_PROTOCOL, overlaps, boxSchema, sha256, type Box, type Reference } from './reference.ts';
import type { Observation, ObservedContext, ObservedQuestion } from './pipeline.ts';

export interface Counts {
  tp: number; fp: number; fn: number; abstentions: number; notEvaluable: number; duplicates: number; missing: number;
  expected: number; observed: number; excluded: number;
  excludedRegions: number; outsideCoverage: number; positionUnavailable: number;
  referenceNotEvaluable: number; withoutReference: number;
}
export type Ledger = Record<string, Counts>;

export function fraction(numerator: number, denominator: number) {
  return { numerator, denominator, value: denominator === 0 ? null : numerator / denominator };
}

export function summarize(c: Counts) {
  return {
    ...c,
    evaluableExpected: c.tp + c.fn, evaluableObserved: c.tp + c.fp,
    eligibleObserved: c.observed - c.notEvaluable,
    precision: fraction(c.tp, c.tp + c.fp), recall: fraction(c.tp, c.tp + c.fn),
    f1: fraction(2 * c.tp, 2 * c.tp + c.fp + c.fn),
    abstentionRate: fraction(c.abstentions, c.tp + c.fn),
    absenceRate: fraction(c.missing, c.tp + c.fn),
    duplicateRate: fraction(c.duplicates, c.tp + c.fp),
    incorrectRate: fraction(c.fp, c.tp + c.fp),
  };
}

export function counter(): Counts {
  return { tp: 0, fp: 0, fn: 0, abstentions: 0, notEvaluable: 0, duplicates: 0, missing: 0, expected: 0, observed: 0, excluded: 0,
    excludedRegions: 0, outsideCoverage: 0, positionUnavailable: 0, referenceNotEvaluable: 0, withoutReference: 0 };
}

type Expected = { readonly id: string; readonly at: Box };
type Produced = { readonly anchor: string; readonly at: Box | null };
type Identity = 'CONFIRMED' | 'REJECTED' | 'INDETERMINATE' | 'ABSENT' | 'NOT_EVALUABLE';
const emptyBody = sha256('');

function qualifyContext(gold: Reference['contexts'][number], actual: ObservedContext, inspected: boolean) {
  const reasons: string[] = [];
  const referenceHash = gold.body?.normalized;
  const bodyObserved = actual.body.omitted === 0 && actual.body.sources.length > 0 && actual.body.normalized !== emptyBody;
  const bodyReferenced = referenceHash !== undefined && referenceHash !== emptyBody;
  if (inspected && gold.delimiter !== undefined && actual.delimiter !== gold.delimiter) reasons.push('DELIMITER_MISMATCH');
  if (inspected && bodyReferenced && bodyObserved && referenceHash !== actual.body.normalized) reasons.push('BODY_MISMATCH');
  if (actual.state === 'CONFLICT') reasons.push('CONTEXT_CONFLICT');
  const contradicted = reasons.length > 0;
  if (actual.body.omitted) reasons.push('BODY_TRUNCATED');
  else if (!bodyObserved) reasons.push('BODY_UNOBSERVABLE');
  if (actual.state === 'AMBIGUOUS' || actual.state === 'INCOMPLETE') reasons.push(actual.state);
  if (!bodyReferenced || !inspected) reasons.push('INSUFFICIENT_ORIGIN_REFERENCE');
  return { state: contradicted ? 'REJECTED' as const :
    reasons.length ? 'INDETERMINATE' as const : 'CONFIRMED' as const, reasons };
}

function isDistinctTarget(prediction: ObservedQuestion | null | undefined,
  expected: readonly Reference['questions'][number][], isExcluded: (at: Box) => readonly Box[]): boolean {
  if (!prediction) return false;
  const { at, number } = prediction;
  if (!at || !number || !/^\d{1,12}$/u.test(number) || Number(number) === 0 ||
      !boxSchema.safeParse(at).success || isExcluded(at).length) return false;
  const language = prediction.language;
  const knownLanguage = (prediction.languageState === 'RESOLVED' && (language === 'INGLES' || language === 'ESPANHOL')) ||
    (prediction.languageState === 'NOT_APPLICABLE' && language === 'NOT_APPLICABLE');
  return expected.every(question => !overlaps(at, question.at) &&
    (Number(number) !== Number(question.number) || (knownLanguage && language !== question.language)));
}

function markerPoint(marker: Box) {
  return { x: marker.left + Math.min((marker.right - marker.left) / 2, EVALUATION_PARAMETERS.markerInset),
    y: (marker.top + marker.bottom) / 2 };
}

function indexPositions<T>(items: readonly T[], boxOf: (item: T) => Box) {
  const size = EVALUATION_PARAMETERS.positionGrid;
  const cell = (value: number) => Math.min(size - 1, Math.floor(value * size));
  const key = (page: number, row: number, column: number) => ((page - 1) * size + row) * size + column;
  const grid = new Map<number, T[]>();
  for (const item of items) {
    const box = boxOf(item);
    for (let row = cell(box.top); row <= cell(box.bottom); row++) {
      for (let column = cell(box.left); column <= cell(box.right); column++) {
        const coordinate = key(box.page, row, column);
        const bucket = grid.get(coordinate) ?? [];
        bucket.push(item);
        grid.set(coordinate, bucket);
      }
    }
  }
  return (marker: Box) => {
    const { x, y } = markerPoint(marker);
    const bucket = grid.get(key(marker.page, cell(y), cell(x)));
    return bucket?.filter(item => {
      const box = boxOf(item);
      return x >= box.left && x < box.right && y >= box.top && y < box.bottom;
    }) ?? [];
  };
}

function match<Gold extends Expected, Prediction extends Produced>(
  expected: readonly Gold[], actual: readonly Prediction[], coverage: readonly number[], exclusions: readonly Box[], counts: Counts,
  retainedOnly = false,
) {
  counts.expected += expected.length;
  counts.observed += actual.length;
  const covered = new Set(coverage);
  const excludedAt = indexPositions(exclusions, box => box);
  const expectedAt = indexPositions(expected, unit => unit.at);
  const reasons: Record<string, number> = {};
  const claims = new Map<Gold, Prediction[]>();
  const ambiguous = new Set<Gold>();
  const rejected: { reason: string; anchor: string }[] = [];
  let omittedRejected = 0;
  const reject = (reason: string, anchor: string) => {
    reasons[reason] = (reasons[reason] ?? 0) + 1;
    if (rejected.length < EVALUATION_PARAMETERS.issues) rejected.push({ reason, anchor });
    else omittedRejected++;
  };
  const anchorCounts = new Map<string, number>();
  for (const prediction of actual) anchorCounts.set(prediction.anchor, (anchorCounts.get(prediction.anchor) ?? 0) + 1);
  for (const prediction of actual) {
    const at = prediction.at;
    const repeated = (anchorCounts.get(prediction.anchor) ?? 0) > 1;
    const validPosition = at && boxSchema.safeParse(at).success;
    const inExclusion = validPosition && excludedAt(at).length > 0;
    if (!validPosition || inExclusion) {
      counts.notEvaluable++;
      if (inExclusion) counts.excluded++;
      else counts.positionUnavailable++;
      reject(inExclusion ? 'EXCLUDED_REGION' : 'POSITION_UNASSESSABLE', prediction.anchor);
      continue;
    }
    const candidates = expectedAt(at);
    if (repeated && (candidates.length || covered.has(at.page))) {
      for (const candidate of candidates) ambiguous.add(candidate);
      counts.fp++;
      counts.duplicates++;
      reject('REPEATED_ANCHOR', prediction.anchor);
    } else if (candidates.length === 1) {
      const group = claims.get(candidates[0]) ?? [];
      group.push(prediction);
      claims.set(candidates[0], group);
    } else if (candidates.length > 1) {
      for (const candidate of candidates) ambiguous.add(candidate);
      counts.fp++;
      reject('COMPETING_REFERENCES', prediction.anchor);
    } else if (covered.has(at.page)) {
      counts.fp++;
      reject('SPURIOUS_POSITION', prediction.anchor);
    } else {
      counts.notEvaluable++;
      counts.outsideCoverage++;
      reject('OUTSIDE_COVERAGE', prediction.anchor);
    }
  }
  const pairs: { gold: Gold; prediction: Prediction }[] = [];
  const unmatched: Gold[] = [];
  const abstained = new Set<Gold>();
  for (const gold of expected) {
    const group = claims.get(gold) ?? [];
    if (group.length === 1 && !ambiguous.has(gold)) {
      counts.tp++;
      pairs.push({ gold, prediction: group[0] });
    } else {
      counts.fn++;
      unmatched.push(gold);
      if (!retainedOnly && group.length === 0 && !ambiguous.has(gold)) counts.missing++;
      else { counts.abstentions++; abstained.add(gold); }
      counts.fp += group.length;
      counts.duplicates += Math.max(0, group.length - 1);
      for (const item of group) reject('COMPETING_PREDICTIONS', item.anchor);
    }
  }
  return { pairs, unmatched, abstained, rejected, omittedRejected, reasons,
    repeatedAnchors: [...anchorCounts.values()].filter(count => count > 1).length,
    repeatedRecords: [...anchorCounts.values()].reduce((sum, count) => sum + (count > 1 ? count : 0), 0) };
}

export function compareReference(reference: Reference, observed: Observation) {
  const counts: Ledger = {};
  const issues: { metric: string; id: string; reason: string }[] = [];
  let omittedIssues = 0;
  const reasonTotals: Record<string, number> = {};
  const integrity: Record<string, { repeatedAnchors: number; repeatedRecords: number }> = {};
  const metric = (key: string) => counts[key] ?? (counts[key] = counter());
  const issue = (key: string, id: string, reason: string) => {
    if (issues.length < EVALUATION_PARAMETERS.issues) issues.push({ metric: key, id, reason });
    else omittedIssues++;
  };
  const finding = (key: string, id: string, reason: string) => {
    const code = key + '.' + reason;
    reasonTotals[code] = (reasonTotals[code] ?? 0) + 1;
    issue(key, id, reason);
  };

  function check(key: string, id: string, expected: unknown, retrieved: unknown, uncertain = false) {
    const c = metric(key);
    c.expected += Number(expected !== undefined);
    c.observed += Number(retrieved != null);
    if (expected === undefined) {
      c.withoutReference++;
      c.notEvaluable += Number(retrieved != null);
    }
    else if (retrieved == null || uncertain) {
      c.fn++; c.abstentions++;
      issue(key, id, 'ABSTAINED');
    } else if (expected === retrieved) c.tp++;
    else {
      c.fp++; c.fn++;
      issue(key, id, 'MISMATCH');
    }
  }

  function compareText(
    scope: string, id: string, expected: Reference['questions'][number]['statement'],
    produced: Observation['questions'][number]['statement'] | undefined,
  ) {
    check(scope + '.exact', id, expected?.exact, produced?.exact, Boolean(produced?.omitted));
    check(scope + '.normalized', id, expected?.normalized, produced?.normalized, Boolean(produced?.omitted));
    if (expected && produced && !produced.omitted) {
      if (expected.exact !== produced.exact && expected.normalized === produced.normalized) issue(scope, id, 'FORMATTING_ONLY');
      if (produced.sources.some(box => !expected.sources.some(region => overlaps(box, region)))) {
        issue(scope, id, 'FRAGMENT_OUTSIDE_REFERENCE_REGION');
      }
    }
    check(scope + '.geometric-proximity', id, expected ? true : undefined,
      produced?.sources.length ? produced.sources.every(box => expected?.sources.some(region => overlaps(region, box))) : undefined,
      Boolean(produced?.omitted));
  }

  function compareSet(
    key: string, id: string, expected: readonly string[] | undefined, actual: readonly string[], pending: readonly string[] = [],
  ) {
    const c = metric(key);
    c.expected += expected?.length ?? 0;
    c.observed += actual.length + pending.length;
    c.notEvaluable += pending.length;
    if (!expected) { c.withoutReference++; c.notEvaluable += actual.length; return; }
    const remaining = new Set(expected);
    const seen = new Set<string>();
    for (const value of actual) {
      if (remaining.delete(value)) c.tp++;
      else {
        c.fp++;
        if (seen.has(value)) c.duplicates++;
        issue(key, id, 'EXTRA_OR_DUPLICATE');
      }
      seen.add(value);
    }
    for (const value of new Set(pending)) if (remaining.delete(value)) {
      c.fn++;
      c.abstentions++;
      issue(key, id, 'ABSTAINED');
    }
    c.fn += remaining.size;
    c.missing += remaining.size;
    for (const _ of remaining) issue(key, id, 'MISSING');
  }

  const exclusions = (kind: Reference['exclusions'][number]['kind']) =>
    reference.exclusions.filter(entry => entry.kind === kind).map(entry => entry.at);
  const tally = <Gold extends Expected, Prediction extends Produced>(
    kind: 'questions' | 'contexts' | 'sections', expected: readonly Gold[], actual: readonly Prediction[],
    coverage: readonly number[], retainedOnly = false,
  ) => {
    const c = metric(kind);
    c.excludedRegions += exclusions(kind).length;
    const result = match(expected, actual, coverage, exclusions(kind), c, retainedOnly);
    for (const unit of result.unmatched) issue(kind, unit.id, 'UNMATCHED_REFERENCE');
    for (const entry of result.rejected) issue(kind, entry.anchor, entry.reason);
    omittedIssues += result.omittedRejected;
    for (const [reason, total] of Object.entries(result.reasons)) reasonTotals[kind + '.' + reason] = total;
    integrity[kind] = { repeatedAnchors: result.repeatedAnchors, repeatedRecords: result.repeatedRecords };
    return result;
  };

  check('recognition.status', reference.document, reference.detection?.status, observed.status);
  check('recognition.day', reference.document, reference.detection?.day, observed.day, observed.day === 'UNDETERMINED');
  compareSet('recognition.areas', reference.document, reference.detection?.areas, observed.areas);
  for (const [key, value] of Object.entries(reference.detection?.metadata ?? {})) {
    check('metadata.' + key, reference.document, value, observed.metadata[key]);
  }
  const positionalAnchors = new Map<string, string>();
  const targetIdentity = new Map<string, Identity>();
  const identityStates = { confirmed: 0, rejected: 0, indeterminate: 0, unmatched: 0,
    positionalAbstentions: 0, missing: 0 };
  const questions = observed.questions.filter(question => question.kind !== 'ESSAY_SECTION');
  const positional = tally('questions', reference.questions, questions, reference.coverage.questions);
  const identity = counts['question.identity'] = { ...counts.questions };
  const labelEvidence = { schematic: 0, declaredReviewed: 0, unavailable: 0 };
  for (const question of reference.questions) {
    if (!question.options) labelEvidence.unavailable++;
    else labelEvidence[reference.coverageEvidence?.alternativeLabels === 'REVIEWED' ? 'declaredReviewed' : 'schematic'] += question.options.length;
  }
  identityStates.unmatched = positional.unmatched.length;
  identityStates.positionalAbstentions = counts.questions.abstentions;
  identityStates.missing = counts.questions.missing;
  const labels = (gold: Reference['questions'][number]) => gold.options?.map(option => option.label);
  for (const gold of positional.unmatched) {
    targetIdentity.set(gold.id, positional.abstained.has(gold) ? 'NOT_EVALUABLE' : 'ABSENT');
    compareSet('option.label.integral', gold.id, labels(gold), []);
    compareSet('option.label.integral.identity', gold.id, labels(gold), []);
  }
  for (const { gold, prediction } of positional.pairs) {
    const number = prediction.number === null ? null : Number(prediction.number);
    const wrong = (number !== null && number !== Number(gold.number)) ||
      (prediction.language !== null && prediction.language !== gold.language);
    const confirmed = !wrong && number !== null && prediction.language !== null;
    targetIdentity.set(gold.id, wrong ? 'REJECTED' : confirmed ? 'CONFIRMED' : 'INDETERMINATE');
    if (!confirmed) {
      identity.tp--;
      identity.fn++;
      if (wrong) {
        identity.fp++;
        identityStates.rejected++;
      } else {
        identity.abstentions++;
        identityStates.indeterminate++;
      }
      issue('question.identity', gold.id, wrong ? 'IDENTITY_MISMATCH' : 'ABSTAINED');
    }
    if (confirmed) identityStates.confirmed++;
    positionalAnchors.set(prediction.anchor, gold.id);
    check('question.number', gold.id, Number(gold.number), prediction.number === null ? null : Number(prediction.number));
    check('question.spelling', gold.id, gold.number, prediction.number);
    check('question.language.' + gold.language, gold.id, gold.language, prediction.language);
    check('question.area', gold.id, gold.area, prediction.area);
    check('question.day', gold.id, gold.day, prediction.day);
    check('question.completeness', gold.id, gold.textualStructure, prediction.structure);
    compareText('statement', gold.id, gold.statement, prediction.statement);
    compareSet('question.continuity', gold.id, gold.continuationPages?.map(String), prediction.pages.map(String));
    const observedLabels = prediction.options.map(option => option.label);
    compareSet('option.label', gold.id, labels(gold), observedLabels);
    compareSet('option.label.integral', gold.id, labels(gold), observedLabels);
    compareSet('option.label.integral.identity', gold.id, labels(gold), confirmed ? observedLabels : [],
      !confirmed && !wrong ? observedLabels : []);
    if (confirmed) {
      compareSet('option.label.identity', gold.id, labels(gold), observedLabels);
      compareText('statement.identity', gold.id, gold.statement, prediction.statement);
      check('option.order.identity', gold.id, labels(gold)?.join(''),
        observedLabels.length ? observedLabels.join('') : null);
    }
    check('option.order', gold.id, gold.options?.map(option => option.label).join(''),
      prediction.options.length ? prediction.options.map(option => option.label).join('') : null);
    for (const option of gold.options ?? []) {
      const candidates = prediction.options.filter(actual => actual.label === option.label);
      const content = candidates.length === 1 && candidates[0].status === 'IDENTIFIED' ? candidates[0].text : undefined;
      compareText('option.text', gold.id + ':' + option.label, option.text, content);
      if (confirmed) compareText('option.text.identity', gold.id + ':' + option.label, option.text, content);
    }
  }
  const truncated = observed.omitted.detectorEvidence > 0;
  for (const { gold, prediction } of tally('sections', reference.sections, observed.sections, reference.coverage.sections, truncated).pairs) {
    check('section.kind', gold.id, gold.kind, prediction.kind);
    check('section.value', gold.id, gold.value, prediction.value);
  }
  const origins = tally('contexts', reference.contexts, observed.contexts, reference.coverage.contexts);
  const originStates: Record<Identity, number> = { CONFIRMED: 0, REJECTED: 0, INDETERMINATE: 0, ABSENT: 0, NOT_EVALUABLE: 0 };
  const linkMetrics = ['context.links.position', 'context.links', 'context.linguistic-compatibility'] as const;
  for (const key of linkMetrics) { metric(key); metric(key + '.integral'); }
  for (const gold of origins.unmatched) {
    const state = origins.abstained.has(gold) ? 'NOT_EVALUABLE' : 'ABSENT';
    originStates[state]++;
    for (const key of linkMetrics) {
      const integral = key + '.integral';
      const c = metric(integral);
      if (!gold.targets) c.withoutReference++;
      for (const link of gold.targets ?? []) {
        if (key === 'context.linguistic-compatibility' && link.linguisticCompatibility === undefined) {
          c.withoutReference++;
          c.referenceNotEvaluable++;
          continue;
        }
        c.expected++;
        c.fn++;
        if (state === 'ABSENT') c.missing++;
        else c.abstentions++;
        finding(integral, gold.id + ':' + link.question, 'ORIGIN_' + state);
        const target = targetIdentity.get(link.question);
        if (target !== 'CONFIRMED') finding(integral, gold.id + ':' + link.question, 'TARGET_' + target);
      }
    }
  }
  const pairedOrigins = new Set(origins.pairs.map(pair => pair.prediction));
  const annotatedQuestions = new Map(reference.questions.map(question => [question.id, question]));
  const uniqueTarget = new Map<string, ObservedQuestion | null>();
  for (const question of questions) {
    uniqueTarget.set(question.anchor, uniqueTarget.has(question.anchor) ? null : question);
  }
  const excludedTargetAt = indexPositions(exclusions('questions'), box => box);
  const compatibilityCount = (context: ObservedContext) => new Set(context.targets.flatMap(target =>
    target.linguisticCompatibility !== null ? [target.anchor] : [])).size;
  const coveredContexts = new Set(reference.coverage.contexts);
  const excludedContextAt = indexPositions(exclusions('contexts'), box => box);
  const referenceContextAt = indexPositions(reference.contexts, context => context.at);
  for (const prediction of observed.contexts) {
    if (pairedOrigins.has(prediction)) continue;
    const at = prediction.at;
    const positioned = at && boxSchema.safeParse(at).success;
    const excluded = positioned && excludedContextAt(at).length > 0;
    const nearReference = positioned && referenceContextAt(at).length > 0;
    const outside = positioned && !excluded && !nearReference && !coveredContexts.has(at.page);
    const spurious = positioned && !excluded && !nearReference && coveredContexts.has(at.page);
    for (const key of linkMetrics) {
      const c = metric(key + '.integral');
      const total = key === 'context.linguistic-compatibility'
        ? compatibilityCount(prediction) : prediction.targets.length;
      c.observed += total;
      if (spurious && key !== 'context.linguistic-compatibility') c.fp += total;
      else c.notEvaluable += total;
      if (outside) c.outsideCoverage += total;
      if (excluded) c.excluded += total;
      if (!positioned) c.positionUnavailable += total;
      if (total) finding(key + '.integral', prediction.anchor, spurious ? 'SPURIOUS_ORIGIN' : 'UNPAIRED_ORIGIN');
    }
  }
  for (const { gold, prediction } of origins.pairs) {
    compareText('context.body', gold.id, gold.body, prediction.body);
    check('context.delimiter', gold.id, gold.delimiter, prediction.delimiter);
    compareSet('context.continuity', gold.id, gold.continuationPages?.map(String), prediction.pages.map(String));
    const origin = qualifyContext(gold, prediction, reference.provenance.state !== 'AUXILIARY');
    originStates[origin.state]++;
    for (const reason of origin.reasons) finding('context.origin', gold.id, reason);
    const expectedTargets = gold.targets?.map(target => target.question);
    const actualTargets = prediction.targets.map(target => positionalAnchors.get(target.anchor) ?? 'unmatched:' + target.anchor);
    compareSet('context.links.position', gold.id, expectedTargets, actualTargets);
    compareSet('context.links.position.integral', gold.id, expectedTargets, actualTargets);
    const actual = new Map<string, { anchor: string; decisions: (string | null)[] }>();
    prediction.targets.forEach((target, index) => {
      const group = actual.get(actualTargets[index]) ?? { anchor: target.anchor, decisions: [] };
      group.decisions.push(target.linguisticCompatibility);
      actual.set(actualTargets[index], group);
    });
    const expected = new Map(gold.targets?.map(target => [target.question, target]));
    const completeTargets = reference.protocol === EVALUATION_PROTOCOL && gold.targetsCoverage === 'COMPLETE';
    const expectedQuestions = expectedTargets?.map(id => annotatedQuestions.get(id)) ?? [];
    const distinctTargets = new Set<string>();
    if (completeTargets && origin.state === 'CONFIRMED' && expectedQuestions.every(question => question !== undefined)) {
      for (const [id, group] of actual) {
        if (!expected.has(id) && isDistinctTarget(uniqueTarget.get(group.anchor), expectedQuestions, excludedTargetAt)) {
          distinctTargets.add(id);
        }
      }
    }
    for (const suffix of ['', '.integral']) {
      const key = 'context.links' + suffix;
      const compatibility = 'context.linguistic-compatibility' + suffix;
      const c = metric(key);
      const lc = metric(compatibility);
      c.observed += prediction.targets.length;
      if (!gold.targets) {
        c.withoutReference++;
        c.notEvaluable += prediction.targets.length;
        lc.withoutReference++;
        const observed = compatibilityCount(prediction);
        lc.observed += observed;
        lc.notEvaluable += observed;
        continue;
      }
      for (const [id, { decisions: group }] of actual) {
        if (group.length > 1) finding(key, gold.id + ':' + id, 'DUPLICATE_RELATION');
        if (expected.has(id)) continue;
        const target = targetIdentity.get(id);
        const rejected = origin.state === 'REJECTED' || target === 'REJECTED';
        const outsideCompleteList = distinctTargets.has(id);
        if (rejected || outsideCompleteList) {
          c.fp += group.length;
          c.duplicates += group.length - 1;
        }
        else c.notEvaluable += group.length;
        if (group.some(value => value !== null)) {
          lc.observed++;
          lc.notEvaluable++;
        }
        finding(key, gold.id + ':' + id, rejected ? 'UNEXPECTED_RELATION_REJECTED_ENDPOINT' :
          outsideCompleteList ? 'UNEXPECTED_RELATION_OUTSIDE_COMPLETE_LIST' :
            origin.state !== 'CONFIRMED' ? 'UNEXPECTED_RELATION_ORIGIN_INDETERMINATE' :
              completeTargets ? 'UNEXPECTED_RELATION_TARGET_INDETERMINATE' : 'UNEXPECTED_RELATION_COVERAGE_UNPROVEN');
      }
      for (const link of expected.values()) {
        const id = gold.id + ':' + link.question;
        const group = actual.get(link.question)?.decisions ?? [];
        const target = targetIdentity.get(link.question);
        const rejected = origin.state === 'REJECTED' || target === 'REJECTED';
        const absent = target === 'ABSENT' || group.length === 0;
        const uncertain = origin.state === 'INDETERMINATE' || target === 'INDETERMINATE' || target === 'NOT_EVALUABLE';
        const confirmed = !rejected && !absent && !uncertain;
        const abstained = !rejected && target !== 'ABSENT' && uncertain;
        c.expected++;
        if (confirmed) { c.tp++; c.fp += group.length - 1; c.duplicates += group.length - 1; }
        else {
          c.fn++;
          if (rejected) { c.fp += group.length; c.duplicates += Math.max(0, group.length - 1); }
          else if (abstained) { c.abstentions++; c.notEvaluable += group.length; }
          else c.missing++;
          if (origin.state !== 'CONFIRMED') finding(key, id, 'ORIGIN_' + origin.state);
          if (target !== 'CONFIRMED') finding(key, id, 'TARGET_' + target);
          if (!group.length) finding(key, id, 'RELATION_MISSING');
        }
        const decisions = new Set(group.filter(value => value !== null));
        const conflict = decisions.size > 1;
        if (conflict) finding(compatibility, id, 'CONFLICTING_COMPATIBILITY');
        const decision = confirmed && !conflict && !group.includes(null) ? group[0] : null;
        if (link.linguisticCompatibility === undefined) lc.referenceNotEvaluable++;
        if (confirmed || abstained) {
          const pending = decision === 'PENDING' && link.linguisticCompatibility !== undefined && link.linguisticCompatibility !== 'PENDING';
          check(compatibility, id, link.linguisticCompatibility, decision, pending);
          if (pending) lc.notEvaluable++;
          if (decision === null && decisions.size) { lc.observed++; lc.notEvaluable++; }
        } else {
          if (decisions.size) { lc.observed++; lc.notEvaluable++; }
          if (link.linguisticCompatibility === undefined) lc.withoutReference++;
          else {
            lc.expected++;
            lc.fn++;
            if (!rejected) lc.missing++;
            finding(compatibility, id, rejected ? 'ENDPOINT_REJECTED' : 'RELATION_MISSING');
          }
        }
      }
    }
  }

  for (const dimension of ['visual.detection', 'visual.location', 'visual.reference', 'visual.association', 'visual.exact-owner']) {
    const c = metric(dimension);
    c.expected = reference.visuals.length;
    c.referenceNotEvaluable = reference.visuals.length;
    c.excludedRegions = exclusions('visuals').length;
  }
  counts['option.label'] ??= counter();
  counts['option.label.integral'] ??= counter();
  counts['option.label.identity'] ??= counter();
  counts['option.label.integral.identity'] ??= counter();
  const languageStates: Record<string, number> = {};
  const byNumber = new Map<number, Map<string, string | null>>();
  for (const question of questions) {
    languageStates[question.languageState] = (languageStates[question.languageState] ?? 0) + 1;
    const number = Number(question.number);
    if (question.number === null || !Number.isSafeInteger(number) || number < 1) continue;
    const anchors = byNumber.get(number) ?? new Map<string, string | null>();
    const prior = anchors.get(question.anchor);
    anchors.set(question.anchor, prior === undefined || prior === question.language ? question.language : null);
    byNumber.set(number, anchors);
  }
  const numberCollisions = { crossVariant: 0, repeatedClassification: 0, withUncertainty: 0 };
  for (const anchors of byNumber.values()) {
    if (anchors.size < 2) continue;
    const languages = [...anchors.values()];
    if (languages.includes('INGLES') && languages.includes('ESPANHOL')) numberCollisions.crossVariant++;
    if (languages.includes(null)) numberCollisions.withUncertainty++;
    const classified = languages.filter(language => language !== null);
    if (new Set(classified).size !== classified.length) numberCollisions.repeatedClassification++;
  }
  return {
    counts, issues, omittedIssues, reasonTotals, integrity, identityStates, originStates, numberCollisions, labelEvidence,
    exclusions: reference.exclusions,
    review: fraction(observed.questions.length, observed.questions.length),
    languageStates,
    unassessedCoverage: { sectionEvidenceTruncated: truncated, visualSupport: observed.visualSupport },
  };
}
