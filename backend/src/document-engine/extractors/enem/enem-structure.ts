import type { SharedContextLine } from '../../segmentation/index.ts';
import type { EnemArea, EnemLanguage, EnemMetadataKey, EnemNature } from './enem-detection.types.ts';

export const REFERENCE_AREAS = {
  LINGUAGENS: { day: 1, first: 1, last: 45, title: 'LINGUAGENS CODIGOS E SUAS TECNOLOGIAS' },
  HUMANAS: { day: 1, first: 46, last: 90, title: 'CIENCIAS HUMANAS E SUAS TECNOLOGIAS' },
  NATUREZA: { day: 2, first: 91, last: 135, title: 'CIENCIAS DA NATUREZA E SUAS TECNOLOGIAS' },
  MATEMATICA: { day: 2, first: 136, last: 180, title: 'MATEMATICA E SUAS TECNOLOGIAS' },
} as const satisfies Record<EnemArea, { day: 1 | 2; first: number; last: number; title: string }>;

const areas = Object.entries(REFERENCE_AREAS) as [EnemArea, typeof REFERENCE_AREAS[EnemArea]][];
const headingLength = 512;
const uppercase = /^[^\p{Ll}]*\p{Lu}[^\p{Ll}]*$/u;

export function normalizeEnemHeading(text: string): string {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toUpperCase().replace(/[,.:;]+/gu, ' ').replace(/\s+/gu, ' ').trim();
}

export function headingText(line: SharedContextLine, allowAlternativeBody = false): string | null {
  const { text, geometry, viewportAngle, direction, separators } = line.unit.line;
  const bounds = geometry?.visibleBounds;
  if (text.length > headingLength || !text.trim() || !bounds ||
      ![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite) ||
      bounds.width <= 0 || bounds.height <= 0 ||
      direction !== 'ltr' || !Number.isFinite(viewportAngle) || Math.abs(viewportAngle) > Math.PI / 36 ||
      separators.some(value => value.kind === 'AMBIGUOUS')) return null;

  const free = line.pieces.every(({ owner }) => owner.kind === 'UNASSOCIATED' || owner.kind === 'PERIPHERAL');
  const stemHeading = line.pieces.every(({ owner }) => owner.kind === 'STEM' ||
    (allowAlternativeBody && owner.kind === 'ALTERNATIVE_BODY')) && uppercase.test(text);
  return free || stemHeading ? normalizeEnemHeading(text) : null;
}

export function compatibleFragments(a: SharedContextLine, b: SharedContextLine): boolean {
  const first = a.unit.line.geometry.visibleBounds;
  const last = b.unit.line.geometry.visibleBounds;
  return a.unit.entry.bandIndex === b.unit.entry.bandIndex && a.unit.entry.columnIndex === b.unit.entry.columnIndex &&
    !!first && !!last && last.y >= first.y && last.y - first.y <= 0.055 &&
    Math.abs(last.x - first.x) <= 0.08;
}

export function readArea(lines: readonly SharedContextLine[], index: number) {
  const found: SharedContextLine[] = [];
  let title = '';
  for (let offset = 0; offset < 3 && index + offset < lines.length; offset++) {
    const line = lines[index + offset];
    const part = headingText(line, true);
    if (!part || (offset > 0 && !compatibleFragments(found[offset - 1], line))) break;
    found.push(line);
    title += (offset ? ' ' : '') + part;
    const label = title.replace(/^PROVA DE\s+/u, '');
    const area = areas.find(([, item]) => item.title === label);
    if (area) {
      if (found.some(value => value.pieces.some(piece => piece.owner.kind === 'ALTERNATIVE_BODY'))) {
        const next = lines[index + offset + 1];
        const marker = next?.pieces.find(piece => piece.owner.kind === 'QUESTION_MARKER');
        const match = marker && /^\s*quest[ãa]o\s+([0-9]{1,12})\s*[.):–—-]?\s*$/iu.exec(
          next.unit.line.text.slice(marker.range.start, marker.range.end),
        );
        const number = match ? Number(match[1]) : 0;
        if (!next || !compatibleFragments(line, next) || number < area[1].first || number > area[1].last) return null;
      }
      return { area: area[0], lines: found };
    }
    if (!areas.some(([, item]) => item.title.startsWith(label + ' '))) break;
  }
  return null;
}

export function readExamTitle(text: string): boolean {
  return /^(?:(?:SIMULADO|PROVA)\s+(?:DO\s+)?)?(?:ENEM(?:\s*-?\s*[0-9]{4})?|EXAME NACIONAL DO ENSINO MEDIO(?:\s*-?\s*[0-9]{4})?)$/u.test(text);
}

export function readNature(text: string): Exclude<EnemNature, 'UNDETERMINED' | 'CONFLICTING'> | null {
  if (/^SIMULADO\b/u.test(text)) return 'SIMULATION';
  if (/^(?:APOSTILA|MATERIAL PREPARATORIO|CURSO PREPARATORIO|LISTA DE EXERCICIOS)\b/u.test(text)) return 'PREPARATORY';
  if (/^(?:GABARITO(?: OFICIAL| PRELIMINAR)?|CHAVE DE RESPOSTAS)(?:\s|$)/u.test(text)) return 'ANSWER_KEY';
  if (/^(?:EDITAL|MANUAL|PORTARIA|COMUNICADO|RELATORIO|NOTA TECNICA|GUIA DO PARTICIPANTE)\b/u.test(text)) return 'ADMINISTRATIVE';
  if (/^(?:NOTICIA|ARTIGO|ARTIGO CIENTIFICO|REPORTAGEM)\b/u.test(text)) return 'EDITORIAL';
  if (/^(?:(?:PROVA|VESTIBULAR|CONCURSO)\s+(?:(?:DA?|DO)\s+)?(?:FUVEST|UNICAMP|UNESP|UFRJ|CESPE|CEBRASPE|VUNESP)|VESTIBULAR FUVEST)\b/u.test(text)) {
    return 'OTHER_EXAM';
  }
  return /^(?:CADERNO DE QUESTOES|PROVA OBJETIVA)$/u.test(text) ? 'EXAM' : null;
}

export function readLanguage(text: string): EnemLanguage | null {
  const match = /^(?:(?:LINGUA ESTRANGEIRA|LINGUA)\s*(?:[-–]\s*)?)?(INGLES|ESPANHOL)$/u.exec(text);
  return match ? match[1] as EnemLanguage : null;
}

export function readDay(text: string): 1 | 2 | null {
  const match = /^(?:DIA\s*([12])|([12])\s*[º°O]?(?:\s+DIA(?: DE APLICACAO)?)|((?:PRIMEIRO|SEGUNDO)) DIA(?: DE APLICACAO)?)$/u.exec(text);
  return match ? match[1] === '1' || match[2] === '1' || match[3] === 'PRIMEIRO' ? 1 : 2 : null;
}

export function readMetadata(text: string): readonly (readonly [EnemMetadataKey, string])[] {
  const fields: [EnemMetadataKey, string][] = [];
  const year = /^(?:ANO\s+|(?:ENEM|EXAME NACIONAL DO ENSINO MEDIO)\s*-?\s*)((?:19|20)[0-9]{2})$/u.exec(text);
  if (year) fields.push(['year', year[1]]);
  const booklet = /^CADERNO(?: DE QUESTOES)?\s+([0-9]{1,4})(?:\s*[-–]\s*|\s+)?(AZUL|AMARELO|BRANCO|ROSA|CINZA|VERDE|LARANJA|ROXO)?$/u.exec(text);
  if (booklet) {
    fields.push(['bookletNumber', booklet[1]]);
    if (booklet[2]) fields.push(['bookletColor', booklet[2]]);
  } else {
    const color = /^(?:COR DO CADERNO|CADERNO)\s*(AZUL|AMARELO|BRANCO|ROSA|CINZA|VERDE|LARANJA|ROXO)$/u.exec(text);
    if (color) fields.push(['bookletColor', color[1]]);
  }
  const day = readDay(text);
  if (day !== null) fields.push(['applicationDay', String(day)]);
  if (/^(?:INEP|INSTITUTO NACIONAL DE ESTUDOS E PESQUISAS EDUCACIONAIS ANISIO TEIXEIRA)$/u.test(text)) {
    fields.push(['institution', 'INEP']);
  } else if (/^(?:MEC|MINISTERIO DA EDUCACAO)$/u.test(text)) {
    fields.push(['institution', 'MEC']);
  }
  const variant = /^(?:MODALIDADE\s+)?(APLICACAO REGULAR|PPL|REAPLICACAO|ENEM DIGITAL|PROVA AMPLIADA|PROVA SUPERAMPLIADA)$/u.exec(text);
  if (variant) fields.push(['variant', variant[1]]);
  return fields;
}
