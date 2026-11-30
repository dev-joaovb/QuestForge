import type {
  AlternativeMarker, AlternativeMarkerMatch, AlternativeRecognition, AlternativeTextPiece,
} from './alternative-reconstruction.types.ts';

type AmbiguousReason = 'INSUFFICIENT_EVIDENCE' | 'AMBIGUOUS_MARKERS' | 'INVALID_RECOGNITION' | 'MARKER_LIMIT';
type BoundaryEvidence = AlternativeMarker['evidence'];

export interface AlternativeObservation {
  readonly text: AlternativeTextPiece;
  readonly recognition: AlternativeRecognition | null;
}

export type AlternativeBoundary =
  | { readonly kind: 'TEXT' }
  | { readonly kind: 'AMBIGUOUS'; readonly reason: AmbiguousReason }
  | { readonly kind: 'MARKERS'; readonly markers: readonly AlternativeMarkerMatch[]; readonly evidence: BoundaryEvidence };

type Proposed = Extract<AlternativeRecognition, { markers: readonly AlternativeMarkerMatch[] }>;
type Cue = 'CHOICE' | 'LIST' | 'UNCLEAR' | null;

const choicePrompt = /^[\t\p{Zs}]*(?:(?:assinale|marque|selecione|escolha)[\t\p{Zs}]+(?:a|uma)[\t\p{Zs}]+(?:alternativa|op[çc][ãa]o)\b|alternativas[\t\p{Zs}]*:[\t\p{Zs}]*$)/iu;
const listCue = /\b(?:lista|itens|etapas|instru[çc][õo]es|enumera[çc][ãa]o)\b/iu;
const endsInColon = /:[\t\p{Zs}]*$/u;

function precedingCue(text: string): Cue {
  if (choicePrompt.test(text)) return 'CHOICE';
  if (!endsInColon.test(text)) return null;
  const colon = text.lastIndexOf(':');
  return listCue.test(text.slice(text.lastIndexOf(':', colon - 1) + 1, colon)) ? 'LIST' : 'UNCLEAR';
}

function sameLane(a: AlternativeTextPiece, b: AlternativeTextPiece): boolean {
  return a.unit.entry.bandIndex === b.unit.entry.bandIndex &&
    a.unit.entry.columnIndex === b.unit.entry.columnIndex && a.unit.line.direction === b.unit.line.direction;
}

function geometry(piece: AlternativeTextPiece) {
  const { line } = piece.unit;
  const bounds = line.geometry?.visibleBounds;
  return line.direction === 'ltr' && Number.isFinite(line.viewportAngle) &&
    Math.abs(line.viewportAngle) <= Math.PI / 36 && bounds &&
    Number.isFinite(bounds.x) && Number.isFinite(bounds.y) ? bounds : null;
}

interface Proposal {
  readonly index: number;
  readonly piece: AlternativeTextPiece;
  readonly match: Proposed;
}

function compatible(first: Proposal, next: Proposal): boolean {
  const a = geometry(first.piece);
  const b = geometry(next.piece);
  return sameLane(first.piece, next.piece) && !!a && !!b &&
    Math.abs(a.x - b.x) <= 0.02 && Math.abs(a.y - b.y) <= 0.18;
}

function implicitFormat(proposal: Proposal): AlternativeMarkerMatch['format'] | null {
  const [marker] = proposal.match.markers;
  const label = proposal.piece.unit.line.text.slice(marker.labelRange.start, marker.labelRange.end);
  return /^[A-Z]$/iu.test(label) && !/^[IVX]$/iu.test(label) &&
    (marker.format === 'PARENTHESIZED' || marker.format === 'CLOSING_PAREN') ? marker.format : null;
}

function alignedFormats(run: readonly Proposal[]): ReadonlySet<AlternativeMarkerMatch['format']> {
  // Sequências mínimas só corroboram formatos alfabéticos parentéticos.
  // Um ponto, um hífen ou um número isolado exige o enunciado de escolha ou uma regra injetada.
  const supported = new Set<AlternativeMarkerMatch['format']>();
  let prior: { label: string; format: AlternativeMarkerMatch['format'] } | undefined;
  for (const proposal of run) {
    const { piece, match } = proposal;
    const [marker] = match.markers;
    const label = piece.unit.line.text.slice(marker.labelRange.start, marker.labelRange.end).toUpperCase();
    const format = implicitFormat(proposal);
    if (format && format === prior?.format && label.charCodeAt(0) === prior.label.charCodeAt(0) + 1) {
      supported.add(format);
    }
    prior = format ? { label, format } : undefined;
  }
  return supported;
}

/** Agrupa propostas por alinhamento local antes de confirmar qualquer corte. */
export function classifyAlternativeBoundaries(observations: readonly AlternativeObservation[]): AlternativeBoundary[] {
  const decisions: AlternativeBoundary[] = [];
  let run: Proposal[] = [];
  let cue: Cue = null;
  let cuePiece: AlternativeTextPiece | undefined;
  let hasPriorText = false;
  let lastConfirmed: AlternativeTextPiece | undefined;

  function flush(): void {
    if (run.length === 0) return;
    const first = run[0].piece;
    const left = geometry(first)?.x;
    const confirmedLeft = lastConfirmed && sameLane(lastConfirmed, first) ? geometry(lastConfirmed)?.x : undefined;
    const nested = left !== undefined && confirmedLeft !== undefined && left > confirmedLeft + 0.025;
    const formats = alignedFormats(run);
    for (const proposal of run) {
      const { index, piece, match } = proposal;
      if (cue === 'LIST') {
        decisions[index] = { kind: 'TEXT' };
        continue;
      }
      const found = geometry(piece);
      const structural = found && hasPriorText && cue !== 'UNCLEAR';
      const format = implicitFormat(proposal);
      const reason: BoundaryEvidence | null = !structural ? null
        : cue === 'CHOICE' ? 'CHOICE_PROMPT'
        : nested ? null
        : match.evidence === 'COMPACT_SCALARS' ? 'COMPACT_SCALARS'
        : format && formats.has(format) ? 'ALIGNED_LABELS' : null;
      if (reason) {
        decisions[index] = { kind: 'MARKERS', evidence: reason, markers: match.markers };
        lastConfirmed = piece;
      } else {
        decisions[index] = { kind: 'AMBIGUOUS', reason: 'INSUFFICIENT_EVIDENCE' };
      }
    }
    run = [];
  }

  for (const [index, { text: piece, recognition }] of observations.entries()) {
    const { unit, range } = piece;
    const separators = unit.line.separators;
    if (cuePiece && !sameLane(cuePiece, piece)) {
      flush();
      cue = null;
      cuePiece = undefined;
    }
    if (recognition?.kind === 'NONE') {
      const text = unit.line.text.slice(range.start, range.end);
      const nextCue = precedingCue(text);
      decisions[index] = { kind: 'TEXT' };
      if (nextCue) {
        flush();
        cue = nextCue;
        cuePiece = piece;
      }
      // Corpo de uma proposta ainda não confirmada não serve como seu próprio enunciado.
      if (run.length === 0 && /\S/u.test(text)) hasPriorText = true;
    } else if (recognition && 'markers' in recognition) {
      if (separators.some(separator => separator.kind === 'AMBIGUOUS')) {
        flush();
        decisions[index] = { kind: 'AMBIGUOUS', reason: 'AMBIGUOUS_MARKERS' };
      } else if (recognition.kind === 'CONFIRMED') {
        flush();
        decisions[index] = { kind: 'MARKERS', evidence: 'CUSTOM', markers: recognition.markers };
        lastConfirmed = piece;
        cue = null;
        cuePiece = undefined;
      } else {
        const proposal = { index, piece, match: recognition };
        if (run.length && !compatible(run[0], proposal)) {
          flush();
          if (cue !== 'LIST') {
            cue = null;
            cuePiece = undefined;
          }
        }
        run.push(proposal);
      }
    } else {
      flush();
      decisions[index] = {
        kind: 'AMBIGUOUS',
        reason: recognition?.kind === 'SATURATED' ? 'MARKER_LIMIT' : recognition ? 'AMBIGUOUS_MARKERS' : 'INVALID_RECOGNITION',
      };
      cue = null;
      cuePiece = undefined;
    }
  }
  flush();
  return decisions;
}
