import type { IndexedCrossPage } from './cross-page-input.ts';
import type {
  CrossPageContinuityStrategy, CrossPageEvidence, CrossPageLine, CrossPageStrategyContext,
} from './cross-page.types.ts';

const continuation = /^\s*continua(?:[çc][ãa]o(?:\s+(?:d[ao]\s+(?:enunciado|quest[ãa]o|alternativa)))?|[.-])(?:\s*[:—.-]|\s*$)/iu;
const independentSection = /^\s*(?:instru[çc][õo]es|se[çc][ãa]o|ap[êe]ndice|gabarito|respostas|contexto\s+compartilhado|texto\s+para\s+as\s+quest[õo]es)\b/iu;
const priorChoice = /(?:assinale|marque|escolha|selecione)\s+(?:a|uma)\s+(?:alternativa|op[çc][ãa]o)\b[^.?!]*[:?]\s*$/iu;

export function isIndependentSection(text: string): boolean {
  return independentSection.test(text.slice(0, 512));
}

export function introducesChoices(text: string): boolean {
  return priorChoice.test(text);
}

export function hasContinuationCue(text: string): boolean {
  return continuation.test(text);
}

export function continuationTarget(text: string): CrossPageStrategyContext['target'] | null {
  if (!hasContinuationCue(text)) return null;
  if (/^\s*continua[çc][ãa]o\s+da\s+alternativa\b/iu.test(text)) return 'ALTERNATIVE_BODY';
  if (/^\s*continua[çc][ãa]o\s+do\s+enunciado\b/iu.test(text)) return 'STEM';
  return null;
}

/** Os textos do PDF permanecem na origem. Só as amostras entregues à estratégia são copiadas. */
export function edgeSample(text: string, end = false): string {
  if (text.length <= 512) return text;
  if (end) {
    const start = text.length - 512;
    const first = text.charCodeAt(start);
    return text.slice(start + Number(first >= 0xdc00 && first <= 0xdfff));
  }
  const last = text.charCodeAt(511);
  return text.slice(0, 512 - Number(last >= 0xd800 && last <= 0xdbff));
}

export function inspectBoundaryGeometry(
  from: IndexedCrossPage, before: CrossPageLine, to: IndexedCrossPage, after: CrossPageLine,
): CrossPageEvidence[] {
  const prior = before.unit.line;
  const next = after.unit.line;
  const a = prior.geometry?.visibleBounds;
  const b = next.geometry?.visibleBounds;
  const oldPage = from.source.source.source.source.source.geometry;
  const newPage = to.source.source.source.source.source.geometry;
  const oldBand = from.source.source.source.bands[before.unit.entry.bandIndex];
  const newBand = to.source.source.source.bands[after.unit.entry.bandIndex];
  if (!a || !b || !oldBand || !newBand || oldBand.kind === 'AMBIGUOUS' || newBand.kind === 'AMBIGUOUS' ||
      prior.direction !== next.direction || oldPage.rotation !== newPage.rotation ||
      ![a, b].every(box => [box.x, box.y, box.width, box.height].every(Number.isFinite) &&
        box.x >= 0 && box.y >= 0 && box.width > 0 && box.height > 0) ||
      !Number.isFinite(prior.viewportAngle) || !Number.isFinite(next.viewportAngle) ||
      Math.abs(prior.viewportAngle - next.viewportAngle) > Math.PI / 36) return ['INCOMPATIBLE_LAYOUT'];

  const oldAspect = oldPage.orientedDimensions.width / oldPage.orientedDimensions.height;
  const newAspect = newPage.orientedDimensions.width / newPage.orientedDimensions.height;
  if (Math.max(oldAspect / newAspect, newAspect / oldAspect) > 1.5) return ['INCOMPATIBLE_LAYOUT'];

  const change = oldBand.kind !== newBand.kind || oldBand.columns.length !== newBand.columns.length;
  const oldColumn = oldBand.columns[before.unit.entry.columnIndex ?? -1];
  const newColumn = newBand.columns[after.unit.entry.columnIndex ?? -1];
  const compareLocal = !!oldColumn && !!newColumn;
  const indent = (bounds: typeof a, column: typeof oldColumn | undefined) => prior.direction === 'rtl'
    ? (column?.maxX ?? 1) - bounds.x - bounds.width
    : bounds.x - (column?.minX ?? 0);
  const result: CrossPageEvidence[] = [change ? 'LAYOUT_CHANGED' : 'COMPATIBLE_LAYOUT'];
  const oldColumnIndex = before.unit.entry.columnIndex;
  const newColumnIndex = after.unit.entry.columnIndex;
  const lastLane = oldColumnIndex === null || oldColumnIndex === (prior.direction === 'rtl' ? 0 : oldBand.columns.length - 1);
  const firstLane = newColumnIndex === null || newColumnIndex === (next.direction === 'rtl' ? newBand.columns.length - 1 : 0);
  if (lastLane && firstLane && a.y + a.height >= 0.65 && b.y <= 0.34 &&
      Math.abs(indent(a, compareLocal ? oldColumn : undefined) -
        indent(b, compareLocal ? newColumn : undefined)) <= 0.075) {
    result.push('PAGE_EDGE_ALIGNMENT');
  }
  return result;
}

export function inspectTextEvidence(
  previous: string, next: string, startsWithAlternative: boolean, emptyAlternative: boolean,
): CrossPageEvidence[] {
  const evidence: CrossPageEvidence[] = [];
  if (hasContinuationCue(next)) evidence.push('EXPLICIT_CONTINUATION');
  if (!startsWithAlternative && /^\s*\p{Ll}/u.test(next) &&
      (/[,:;]\s*$/u.test(previous) || /\b(?:e|de|do|da|que|para|com|por)\s*$/iu.test(previous))) {
    evidence.push('SYNTACTIC_CONTINUATION');
  }
  if (!startsWithAlternative && emptyAlternative && /^\s*\p{Ll}/u.test(next)) evidence.push('EMPTY_ALTERNATIVE');
  if (startsWithAlternative && introducesChoices(previous)) evidence.push('CHOICE_PROMPT');
  return evidence;
}

export const recognizeCrossPageContinuity: CrossPageContinuityStrategy = ({ evidence }) => {
  if (!evidence.includes('PAGE_EDGE_ALIGNMENT')) return 'AMBIGUOUS';
  if (evidence.includes('EXPLICIT_CONTINUATION')) return 'CONTINUE';
  if (evidence.includes('LAYOUT_CHANGED')) return 'AMBIGUOUS';
  return evidence.some(value => value === 'SYNTACTIC_CONTINUATION' ||
    value === 'EMPTY_ALTERNATIVE' || value === 'CHOICE_PROMPT') ? 'CONTINUE' : 'AMBIGUOUS';
};

export function readContinuityStrategy(
  strategy: CrossPageContinuityStrategy, context: CrossPageStrategyContext,
): 'CONTINUE' | 'AMBIGUOUS' | 'REJECT' | 'INVALID' {
  try {
    const result: unknown = strategy(Object.freeze({ ...context, evidence: Object.freeze([...context.evidence]) }));
    if (result instanceof Promise) {
      void result.catch(() => {});
      return 'INVALID';
    }
    return result === 'CONTINUE' || result === 'AMBIGUOUS' || result === 'REJECT' ? result : 'INVALID';
  } catch {
    return 'INVALID';
  }
}
