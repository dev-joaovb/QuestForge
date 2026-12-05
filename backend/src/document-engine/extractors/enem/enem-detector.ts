import type { DocumentDetectionStatus } from '../../contracts/index.ts';
import type {
  CrossPageBoundary, CrossPageEvidence, CrossPageQuestionAnchor, SharedContextConsolidation, SharedContextLine,
} from '../../segmentation/index.ts';
import { questionNumber } from '../../segmentation/shared-context-references.ts';
import { inspectSegmentationOrder } from '../../segmentation/question-segmentation-input.ts';
import { DOCUMENT_VALIDATION_LIMITS as LIMITS } from '../../validators/document-validation-limits.ts';
import { buildEnemDetectionContract } from './enem-detection-contract.ts';
import { enemLocation, enemMarkerText, inspectEnemSource } from './enem-detection-input.ts';
import type {
  EnemArea, EnemDetectionOptions, EnemDiagnostic, EnemEvidence, EnemLanguage, EnemLocation,
  EnemMetadataField, EnemMetadataKey, EnemMetadataObservation, EnemNature, EnemStructuralDetection,
} from './enem-detection.types.ts';
import {
  compatibleFragments, headingText, readArea, readExamTitle, readLanguage, readMetadata, readNature, REFERENCE_AREAS,
} from './enem-structure.ts';

const MAX_ENEM_EVIDENCE = 5_000;
const metadataKeys: readonly EnemMetadataKey[] = ['year', 'bookletColor', 'bookletNumber', 'applicationDay', 'institution', 'variant'];
const contextualMention = /\b(?:ENEM|EXAME NACIONAL DO ENSINO M[EÉ]DIO)\b/iu;
const incompatibleNatures = new Set<EnemNature>(['PREPARATORY', 'ANSWER_KEY', 'ADMINISTRATIVE', 'EDITORIAL', 'OTHER_EXAM']);
const foreignInstruction = /^(?:(?:ATENCAO\s+)?(?:RESPONDA|ESCOLHA|ASSINALE|VOCE DEVERA RESPONDER|OPCAO DE))\b.{0,180}\bLINGUA ESTRANGEIRA\b/u;
const examInstruction = /^(?:LEIA ATENTAMENTE AS INSTRUCOES|CONFIRA SE (?:O|ESTE) CADERNO|PREENCHA O CARTAO[- ]RESPOSTA)\b/u;
const essayInstruction = /^(?:INSTRUCOES PARA (?:A )?REDACAO|TEXTOS MOTIVADORES?|TEXTO [IVX]+)$/u;
const essayHeading = /^(?:PROPOSTA DE REDACAO|REDACAO)$/u;
const sectionInterruptions = new Set<CrossPageEvidence>([
  'PAGE_GAP', 'UNRELIABLE_ORDER', 'EMPTY_PAGE', 'INCOMPATIBLE_LAYOUT', 'CONTRADICTORY_CUE',
  'INDEPENDENT_SECTION', 'EXPLICIT_END', 'AMBIGUOUS_PREFIX', 'INVALID_STRATEGY',
]);

interface MetadataState {
  readonly observations: EnemMetadataObservation[];
  readonly values: Set<string>;
  conflictOnPage: boolean;
}

interface ObjectiveEvidence {
  readonly alignedNumber: number | null;
  alternatives: number;
  followsReferenceOrder: boolean;
}

function interruptsSection(boundary: CrossPageBoundary): boolean {
  if (boundary.toPage !== boundary.fromPage + 1 || boundary.evidence.some(item => sectionInterruptions.has(item)) ||
      boundary.suspension === 'SPATIAL_INTERRUPTION') return true;
  if (boundary.decision === 'CONTINUED') {
    return boundary.prefixStop !== undefined && boundary.prefixStop !== 'NEW_QUESTION';
  }
  // Encerrar ou suspender uma questão por si só não encerra a área do caderno.
  return boundary.decision === 'AMBIGUOUS' || boundary.evidence.includes('LAYOUT_CHANGED') ||
    (boundary.decision === 'REJECTED' && boundary.evidence.includes('CUSTOM_EVIDENCE'));
}

function unowned(line: SharedContextLine): boolean {
  return line.pieces.every(({ owner }) => owner.kind === 'UNASSOCIATED' || owner.kind === 'PERIPHERAL');
}

function metadataField(state: MetadataState | undefined, allowMultiple: boolean): EnemMetadataField {
  if (!state) return { status: 'ABSENT', value: null, observations: [] };
  if (state.values.size === 1) return { status: 'RESOLVED', value: state.values.values().next().value!,
    observations: state.observations };
  return { status: allowMultiple ? 'OBSERVED_MULTIPLE' : 'CONFLICTING', value: null, observations: state.observations };
}

function resolveNature(natures: ReadonlySet<EnemNature>): EnemNature {
  const negatives = [...natures].filter(value => incompatibleNatures.has(value));
  if (negatives.length > 1 || (negatives.length && natures.size > 1)) return 'CONFLICTING';
  return negatives[0] ?? (natures.has('SIMULATION') ? 'SIMULATION' : natures.has('EXAM') ? 'EXAM' : 'UNDETERMINED');
}

function labelRange(text: string, line: SharedContextLine) {
  const start = text.search(/\S/u);
  return enemLocation(line, { start: Math.max(0, start), end: text.trimEnd().length });
}

export interface EnemStructureObserver {
  question(anchor: CrossPageQuestionAnchor, observation: {
    readonly number: number | null;
    readonly marker: EnemLocation;
    readonly area: EnemEvidence | null;
    readonly day: 1 | 2 | null;
    readonly conflict: boolean;
    readonly essay: boolean;
    readonly foreign: EnemEvidence | null;
  }): void;
  section(evidence: EnemEvidence): void;
  essayLine(line: SharedContextLine): void;
}

/** Reconhecimento estrutural sobre uma visão consolidada, sem produzir extrações. */
export function detectEnemStructure(
  source: SharedContextConsolidation, options: EnemDetectionOptions = {},
): EnemStructuralDetection {
  return inspectEnemStructure(source, options);
}

/** Eventos estruturais são entregues à extração antes dos limites de retenção. */
export function inspectEnemStructure(
  source: SharedContextConsolidation, options: EnemDetectionOptions, observer?: EnemStructureObserver,
): EnemStructuralDetection {
  const { pages, questions } = inspectEnemSource(source);
  const evidence: EnemEvidence[] = [];
  const diagnostics: EnemDiagnostic[] = [];
  let omittedEvidenceCount = 0;
  let omittedDiagnosticCount = 0;
  const metadata = new Map<EnemMetadataKey, MetadataState>();
  const natures = new Set<EnemNature>();
  const areas = new Set<EnemArea>();
  const alignedAreas = new Set<EnemArea>();
  const alignedNumbers = new Set<number>();
  const numbers = new Set<number>();
  const languageNumbers = new Map<number, EnemLanguage>();
  const repeatedLanguages = new Set<number>();
  const objective = new Map<CrossPageQuestionAnchor, ObjectiveEvidence>();
  const days = new Map<number, Set<1 | 2>>();
  let area: EnemArea | null = null;
  let language: EnemLanguage | null = null;
  let areaEvidence: EnemEvidence | null = null;
  let languageEvidence: EnemEvidence | null = null;
  let languageInstruction: EnemEvidence | null = null;
  let explicitDay: 1 | 2 | null = null;
  let inEssay = false;
  let hasExamTitle = false;
  let hasBooklet = false;
  let hasMention = false;
  let contradictory = false;
  let dayConflict = false;
  let hasObservableText = false;
  let limitations = false;

  function note(item: EnemDiagnostic): void {
    if (diagnostics.length < LIMITS.MAX_VALIDATION_DIAGNOSTICS) diagnostics.push(item);
    else omittedDiagnosticCount++;
  }

  function add(item: EnemEvidence): boolean {
    if (evidence.length < MAX_ENEM_EVIDENCE) {
      evidence.push(item);
      return true;
    }
    omittedEvidenceCount++;
    return false;
  }

  function section(item: EnemEvidence): void {
    observer?.section(item);
    add(item);
  }

  function supportingDay(day: 1 | 2, location: EnemLocation): void {
    const values = days.get(location.pageNumber) ?? new Set<1 | 2>();
    values.add(day);
    days.set(location.pageNumber, values);
    if (values.size > 1) {
      dayConflict = true;
      contradictory = true;
    }
  }

  function observeMetadata(key: EnemMetadataKey, value: string, location: EnemLocation): void {
    const state = metadata.get(key) ?? { observations: [], values: new Set<string>(), conflictOnPage: false };
    const conflict = key !== 'institution' && key !== 'applicationDay' && state.values.size > 0 && !state.values.has(value);
    if (conflict && state.values.size === 1) note({ code: 'CONFLICTING_METADATA', location, value: key });
    state.values.add(value);
    if (add({ kind: key === 'applicationDay' ? 'APPLICATION_DAY' : key === 'institution' ? 'INSTITUTION' : 'METADATA',
      strength: conflict ? 'CONTRADICTORY' : 'COMPLEMENTARY', locations: [location], value })) {
      state.observations.push({ value, location });
    }
    metadata.set(key, state);
  }

  function collectQuestion(line: SharedContextLine): void {
    for (const piece of line.pieces) {
      const { owner } = piece;
      const location = enemLocation(line, piece.range);
      if (owner.kind === 'QUESTION_MARKER') {
        const question = questions.get(owner.question)!;
        const { originalNumber, evidence: rule } = question.original.source.marker;
        const number = questionNumber(originalNumber);
        if (number === null || rule === 'NUMERIC_PATTERN' || rule === 'AMBIGUOUS_INLINE' || rule === 'EXPLICIT_END') {
          observer?.question(owner.question, { number: null, marker: location, area: null, day: null,
            conflict: false, essay: inEssay, foreign: null });
          continue;
        }
        const markerText = enemMarkerText(line.unit.line.text, piece.range);
        const observedNumber = markerText && /^\s*quest[ãa]o\s+([0-9]+)/iu.exec(markerText)?.[1];
        if (observedNumber !== originalNumber || inEssay) {
          observer?.question(owner.question, { number: observedNumber === originalNumber ? number : null,
            marker: location, area: null, day: null, conflict: false, essay: inEssay, foreign: null });
          continue;
        }

        const regular = number <= 180;
        const reference = area ? REFERENCE_AREAS[area] : null;
        const fitsArea = !!reference && regular && number >= reference.first && number <= reference.last;
        const fitsDay = explicitDay === null || (regular && (number <= 90 ? 1 : 2) === explicitDay);
        const conflict = (regular && !!reference && !fitsArea) || (regular && !fitsDay);
        observer?.question(owner.question, {
          number, marker: location, area: fitsArea || conflict ? areaEvidence : null,
          day: conflict ? null : explicitDay ?? (fitsArea ? reference.day : null), conflict, essay: false,
          foreign: number <= 5 && (area === null || area === 'LINGUAGENS') ? languageEvidence ?? languageInstruction : null,
        });
        if (conflict) {
          contradictory = true;
          dayConflict ||= !fitsDay || (!!reference && (number <= 90 ? 1 : 2) !== reference.day);
          note({ code: 'INCOMPATIBLE_AREA', location, value: area ?? String(explicitDay) });
        }
        if (!regular || conflict) note({ code: 'UNEXPECTED_NUMBER', location, value: originalNumber! });
        if (regular) {
          numbers.add(number);
          if (!conflict) objective.set(owner.question, {
            alignedNumber: fitsArea ? number : null, alternatives: 0, followsReferenceOrder: true,
          });
        }
        if (fitsArea && area && reference) {
          alignedAreas.add(area);
          alignedNumbers.add(number);
          supportingDay(reference.day, location);
        }
        if (language && number <= 5) {
          const observed = languageNumbers.get(number);
          if (observed && observed !== language && !repeatedLanguages.has(number)) {
            repeatedLanguages.add(number);
            note({ code: 'POSSIBLE_FOREIGN_NUMBER_REPEAT', location, value: originalNumber! });
          } else if (!observed) languageNumbers.set(number, language);
        }
        add({ kind: 'QUESTION_MARKER', strength: conflict ? 'CONTRADICTORY' : regular ? 'STRONG' : 'INSUFFICIENT',
          locations: [location], value: originalNumber!, question: owner.question, questionEvidence: rule });
      } else if (owner.kind === 'ALTERNATIVE_MARKER') {
        const observed = objective.get(owner.question);
        if (!observed || inEssay) continue;
        const label = owner.marker!.labelRange;
        const value = line.unit.line.text.slice(label.start, label.end);
        observed.followsReferenceOrder &&= value.toUpperCase() === 'ABCDE'[observed.alternatives];
        observed.alternatives++;
        if (/^[A-E]$/iu.test(value)) {
          add({ kind: 'ALTERNATIVE_MARKER', strength: 'COMPLEMENTARY', locations: [location], value, question: owner.question });
        }
      }
    }
  }

  function resetSection(): void {
    area = null;
    language = null;
    areaEvidence = null;
    languageEvidence = null;
    languageInstruction = null;
    languageNumbers.clear();
    inEssay = false;
  }

  for (const [pageIndex, { page, pageNumber, observable, unresolved }] of pages.entries()) {
    const incoming = source.source.boundaries[pageIndex - 1];
    const previous = pages[pageIndex - 1];
    if (incoming && (interruptsSection(incoming) || !observable || unresolved || !previous.observable || previous.unresolved)) {
      resetSection();
    }
    hasObservableText ||= observable;
    limitations ||= !observable || unresolved;
    if (!observable) note({ code: 'LIMITED_OBSERVABILITY', pageNumber });
    if (unresolved) note({ code: 'UNRESOLVED_ORDER', pageNumber });
    const boundary = source.source.boundaries[pageIndex];
    if (boundary?.suspension) note({ code: 'UPSTREAM_SUSPENSION', pageNumber, value: boundary.suspension });
    const ambiguousMarkers = new Map<SharedContextLine['unit'], { readonly range: EnemLocation['range'];
      readonly originalNumber: string; readonly rule: NonNullable<EnemEvidence['questionEvidence']> }>();
    for (const entry of page.source.source.ambiguous) {
      if (entry.kind !== 'LINE' || !entry.marker?.originalNumber || entry.marker.evidence === 'EXPLICIT_END') continue;
      ambiguousMarkers.set(entry.unit, { range: entry.marker.range, originalNumber: entry.marker.originalNumber,
        rule: entry.marker.evidence });
    }

    const explicitOnPage = new Set<1 | 2>();
    const reading = page.source.source.source;
    const order = reading.bands.some(band => band.localOnly) ? inspectSegmentationOrder(reading) : undefined;
    for (let index = 0; index < page.lines.length; index++) {
      const line = page.lines[index];
      if (index > 0 && order?.crossesLocalScope(page.lines[index - 1].unit.line, line.unit.line)) resetSection();
      const original = line.unit.line.text;
      const location = labelRange(original, line);
      const heading = headingText(line);
      const possible = ambiguousMarkers.get(line.unit);
      if (possible) {
        const markerText = enemMarkerText(original, possible.range);
        // O reconhecedor genérico preserva a grafia do número, mas não expõe seu intervalo.
        if (!markerText?.match(/[0-9]+/gu)?.includes(possible.originalNumber)) {
          note({ code: 'INVALID_MARKER_RANGE', location });
        } else {
          add({ kind: 'POSSIBLE_QUESTION_MARKER', strength: 'INSUFFICIENT', locations: [enemLocation(line, possible.range)],
            value: possible.originalNumber, questionEvidence: possible.rule });
        }
      }
      // Metadados ficam restritos ao cabeçalho inicial e à periferia já classificada.
      const cover = unowned(line) && (index < 24 || line.pieces[0].owner.kind === 'PERIPHERAL');
      const matchedArea = readArea(page.lines, index);
      if (matchedArea) {
        area = matchedArea.area;
        inEssay = false;
        language = null;
        languageEvidence = null;
        if (area !== 'LINGUAGENS') languageInstruction = null;
        areas.add(area);
        const day = REFERENCE_AREAS[area].day;
        const conflict = explicitDay !== null && explicitDay !== day;
        contradictory ||= conflict;
        dayConflict ||= conflict;
        if (conflict) note({ code: 'INCOMPATIBLE_AREA', location, value: area });
        areaEvidence = { kind: 'AREA', strength: conflict ? 'CONTRADICTORY' : 'STRONG',
          locations: matchedArea.lines.map(part => labelRange(part.unit.line.text, part)), value: area };
        section(areaEvidence);
        index += matchedArea.lines.length - 1;
        continue;
      }

      let titled = false;
      const next = page.lines[index + 1];
      const alternativeHeading = !heading && headingText(line, true);
      const essayInAlternative = !!alternativeHeading && essayHeading.test(alternativeHeading) && !!next &&
        compatibleFragments(line, next) && essayInstruction.test(headingText(next, true) ?? '');
      if (observer && !inEssay && alternativeHeading && next && (languageEvidence || languageInstruction) &&
          compatibleFragments(line, next)) {
        const label = readLanguage(alternativeHeading);
        const nextMarker = next.pieces.find(piece => piece.owner.kind === 'QUESTION_MARKER');
        const nextNumber = nextMarker && 'question' in nextMarker.owner
          ? questionNumber(questions.get(nextMarker.owner.question)!.original.source.marker.originalNumber) : null;
        if (label && nextNumber !== null && nextNumber <= 5) {
          // Uma nova indicação possível não resolve escopo nem altera a decisão documental.
          languageEvidence = { kind: 'FOREIGN_LANGUAGE', strength: 'INSUFFICIENT', locations: [location], value: label };
          observer.section(languageEvidence);
        }
      }
      const motivating = inEssay && essayInstruction.test(heading || alternativeHeading || '');
      if (heading || essayInAlternative || motivating) {
        if (cover && heading) {
          titled = readExamTitle(heading);
          if (titled) {
            hasExamTitle = true;
            add({ kind: 'EXAM_TITLE', strength: 'STRONG', locations: [location] });
          }
          const nature = readNature(heading);
          // Títulos de apoio em páginas internas podem ter a mesma forma que uma capa administrativa.
          if (nature && (pageNumber === 1 || !incompatibleNatures.has(nature))) {
            natures.add(nature);
            hasBooklet ||= nature === 'EXAM';
            add({ kind: nature === 'EXAM' ? 'BOOKLET' : 'DOCUMENT_NATURE',
              strength: incompatibleNatures.has(nature) ? 'CONTRADICTORY' : 'COMPLEMENTARY', locations: [location], value: nature });
          }
          for (const [key, value] of readMetadata(heading)) {
            if (key === 'applicationDay') {
              const day = value === '1' ? 1 : 2;
              if (day !== explicitDay) {
                area = null;
                language = null;
                areaEvidence = null;
                languageEvidence = null;
                if (day === 2) languageInstruction = null;
                inEssay = false;
              }
              explicitDay = day;
              explicitOnPage.add(day);
              supportingDay(day, location);
            }
            if (key === 'bookletNumber') hasBooklet = true;
            observeMetadata(key, value, location);
          }
          if (examInstruction.test(heading)) {
            add({ kind: 'INSTRUCTIONS', strength: 'COMPLEMENTARY', locations: [location] });
          }
        }

        if (essayInAlternative || essayHeading.test(heading ?? '')) {
          area = null;
          language = null;
          areaEvidence = null;
          languageEvidence = null;
          languageInstruction = null;
          inEssay = true;
          contradictory ||= explicitDay === 2;
          dayConflict ||= explicitDay === 2;
          if (areas.has('LINGUAGENS') || areas.has('HUMANAS')) supportingDay(1, location);
          note({ code: 'ESSAY_INDICATION', location });
          if (explicitDay === 2) note({ code: 'INCOMPATIBLE_AREA', location, value: 'REDACAO' });
          section({ kind: 'ESSAY', strength: explicitDay === 2 ? 'CONTRADICTORY' : 'COMPLEMENTARY', locations: [location] });
        } else if (motivating) {
          add({ kind: 'MOTIVATING_TEXT', strength: 'COMPLEMENTARY', locations: [location] });
        } else if (!inEssay && heading) {
          const label = readLanguage(heading);
          if (label || (unowned(line) && foreignInstruction.test(heading))) {
            if (label) language = label;
            note({ code: 'FOREIGN_LANGUAGE_INDICATION', location, ...(label && { value: label }) });
            const cue: EnemEvidence = { kind: 'FOREIGN_LANGUAGE', strength: 'COMPLEMENTARY',
              locations: [location], ...(label && { value: label }) };
            if (label) languageEvidence = cue;
            else languageInstruction = cue;
            section(cue);
          }
        }
      }
      if (!titled && contextualMention.test(original)) {
        hasMention = true;
        add({ kind: 'MENTION', strength: 'INSUFFICIENT', locations: [location] });
      }
      if (inEssay) observer?.essayLine(line);
      collectQuestion(line);
    }
    if (explicitOnPage.size > 1) {
      const field = metadata.get('applicationDay');
      if (field) field.conflictOnPage = true;
    }
  }

  const resultFields = {} as Record<EnemMetadataKey, EnemMetadataField>;
  for (const key of metadataKeys) {
    const value = metadata.get(key);
    resultFields[key] = metadataField(value, key === 'institution' || (key === 'applicationDay' && !value?.conflictOnPage));
    if (resultFields[key].status === 'CONFLICTING') {
      contradictory = true;
      if (key === 'applicationDay') note({ code: 'CONFLICTING_METADATA', value: key });
    }
  }

  const observedDays = new Set([...days.values()].flatMap(set => [...set]));
  const day = dayConflict
    ? 'CONFLICTING' : observedDays.size > 1 ? 'MULTIPLE'
    : observedDays.has(1) ? 'FIRST' : observedDays.has(2) ? 'SECOND' : 'UNDETERMINED';

  // Contagem de números observados sem completar artificialmente a faixa de referência.
  let firstDayNumbers = 0;
  let secondDayNumbers = 0;
  for (const number of numbers) {
    if (number <= 90) firstDayNumbers++;
    else secondDayNumbers++;
  }
  const hasReferenceCoverage = !limitations && pages[0]?.pageNumber === 1 &&
    pages.every((value, i) => i === 0 || value.pageNumber === pages[i - 1].pageNumber + 1) &&
    (day === 'FIRST' ? firstDayNumbers === 90 : day === 'SECOND' ? secondDayNumbers === 90
      : day === 'MULTIPLE' && firstDayNumbers === 90 && secondDayNumbers === 90);
  const coverage = !hasObservableText ? 'UNOBSERVABLE' : hasReferenceCoverage ? 'REFERENCE_RANGE_OBSERVED' : 'PARTIAL';
  const nature = resolveNature(natures);
  const negative = [...natures].some(value => incompatibleNatures.has(value));
  const numbersWithCompleteAlternatives = new Set<number>();
  for (const { alignedNumber, alternatives, followsReferenceOrder } of objective.values()) {
    if (alignedNumber !== null && alternatives === 5 && followsReferenceOrder) {
      numbersWithCompleteAlternatives.add(alignedNumber);
    }
  }
  const objectiveSupport = alignedNumbers.size >= 2;
  const independentFamilies = objectiveSupport &&
    (hasExamTitle || alignedAreas.size >= 2 || numbersWithCompleteAlternatives.size >= 2);
  const relevant = hasExamTitle || areas.size > 0 || (hasMention && hasBooklet);
  const status: DocumentDetectionStatus = independentFamilies
    ? negative || contradictory ? 'POSSIBLE_MATCH' : 'MATCH'
    : relevant && !negative ? 'POSSIBLE_MATCH' : 'NO_MATCH';

  if (negative) note({ code: 'NON_EXAM_NATURE', value: nature });
  if (contradictory || nature === 'CONFLICTING') note({ code: 'CONTRADICTORY_EVIDENCE' });
  if (day === 'UNDETERMINED') note({ code: 'DAY_UNDETERMINED' });
  if (coverage === 'PARTIAL') note({ code: 'PARTIAL_DOCUMENT' });
  if (!independentFamilies) note({ code: 'INSUFFICIENT_EVIDENCE' });

  const reasons = [
    status === 'MATCH' ? 'Há evidências independentes e coerentes de compatibilidade estrutural.'
      : status === 'POSSIBLE_MATCH' ? 'A estrutura exige confirmação adicional.'
        : 'As evidências observáveis são insuficientes para reconhecer o formato.',
    ...(negative ? ['Há indícios de natureza documental diferente de um caderno de prova.'] : []),
    ...(contradictory ? ['Foram observadas evidências contraditórias.'] : []),
    ...(limitations || !hasObservableText ? ['A observabilidade do texto é limitada.'] : []),
    ...(coverage === 'PARTIAL' ? ['A cobertura observada da faixa de referência é parcial.'] : []),
  ];
  const contract = buildEnemDetectionContract(source.documentId, status, reasons, evidence, options.layout);
  return { documentId: source.documentId, source, ...contract, day, coverage, nature, provenance: 'UNVERIFIED',
    metadata: resultFields, evidence, diagnostics, omittedEvidenceCount, omittedDiagnosticCount };
}
