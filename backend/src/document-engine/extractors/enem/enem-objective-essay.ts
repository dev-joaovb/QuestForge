import type { CrossPageQuestion, SharedContextConsolidation, SharedContextLine } from '../../segmentation/index.ts';
import type { EnemEvidence } from './enem-detection.types.ts';
import type { EnemStructureObserver } from './enem-detector.ts';
import { languageEvidence } from './enem-foreign-language-evidence.ts';
import { effectiveExplicitEnds } from './enem-objective-source.ts';
import { hasSectionReadingOrder, isSectionPeriphery } from './enem-section-boundary.ts';
import { compatibleFragments } from './enem-structure.ts';

type Page = SharedContextConsolidation['pages'][number];
type Anchor = CrossPageQuestion['anchor'];
type Observation = Parameters<EnemStructureObserver['question']>[1];

function independentlyStartsObjectiveSection(
  page: Page, areaHeadings: ReadonlyMap<SharedContextLine, EnemEvidence>,
  observations: ReadonlyMap<Anchor, Observation>, questions: ReadonlyMap<Anchor, CrossPageQuestion>,
): SharedContextLine | undefined {
  if (!hasSectionReadingOrder(page)) return;
  const meaningful = page.lines.values();
  function nextContent() {
    for (const line of meaningful) if (!isSectionPeriphery(line)) return line;
  }
  const heading = nextContent();
  const evidence = heading && areaHeadings.get(heading);
  if (!heading || evidence?.strength !== 'STRONG') return;
  let previous = heading;
  for (const { source } of evidence.locations) {
    if (!source.pieces.every(({ owner }) => owner.kind === 'UNASSOCIATED')) return;
    if (source !== heading && (nextContent() !== source || !compatibleFragments(previous, source))) return;
    previous = source;
  }
  let line = nextContent();
  const language = line && languageEvidence(line);
  if (language?.kind === 'HEADING' && language.language && line && compatibleFragments(previous, line)) {
    previous = line;
    line = nextContent();
  }
  const marker = line?.pieces.find(({ owner }) => owner.kind === 'QUESTION_MARKER');
  if (!line || !compatibleFragments(previous, line) || marker?.owner.kind !== 'QUESTION_MARKER') return;
  const observation = observations.get(marker.owner.question);
  const question = questions.get(marker.owner.question)?.original;
  if (observation?.area !== evidence || observation.conflict || observation.number === null || !question ||
      question.stem.status !== 'IDENTIFIED' || question.alternatives.length !== 5 ||
      question.alternatives.some((alternative, index) => alternative.status === 'AMBIGUOUS' ||
        !alternative.hasBody || alternative.marker.identity !== 'ABCDE'[index])) return;
  return heading;
}

/** Ajusta somente as observações usadas pela composição linguística. */
export function reconcileEssaySections(
  source: SharedContextConsolidation, openings: ReadonlySet<SharedContextLine>,
  areaHeadings: ReadonlyMap<SharedContextLine, EnemEvidence>,
  observations: Map<Anchor, Observation>, essayLines: Set<SharedContextLine>,
): void {
  const questions = new Map(source.source.questions.map(question => [question.anchor, question]));
  let inEssay = false;
  let seenEssay = false;
  let essayArea: EnemEvidence | undefined;
  for (const [index, page] of source.pages.entries()) {
    const ends = effectiveExplicitEnds(page);
    const boundary = source.source.boundaries[index - 1];
    const independent = inEssay && boundary && boundary.toPage === boundary.fromPage + 1 &&
      boundary.decision !== 'CONTINUED' && !boundary.evidence.includes('AMBIGUOUS_PREFIX') &&
      !boundary.evidence.includes('UNRELIABLE_ORDER') &&
      independentlyStartsObjectiveSection(page, areaHeadings, observations, questions);
    for (const line of page.lines) {
      if (ends.has(line.unit.line) || line === independent) inEssay = false;
      if (openings.has(line)) inEssay = seenEssay = true;
      if (!seenEssay) continue;
      const area = areaHeadings.get(line);
      if (area) essayArea = inEssay ? area : undefined;
      if (!inEssay) essayLines.delete(line);
      for (const { owner } of line.pieces) {
        if (owner.kind !== 'QUESTION_MARKER') continue;
        const observation = observations.get(owner.question);
        if (observation && (observation.essay !== inEssay || (essayArea && observation.area === essayArea))) {
          observations.set(owner.question, { ...observation, essay: inEssay, area: null, day: null, foreign: null, conflict: false });
        }
      }
    }
  }
}
