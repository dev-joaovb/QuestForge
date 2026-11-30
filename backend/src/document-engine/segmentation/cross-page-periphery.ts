import type { IndexedCrossPage } from './cross-page-input.ts';
import type { CrossPageLine } from './cross-page.types.ts';

const peripheralLabel = /^(?:caderno|prova|exame|instituto|identificador|[ée]di[çc][ãa]o|cabe[çc]alho|rodap[ée])\b/iu;
const pageLabel = /^p[áa]gina\s+([0-9]{1,4})\s*$/iu;

function fingerprint(page: IndexedCrossPage, line: CrossPageLine): string | null {
  const source = line.unit.line;
  const bounds = source.geometry?.visibleBounds;
  if (!bounds || source.text.length > 128 || line.pieces.length !== 1) return null;
  const { kind } = line.pieces[0].owner;
  if ((kind !== 'UNASSOCIATED' && kind !== 'STEM' && kind !== 'ALTERNATIVE_BODY') ||
      page.explicitEnds.has(line)) return null;
  const edge = bounds.y <= 0.075 ? 'TOP' : bounds.y + bounds.height >= 0.925 ? 'BOTTOM' : null;
  if (!edge || bounds.height > 0.045 || Math.abs(source.viewportAngle) > Math.PI / 36) return null;
  const text = source.text.trim().replace(/\s+/gu, ' ').toLowerCase();
  const number = pageLabel.exec(text);
  if ((!number && !peripheralLabel.test(text)) || (number && Number(number[1]) !== page.pageNumber)) return null;
  return [edge, Math.round(bounds.x / 0.035), Math.round(bounds.y / 0.035), number ? 'página #' : text].join(':');
}

/** Exige recorrência em páginas distintas e posição relativa semelhante. */
export function classifyPagePeriphery(pages: readonly IndexedCrossPage[]): void {
  const seen = new Map<string, number>();
  const recurring = new Set<string>();
  const matches: { line: IndexedCrossPage['lines'][number]; key: string }[] = [];
  for (const page of pages) {
    for (const line of page.lines) {
      const key = fingerprint(page, line);
      if (!key) continue;
      const previous = seen.get(key);
      if (previous !== undefined && previous !== page.pageNumber) recurring.add(key);
      seen.set(key, page.pageNumber);
      matches.push({ line, key });
    }
  }
  for (const { line, key } of matches) {
    if (recurring.has(key)) line.pieces = [{ ...line.pieces[0], owner: { kind: 'PERIPHERAL' } }];
  }
}
