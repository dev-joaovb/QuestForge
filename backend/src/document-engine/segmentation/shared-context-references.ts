import type { SharedContextReferenceTerm } from './shared-context.types.ts';
import type { QuestionTextRange } from './question-segmentation.types.ts';

export const MAX_SHARED_CONTEXT_TARGETS = 128;
export const MAX_SHARED_CONTEXT_ASSOCIATIONS = 250_000;

export function questionNumber(text: string | null): number | null {
  if (!text || !/^[0-9]{1,12}$/u.test(text)) return null;
  const number = Number(text);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

export function parseContextReference(text: string, range: QuestionTextRange): {
  readonly status: 'VALID' | 'INVALID' | 'EXCESSIVE';
  readonly terms: readonly SharedContextReferenceTerm[];
  readonly targets: readonly number[];
  readonly repeated: boolean;
} {
  const input = text.slice(range.start, range.end);
  const term = /\s*([0-9]+)(?:\s*(?:a\b|at[ée]\b|[-–])\s*([0-9]+))?\s*/iyu;
  const separator = /(?:,\s*(?:e\s+)?|e\s+)/iyu;
  const terms: SharedContextReferenceTerm[] = [];
  const unique = new Set<number>();
  let repeated = false;
  function finish(status: 'VALID' | 'INVALID' | 'EXCESSIVE') {
    return { status, terms, targets: status === 'VALID' ? [...unique] : [], repeated };
  }

  let offset = 0;
  let expanded = 0;
  while (offset < input.length) {
    term.lastIndex = offset;
    const match = term.exec(input);
    if (!match) return finish('INVALID');
    const first = questionNumber(match[1]);
    const last = match[2] === undefined ? first : questionNumber(match[2]);
    if (first === null || last === null || last < first) return finish('INVALID');
    terms.push({ first, last, range: { start: range.start + offset, end: range.start + term.lastIndex } });
    expanded += last - first + 1;
    if (expanded > MAX_SHARED_CONTEXT_TARGETS) return finish('EXCESSIVE');
    for (let n = first; n <= last; n++) {
      repeated ||= unique.has(n);
      unique.add(n);
    }
    offset = term.lastIndex;
    if (offset === input.length) return finish('VALID');
    separator.lastIndex = offset;
    if (!separator.exec(input) || separator.lastIndex === input.length) return finish('INVALID');
    offset = separator.lastIndex;
  }
  return finish('INVALID');
}
