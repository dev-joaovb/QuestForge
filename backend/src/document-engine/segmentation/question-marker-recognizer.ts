import type {
  QuestionMarkerContext, QuestionMarkerRecognition, QuestionMarkerRecognizer,
} from './question-segmentation.types.ts';

export const MAX_MARKER_LENGTH = 128;
const leadingSpaces = /^[\t\p{Zs}]*/u;
const label = /^quest[ãa]o[\t\p{Zs}]+/iu;
const ending = /^fim[\t\p{Zs}]+(?:da[\t\p{Zs}]+prova|das[\t\p{Zs}]+quest[õo]es)\.?[\t\p{Zs}]*$/iu;
const digits = /^[0-9]{1,12}(?![0-9])/u;
const separator = /^[.):\-–—](?=[\t\p{Zs}]|$)/u;
const nextInlineLabel = /[.;!?][\t\p{Zs}]+quest[ãa]o[\t\p{Zs}]+[0-9]/iu;
const nonMarkerNumericTail = /^(?:[0-9]|R\$|US\$|[$€=+*/])/iu;
const upright = Math.PI / 36;

function isBlank(text: string): boolean {
  return !/\S/u.test(text);
}

/** Regra mínima demonstrativa. Números sem rótulo só indicam incerteza. */
export const recognizeMinimalQuestionMarker: QuestionMarkerRecognizer = context => {
  const { text } = context;
  const start = leadingSpaces.exec(text)![0].length;
  const content = text.slice(start);
  const orientationSupported = context.direction === 'ltr' && Math.abs(context.viewportAngle) <= upright &&
    context.hasVisibleGeometry;
  if (content.length <= MAX_MARKER_LENGTH && ending.test(content)) {
    return {
      kind: orientationSupported ? 'END' : 'UNCERTAIN',
      evidence: 'EXPLICIT_END',
      range: { start, end: start + content.trimEnd().length },
    };
  }

  const prefix = label.exec(content);
  const numberStart = start + (prefix?.[0].length ?? 0);
  const number = digits.exec(text.slice(numberStart))?.[0];
  if (!number || !/[1-9]/u.test(number) || numberStart + number.length - start > MAX_MARKER_LENGTH) {
    return { kind: 'NONE' };
  }
  const numberEnd = numberStart + number.length;
  const numberRange = { start: numberStart, end: numberEnd };
  const afterNumber = text.slice(numberEnd);
  const spaces = leadingSpaces.exec(afterNumber)![0].length;
  const punctuation = separator.exec(afterNumber.slice(spaces))?.[0];
  const end = punctuation && numberEnd + spaces + 1 - start <= MAX_MARKER_LENGTH
    ? numberEnd + spaces + 1 : numberEnd;
  const delimited = end > numberEnd;
  const evidence = prefix ? 'EXPLICIT_LABEL' : 'NUMERIC_PATTERN';
  const candidate = { evidence, range: { start, end }, numberRange } as const;

  if (!prefix) {
    if ((!delimited && !isBlank(afterNumber)) ||
        (delimited && nonMarkerNumericTail.test(text.slice(end).trimStart()))) {
      return { kind: 'NONE' };
    }
    return { kind: 'UNCERTAIN', ...candidate };
  }

  // Uma referência no meio de uma frase segue como texto. Um novo rótulo
  // após pontuação de frase deixa a linha inteira sem corte confirmado.
  if (delimited && nextInlineLabel.test(text.slice(numberEnd))) {
    return { kind: 'UNCERTAIN', ...candidate, evidence: 'AMBIGUOUS_INLINE' };
  }
  const kind = orientationSupported && (delimited || isBlank(afterNumber)) ? 'START' : 'UNCERTAIN';
  return { kind, ...candidate };
};

const recognizedEvidence = new Set([
  'EXPLICIT_LABEL', 'NUMERIC_PATTERN', 'EXPLICIT_END', 'AMBIGUOUS_INLINE', 'CUSTOM',
]);

function validRange(range: { start: number; end: number } | undefined, length: number): boolean {
  return !!range && Number.isSafeInteger(range.start) && Number.isSafeInteger(range.end) &&
    range.start >= 0 && range.end <= length && range.end > range.start;
}

/** Valida a saída de uma estratégia antes que ela possa disparar uma transição. */
export function getQuestionRecognition(
  recognize: QuestionMarkerRecognizer, context: QuestionMarkerContext,
): QuestionMarkerRecognition | null {
  try {
    const result = recognize(Object.freeze(context));
    if (result instanceof Promise) {
      void result.catch(() => {});
      return null;
    }
    if (result?.kind === 'NONE') {
      return { kind: 'NONE' };
    }
    if (!result || (result.kind !== 'START' && result.kind !== 'END' && result.kind !== 'UNCERTAIN') ||
        !recognizedEvidence.has(result.evidence) || !validRange(result.range, context.text.length)) {
      return null;
    }
    const { start, end } = result.range;
    if (end - start > MAX_MARKER_LENGTH || isBlank(context.text.slice(start, end)) ||
        (result.kind !== 'UNCERTAIN' && !isBlank(context.text.slice(0, start))) ||
        (result.kind === 'END' && !isBlank(context.text.slice(end)))) {
      return null;
    }
    const numberRange = result.numberRange;
    if (numberRange !== undefined && (!validRange(numberRange, end) || numberRange.start < start ||
        !/^(?:0*[1-9][0-9]*)$/u.test(context.text.slice(numberRange.start, numberRange.end)))) {
      return null;
    }
    // Usa valores próprios, sem manter referências mutáveis da estratégia.
    return {
      kind: result.kind, evidence: result.evidence, range: { start, end },
      ...(numberRange && { numberRange: { start: numberRange.start, end: numberRange.end } }),
    };
  } catch {
    return null;
  }
}
