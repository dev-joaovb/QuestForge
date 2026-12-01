import type { SharedContextRecognition, SharedContextRecognitionInput, SharedContextRecognizer } from './shared-context.types.ts';
import { isUtf16Boundary } from './shared-context-input.ts';

const introduction = /^\s*(?:(?:texto|contexto)\s+para\s+as?\s+quest[õo]es|(?:texto|contexto)\s+para\s+a\s+quest[ãa]o|leia\s+o\s+texto\s+a\s+seguir\s+para\s+responder\s+[àa]s?\s+quest[õo]es|com\s+base\s+no\s+texto\s+seguinte,\s*responda\s+[àa]s?\s+quest[õo]es)\s+/iu;
const continuation = /^\s*continua[çc][ãa]o\s+d[eo]\s+(?:texto|contexto)\s+compartilhado\s*:(?=\s|$)/iu;
const ending = /^\s*fim\s+d[eo]\s+(?:texto|contexto)\s+compartilhado\s*\.?\s*$/iu;
const markerSuffix = /^\s*(?:[.!?:]\s*)?$/u;

/** Gramática inicial. Só o início da linha e a referência explícita podem abrir um contexto. */
export const recognizeSharedContext: SharedContextRecognizer = ({ text, truncated }) => {
  const cue = continuation.exec(text);
  if (cue) return { kind: 'CONTINUE', markerEnd: cue[0].length };
  if (!truncated && ending.test(text)) return { kind: 'END' };
  const prefix = introduction.exec(text);
  if (!prefix) return { kind: 'NONE' };

  const start = prefix[0].length;
  const suffix = text.slice(start);
  const inline = suffix.indexOf(':');
  if (inline < 0 && truncated) return { kind: 'AMBIGUOUS' };
  const expression = inline >= 0 ? suffix.slice(0, inline) : suffix.trimEnd().replace(/[.!?]$/u, '');
  if (!expression.trim()) return { kind: 'AMBIGUOUS' };
  return {
    kind: 'START',
    reference: { start, end: start + expression.trimEnd().length },
    markerEnd: inline >= 0 ? start + inline + 1 : text.length,
  };
};

export function readSharedContextRecognition(
  recognize: SharedContextRecognizer, context: SharedContextRecognitionInput,
): SharedContextRecognition | null {
  try {
    const result: unknown = recognize(Object.freeze({ ...context, owners: Object.freeze([...context.owners]) }));
    if (result instanceof Promise) {
      void result.catch(() => {});
      return null;
    }
    const value = result as SharedContextRecognition | null;
    if (value?.kind === 'NONE' || value?.kind === 'AMBIGUOUS' || value?.kind === 'END') {
      return { kind: value.kind };
    }
    if (value?.kind === 'CONTINUE') {
      const { markerEnd } = value;
      return Number.isSafeInteger(markerEnd) && markerEnd > 0 && markerEnd <= context.text.length &&
        isUtf16Boundary(context.text, markerEnd) ? { kind: 'CONTINUE', markerEnd } : null;
    }
    if (value?.kind !== 'START' || !value.reference) return null;
    const { start, end } = value.reference;
    const { markerEnd, scope } = value;
    if (![start, end, markerEnd].every(Number.isSafeInteger) ||
        start < 0 || end <= start || end > markerEnd || markerEnd > context.text.length ||
        !markerSuffix.test(context.text.slice(end, markerEnd)) ||
        (scope !== undefined && (typeof scope !== 'string' || !scope.trim() || scope.length > 128))) {
      return null;
    }
    if (![start, end, markerEnd].every(offset => isUtf16Boundary(context.text, offset))) return null;
    return { kind: 'START', reference: { start, end }, markerEnd, ...(scope !== undefined && { scope }) };
  } catch {
    return null;
  }
}
