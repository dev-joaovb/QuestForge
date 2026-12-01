// @vitest-environment node

import { describe, expect, it } from 'vitest';
import type { DocumentLayout } from '../src/document-engine/contracts/index.ts';
import {
  detectEnemStructure, extractEnemObjective, recognizeEnemAlternativeMarker, recognizeEnemQuestionMarker,
} from '../src/document-engine/extractors/enem/index.ts';
import {
  consolidatePdfSharedContexts, reconstructPdfAlternatives, reconstructPdfCrossPageQuestions, segmentPdfQuestions,
  type QuestionMarkerRecognizer, type SharedContextConsolidation, type SharedContextRecognizer,
} from '../src/document-engine/segmentation/index.ts';
import {
  adaptPdfReadingLayout, normalizePdfSpatialDocument, normalizePdfSpatialPage, PdfSpatialCapture, reconstructPdfReadingOrder,
  reconstructPdfSpatialTextPage, type PdfReadingPage, type ReconstructedPdfTextBlock,
} from '../src/document-engine/spatial/index.ts';
import { buildPdfFromTextStreams } from './helpers/pdf-test.helper.ts';
import { recognizeSharedContext } from '../src/document-engine/segmentation/shared-context-recognizer.ts';

const documentId = 'objetivas-sinteticas';
const languages = 'LINGUAGENS, CÓDIGOS E SUAS TECNOLOGIAS';
const human = 'CIÊNCIAS HUMANAS E SUAS TECNOLOGIAS';
const options = ['A) Primeira', 'B) Segunda', 'C) Terceira', 'D) Quarta', 'E) Quinta'];
const end = 'Fim da prova';

function consolidate(readings: readonly PdfReadingPage[], recognize: QuestionMarkerRecognizer = recognizeEnemQuestionMarker) {
  const pages = readings.map(reading => ({
    documentId,
    source: reconstructPdfAlternatives(segmentPdfQuestions(reading, recognize), recognizeEnemAlternativeMarker),
  }));
  return consolidatePdfSharedContexts(reconstructPdfCrossPageQuestions({ documentId, pages }, undefined, recognizeEnemAlternativeMarker));
}

function block(pageNumber: number, texts: readonly string[], y = 0.12, id = 'b', direction: 'ltr' | 'rtl' = 'ltr'): ReconstructedPdfTextBlock {
  const x = 0.1;
  const width = 0.7;
  const height = Math.min(0.72, texts.length * 0.022);
  const geometry = (top: number, size: number) => ({ availability: 'COMPLETE' as const,
    visibleBounds: { x, y: top, width, height: size },
    originalBounds: { minX: x, minY: top, maxX: x + width, maxY: top + size } });
  return {
    id, pageNumber, direction, viewportAngle: 0, geometry: geometry(y, height), text: texts.join('\n'),
    lines: texts.map((text, index) => ({
      id: id + '-' + index, pageNumber, direction, viewportAngle: 0, text,
      geometry: geometry(y + index * height / texts.length, 0.014), items: [], separators: [],
    })),
  };
}

function reading(pageNumber: number, blocks: readonly ReconstructedPdfTextBlock[]): PdfReadingPage {
  const normalized = normalizePdfSpatialPage({
    pageNumber, rotation: 0,
    userSpace: { unit: 'PDF_USER_UNIT', bounds: [0, 0, 600, 800], width: 600, height: 800, userUnit: 1 },
    viewport: { unit: 'PDFJS_VIEWPORT_UNIT', scale: 1, width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] },
    physicalDimensions: { unit: 'PDF_POINT', width: 600, height: 800 }, textItems: [], fontStyles: [],
  });
  return reconstructPdfReadingOrder({ pageNumber, source: normalized, lines: blocks.flatMap(item => item.lines),
    unassigned: [], blocks, diagnostics: [], omittedDiagnosticCount: 0 });
}

function source(...texts: string[]) {
  return consolidate([reading(1, [block(1, texts)])]);
}

function extract(...texts: string[]) {
  return extractEnemObjective(source(...texts));
}

function validQuestion(...body: string[]) {
  return source('ENEM', languages, 'Questão 007. Enunciado com 😀.', ...body, ...options, end);
}

function layoutFor(s: SharedContextConsolidation): DocumentLayout {
  const adaptation = adaptPdfReadingLayout({
    sourceDocumentId: documentId, checksumSha256: 'a'.repeat(64),
    pages: s.pages.map(page => ({ reading: page.source.source.source, requiresOcr: false })),
  });
  if (adaptation.status !== 'ADAPTED') throw new Error('Layout da fixture indisponível');
  return adaptation.layout;
}

describe('política, identidade e conteúdo', () => {
  it('reconstrói enunciado e opções na ordem original, com revisão e offsets UTF-16', () => {
    const input = validQuestion('Segunda linha — café.');
    const before = structuredClone(input);
    const result = extractEnemObjective(input);
    const [q] = result.questions;
    expect(result).toMatchObject({ outcome: 'REVIEW_REQUIRED', requiresHumanReview: true,
      recognition: { provenance: 'UNVERIFIED', detection: { status: 'POSSIBLE_MATCH', confidence: null } } });
    expect(q).toMatchObject({ originalNumber: '007', number: 7, area: 'LINGUAGENS', day: 1,
      kind: 'OBJECTIVE_CANDIDATE', structure: 'COMPLETE', missingLabels: [], requiresHumanReview: true });
    expect(q.statement.text).toBe(' Enunciado com 😀.\nSegunda linha — café.');
    expect(q.marker.text).toBe('Questão 007.');
    expect(q.alternatives.map(item => [item.label.text, item.body.text, item.status])).toEqual([
      ['A', ' Primeira', 'IDENTIFIED'], ['B', ' Segunda', 'IDENTIFIED'], ['C', ' Terceira', 'IDENTIFIED'],
      ['D', ' Quarta', 'IDENTIFIED'], ['E', ' Quinta', 'IDENTIFIED'],
    ]);
    for (const part of [q.marker, ...q.statement.fragments, ...q.alternatives.flatMap(option => [option.marker, option.label, ...option.body.fragments])]) {
      expect(part.source.unit.line.text.slice(part.range.start, part.range.end)).toBe(part.text);
    }
    expect(result.recognition).toEqual(detectEnemStructure(input));
    expect(extractEnemObjective(input)).toEqual(result);
    expect(input).toEqual(before);
  });

  it('preserva MATCH em simulado e mantém metadados de origem', () => {
    const result = extract('SIMULADO ENEM', 'ANO 2025', languages, 'Questão 07. Primeira questão', ...options,
      'Questão 08. Segunda questão', ...options, end);
    expect(result.recognition).toMatchObject({ nature: 'SIMULATION', detection: { status: 'MATCH' },
      metadata: { year: { value: '2025' } } });
    expect(result.questions.map(q => q.structure)).toEqual(['COMPLETE', 'COMPLETE']);
  });

  it('preserva NO_MATCH e a fonte de questões genéricas incompatíveis', () => {
    const input = source('VESTIBULAR FUVEST', 'Questão 07. Pergunta genérica', ...options, end);
    const result = extractEnemObjective(input);
    expect(result).toMatchObject({ outcome: 'INCOMPATIBLE', questions: [], recognition: { detection: { status: 'NO_MATCH' } } });
    expect(result.recognition.source).toBe(input);
  });

  it('permite análise parcial sem atribuir área pela numeração', () => {
    const result = extract('ENEM', 'Questão 091. Leia o texto', ...options, end);
    expect(result.questions[0]).toMatchObject({ area: null, day: null, structure: 'PARTIAL', issues: ['UNKNOWN_AREA'] });
    expect(result.recognition.metadata.year.status).toBe('ABSENT');
  });

  it('preserva área contraditória como evidência, sem atribuí-la', () => {
    const result = extract('ENEM', 'DIA 2', languages, 'Questão 07. Pergunta', ...options, end);
    expect(result.questions[0]).toMatchObject({ area: null, day: null, areaEvidence: { value: 'LINGUAGENS' },
      structure: 'AMBIGUOUS' });
    expect(result.questions[0].issues).toContain('CONTRADICTORY_SECTION');
  });

  it('mantém candidatos coincidentes com alternativas efetivas independentes', () => {
    const result = extract('ENEM', 'Questão 007. Questão anterior', ...options, languages,
      'Questão 07. Questão alinhada', 'A) Opção independente', 'B) Outra opção', end);
    const [first, second] = result.questions;
    expect(first.anchor).not.toBe(second.anchor);
    expect(first.alternatives).toHaveLength(5);
    expect(second.missingLabels).toEqual(['C', 'D', 'E']);
    expect(second.alternatives.flatMap(option => option.body.fragments.map(item => item.text))).toEqual([
      ' Opção independente', ' Outra opção',
    ]);
    expect(first.issues).toContain('REPEATED_NUMBER');
    expect(second.issues).toContain('REPEATED_NUMBER');
    expect(result.recognition.detection.status).toBe('POSSIBLE_MATCH');
  });

  it('preserva candidatos incompletos e não propaga a incompletude a outro candidato', () => {
    const result = extract('ENEM', languages, 'Questão 007. Primeiro enunciado', ...options.slice(0, 2),
      'Questão 08. Segundo enunciado', ...options, end);
    expect(result.questions.map(item => [item.structure, item.missingLabels])).toEqual([
      ['PARTIAL', ['C', 'D', 'E']], ['COMPLETE', []],
    ]);
  });

  it('identifica ausência de enunciado, opção vazia e opções ausentes', () => {
    const result = extract('ENEM', languages, 'Questão 07. Assinale a alternativa correta.',
      'A) Texto', 'B)', 'C) Texto', 'Questão 08', end);
    const [q, withoutStatement] = result.questions;
    expect(q.alternatives.map(option => option.status)).toEqual(['IDENTIFIED', 'EMPTY', 'IDENTIFIED']);
    expect(q.issues).toEqual(expect.arrayContaining(['EMPTY_ALTERNATIVE', 'INCOMPLETE_ALTERNATIVES']));
    expect(withoutStatement.issues).toContain('UNOBSERVED_STATEMENT');
    expect(q.missingLabels).toEqual(['D', 'E']);
  });

  it('mantém marcadores repetidos e inversões sem reordenação', () => {
    const [q] = extract('ENEM', languages, 'Questão 07. Enunciado', 'A) A', 'C) C', 'B) B', 'B) Outra', 'D) D', 'E) E', end).questions;
    expect(q.structure).toBe('AMBIGUOUS');
    expect(q.alternatives.map(option => option.label.text)).toEqual(['A', 'C', 'B', 'B', 'D', 'E']);
    expect(q.issues).toEqual(expect.arrayContaining(['DUPLICATE_LABEL', 'OUT_OF_ORDER_LABEL']));
  });

  it('mantém A–E mencionadas em prosa dentro do enunciado', () => {
    const [q] = extract('ENEM', languages, 'Questão 07. As letras A, B, C, D e E designam estágios.', end).questions;
    expect(q.alternatives).toEqual([]);
    expect(q.statement.text).toContain('A, B, C, D e E');
  });

  it('retém o cabeçalho corroborado de área apropriado pela segmentação como conteúdo a revisar', () => {
    const result = extract('ENEM', languages, 'Questão 07. Questão anterior', ...options, human,
      'Questão 46. Questão de Humanas', ...options, end);
    expect(result.questions[1].area).toBe('HUMANAS');
    expect(result.questions[0].alternatives.at(-1)?.body.text).toBe(' Quinta');
    expect(result.questions[0].alternatives.at(-1)?.status).toBe('AMBIGUOUS');
    expect(result.questions[0].unclassified.text).toBe(human);
    expect(result.questions[0].issues).toContain('STRUCTURAL_HEADING_IN_BODY');
  });

  it('mantém o cabeçalho aparente de Humanas no corpo sem evidência corroboradora', () => {
    const result = extract('ENEM', languages, 'Questão 07. Enunciado', ...options, human,
      'Questão 08. Outra questão', ...options, end);
    expect(result.questions[0].alternatives.at(-1)?.body.text).toBe(' Quinta\n' + human);
    expect(result.questions[1].area).toBe('LINGUAGENS');
  });

  it('preserva as variantes de língua e deixa os candidatos da redação fora das objetivas regulares', () => {
    const result = extract('ENEM', languages, 'INGLÊS', 'Questão 01. English', ...options, 'ESPANHOL',
      'Questão 001. Espanhol', ...options, 'Questão 06. Regular', ...options,
      'PROPOSTA DE REDAÇÃO', 'TEXTOS MOTIVADORES', 'Questão 07. Marcador aparente', ...options, end);
    expect(result.questions.map(item => item.kind)).toEqual([
      'FOREIGN_LANGUAGE_PENDING', 'FOREIGN_LANGUAGE_PENDING', 'OBJECTIVE_CANDIDATE', 'ESSAY_SECTION',
    ]);
    expect(result.questions.slice(0, 2).map(item => item.foreignEvidence?.value)).toEqual(['INGLES', 'ESPANHOL']);
    expect(result.questions[1].foreignEvidence?.strength).toBe('INSUFFICIENT');
    expect(result.questions[2].alternatives.at(-1)?.body.text).toBe(' Quinta');
    expect(result.questions[3].structure).toBe('NOT_EXTRACTABLE');
    expect(result.questions[3].alternatives).toHaveLength(0);
    expect(result.questions[3].missingLabels).toEqual([]);
    expect(result.questions[3].unclassified.text).toContain('A) Primeira');
  });
});

describe('continuidade, contextos e proveniência efetiva', () => {
  it('reutiliza continuidade do enunciado e ignora diagnóstico intrapágina histórico de delimitação', () => {
    const input = consolidate([
      reading(1, [block(1, ['ENEM', languages, 'Questão 07. Calcule o efeito de'], 0.70)]),
      reading(2, [block(2, ['um reagente no experimento.', ...options, 'Questão 08. Outra pergunta', ...options, end])]),
    ]);
    const [q] = extractEnemObjective(input).questions;
    expect(q.statement.text).toBe(' Calcule o efeito de\num reagente no experimento.');
    expect(q.continuity).toMatchObject({ end: 'NEXT_QUESTION', continuation: 'NONE', extensions: [{ pageNumber: 2 }] });
    expect(q.structure).toBe('COMPLETE');
  });

  it('mantém opção continuada no mesmo candidato com um segundo candidato do mesmo número', () => {
    const input = consolidate([
      reading(1, [block(1, ['ENEM', languages, 'Questão 07. Pergunta', options[0], 'B) Resulta de'], 0.70)]),
      reading(2, [block(2, ['um caso conhecido', ...options.slice(2), 'Questão 007. Outra questão', ...options, end])]),
    ]);
    const [q, other] = extractEnemObjective(input).questions;
    expect(q.alternatives[1].body.text).toBe(' Resulta de\num caso conhecido');
    expect(q.alternatives.map(item => item.label.text)).toEqual(['A', 'B', 'C', 'D', 'E']);
    expect(other.alternatives[1].body.text).toBe(' Segunda');
    expect(q.issues).toContain('REPEATED_NUMBER');
  });

  it.each([[3, false, 'PAGE_GAP'], [3, true, 'EMPTY_PAGE']] as const)(
    'interrompe continuação antes de %s com página intermediária %s', (number, includeEmpty, evidence) => {
      const input = consolidate([
        reading(1, [block(1, ['ENEM', languages, 'Questão 07. Enunciado', ...options.slice(0, 2)], 0.70)]),
        ...(includeEmpty ? [reading(2, [])] : []),
        reading(number, [block(number, [...options.slice(2), 'Questão 08. Novo trecho', ...options, end])]),
      ]);
      expect(input.source.boundaries[0].evidence).toContain(evidence);
      const [first, next] = extractEnemObjective(input).questions;
      expect(first.issues).toContain('CONTINUITY_INTERRUPTED');
      expect(first.alternatives).toHaveLength(2);
      expect(next.area).toBeNull();
    });

  it('interrompe layout incompatível e preserva evidências anteriores', () => {
    const input = consolidate([
      reading(1, [block(1, ['ENEM', languages, 'Questão 07. Calcule o efeito de'], 0.70)]),
      reading(2, [block(2, ['um reagente'], 0.12, 'rtl', 'rtl'),
        block(2, ['Questão 08. Independente', ...options, end], 0.28, 'ltr')]),
    ]);
    expect(input.source.boundaries[0].evidence).toContain('INCOMPATIBLE_LAYOUT');
    const [q, next] = extractEnemObjective(input).questions;
    expect(q.statement.text).toBe(' Calcule o efeito de');
    expect(q.issues).toContain('CONTINUITY_INTERRUPTED');
    expect(next.area).toBeNull();
  });

  it('preserva suspensão lexical e recupera candidato independente em página consecutiva', () => {
    const input = consolidate([
      reading(1, [block(1, ['ENEM', languages, 'Questão 07. Enunciado', ...options, 'Questão 09 da prova'])]),
      reading(2, [block(2, ['Questão 08. Nova questão', ...options, end])]),
    ]);
    expect(input.source.boundaries[0]).toMatchObject({ suspension: 'AMBIGUOUS_MARKER' });
    const [previous, next] = extractEnemObjective(input).questions;
    expect(previous.issues).toContain('CONTINUITY_INTERRUPTED');
    expect(next).toMatchObject({ area: 'LINGUAGENS', structure: 'COMPLETE' });
  });

  it('mantém região de ordem não resolvida fora dos enunciados', () => {
    const input = consolidate([
      reading(1, [block(1, ['ENEM', languages, 'Questão 07. Enunciado'], 0.70)]),
      reading(2, [block(2, ['Trecho sobreposto'], 0.12, 'a'), block(2, ['Alternativa sobreposta'], 0.12, 'b')]),
      reading(3, [block(3, ['Questão 08. Nova pergunta', ...options, end])]),
    ]);
    expect(input.pages[1].unresolved).toHaveLength(2);
    const [first, last] = extractEnemObjective(input).questions;
    expect(first.statement.text).toBe(' Enunciado');
    expect(first.issues).toContain('CONTINUITY_INTERRUPTED');
    expect(last.area).toBeNull();
  });

  it('mantém contexto comum uma única vez e vincula somente os dois alvos efetivos', () => {
    const result = extract('ENEM', languages, 'Texto para as questões 07 e 08.', 'Corpo comum 😀.',
      'Questão 07. Primeira', ...options, 'Questão 08. Segunda', ...options, 'Questão 09. Terceira', ...options, end);
    const [context] = result.contexts;
    expect(context.source).toMatchObject({ status: 'DELIMITED', association: 'CONFIRMED' });
    expect(context.body.text).toBe('Corpo comum 😀.');
    expect(result.questions.map(q => q.contexts)).toEqual([[context.source.anchor], [context.source.anchor], []]);
    expect(result.questions.map(q => q.statement.text)).toEqual([' Primeira', ' Segunda', ' Terceira']);
  });

  it('preserva contexto parcial sem preencher o alvo ausente', () => {
    const result = extract('ENEM', languages, 'Texto para as questões 07 e 08.', 'Corpo comum.',
      'Questão 07. Primeira', ...options, end);
    expect(result.contexts[0].source.association).toBe('PARTIAL');
    expect(result.questions[0].issues).toContain('UNRESOLVED_CONTEXT');
    expect(result.questions).toHaveLength(1);
  });

  it('preserva contexto confirmado em páginas consecutivas, com marcador de continuação separado', () => {
    const input = consolidate([
      reading(1, [block(1, ['ENEM', languages, 'Texto para as questões 07 e 08.', 'Primeiro trecho'], 0.70)]),
      reading(2, [block(2, ['Continuação do contexto compartilhado: trecho final 😀',
        'Questão 07. Primeira', ...options, 'Questão 08. Segunda', ...options, end])]),
    ]);
    expect(input.contextBoundaries[0].decision).toBe('CONTINUED');
    const result = extractEnemObjective(input);
    expect(result.contexts[0].markers.text).toBe('Texto para as questões 07 e 08.\nContinuação do contexto compartilhado:');
    expect(result.contexts[0].body.text).toBe('Primeiro trecho\n trecho final 😀');
    expect(result.questions.map(q => q.contexts.length)).toEqual([1, 1]);
  });

  it('não apropria contexto interrompido ou sobreposto', () => {
    const input = consolidate([
      reading(1, [block(1, ['ENEM', languages, 'Texto para as questões 07 e 08.',
        'Texto para as questões 07 e 09.', 'Corpo sem delimitação'])]),
      reading(3, [block(3, [languages, 'Questão 07. Primeira', ...options, end])]),
    ]);
    const result = extractEnemObjective(input);
    expect(result.contexts.map(context => context.source.status)).toEqual(['CONFLICT', 'CONFLICT']);
    expect(result.contexts.every(context => context.body.fragments.length === 0)).toBe(true);
    expect(result.questions[0].contexts).toEqual([]);
  });

  it('recusa mudança de proprietário mesmo nas duas camadas consolidadas', () => {
    const input = source('ENEM', languages, 'Questão 07. Primeiro candidato', ...options,
      'Questão 08. Segundo candidato', ...options, end);
    const other = input.source.questions[1].anchor;
    const raw = input.source.pages[0];
    const effective = input.pages[0];
    const lines = raw.lines.map(line => ({ ...line, pieces: line.pieces.map(piece =>
      (piece.owner.kind === 'ALTERNATIVE_MARKER' || piece.owner.kind === 'ALTERNATIVE_BODY') &&
      piece.owner.question !== other ? { ...piece, owner: { ...piece.owner, question: other } } : piece) }));
    const changed = { ...input, source: { ...input.source, pages: [{ ...raw, lines }] },
      pages: [{ ...effective, lines }] };
    expect(() => extractEnemObjective(changed)).toThrow(expect.objectContaining({ code: expect.stringMatching(/^INVALID_/) }));
  });

  it('rejeita fechamento fabricado depois de página ausente', () => {
    const input = consolidate([
      reading(1, [block(1, ['ENEM', languages, 'Questão 07. Enunciado', ...options], 0.70)]),
      reading(3, [block(3, ['Questão 08. Outra', ...options, end])]),
    ]);
    const [first, ...rest] = input.source.questions;
    expect(first.end).toBe('INTERRUPTED');
    const changed = { ...input, source: { ...input.source, questions: [
      { ...first, end: 'NEXT_QUESTION' as const, continuation: 'NONE' as const }, ...rest,
    ] } };
    expect(() => extractEnemObjective(changed)).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });

  it('recusa vínculo de contexto com número inexistente no marcador original', () => {
    const input = source('ENEM', languages, 'Texto para as questões 07 e 08.', 'Corpo comum.',
      'Questão 07. Primeira', ...options, 'Questão 08. Segunda', ...options, 'Questão 09. Terceira', ...options, end);
    const [context] = input.contexts;
    const other = input.source.questions[2].anchor;
    const contexts = [{ ...context, targets: [context.targets[0], { status: 'RESOLVED' as const, number: 9, question: other }] }];
    const contextsByQuestion = new Map([[input.source.questions[0].anchor, [context.anchor]], [other, [context.anchor]]]);
    expect(() => extractEnemObjective({ ...input, contexts, contextsByQuestion }))
      .toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });

  it('recusa identidade documental e referências de linhas forjadas', () => {
    const input = validQuestion();
    const [page] = input.pages;
    const [line] = page.lines;
    const forgedUnit = { ...line.unit, entry: { ...line.unit.entry, block: { ...line.unit.entry.block, pageNumber: 2 } } };
    const changed = { ...input, pages: [{ ...page, lines: [{ ...line, unit: forgedUnit }, ...page.lines.slice(1)] }] };
    expect(() => extractEnemObjective(changed)).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    expect(() => extractEnemObjective(input, { layout: { ...layoutFor(input), sourceDocumentId: 'outro-documento' } }))
      .toThrow(expect.objectContaining({ code: 'INVALID_LAYOUT' }));
  });
});

describe('intervalos, saturação e dependência visual', () => {
  it('conserva o diagnóstico de marcador incerto que divide um par substituto', () => {
    const input = consolidate([reading(1, [block(1, ['ENEM', languages, '03😀', 'Questão 07. Observável', ...options, end])])],
      custom => custom.text === '03😀' ? { kind: 'UNCERTAIN', evidence: 'CUSTOM',
        numberRange: { start: 0, end: 2 }, range: { start: 0, end: 3 } } : recognizeEnemQuestionMarker(custom));
    const result = extractEnemObjective(input);
    expect(result.recognition.diagnostics.map(item => item.code)).toContain('INVALID_MARKER_RANGE');
    expect(result.questions.map(item => item.originalNumber)).toEqual(['07']);
  });

  it.each([{ start: -1, end: 5 }, { start: 0.5, end: 5 }, { start: 6, end: 5 }, { start: 0, end: 100 }])(
    'rejeita referência efetiva inválida %j', range => {
      const input = validQuestion();
      const page = input.pages[0];
      const forged = { ...page.lines[0], pieces: [{ ...page.lines[0].pieces[0], range }] };
      expect(() => extractEnemObjective({ ...input, pages: [{ ...page, lines: [forged, ...page.lines.slice(1)] }] }))
        .toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    });

  it('marca dependência visual por região vinculada e contabiliza referências omitidas', () => {
    const input = validQuestion();
    const base = layoutFor(input);
    const page = base.pages[0];
    const b = page.textBlocks[0];
    const regions = Array.from({ length: 1_001 }, (_, i) => ({
      id: 'fig-' + i, pageNumber: 1, type: 'IMAGE' as const, boundingBox: b.boundingBox, readingOrder: i,
      columnIndex: null, textBlockIds: [b.id], visualAssetIds: [],
    }));
    const result = extractEnemObjective(input, { layout: { ...base, pages: [{ ...page, regions }] } });
    expect(result.questions[0]).toMatchObject({ structure: 'PARTIAL', omittedRegionCount: 1 });
    expect(result.questions[0].visualRegions).toHaveLength(1_000);
    expect(result.questions[0].issues).toContain('VISUAL_DEPENDENCY');
    expect(result.omittedRegionCount).toBe(1);
  });

  it('vincula regiões textuais verificáveis sem promover conteúdo visual desconectado', () => {
    const input = validQuestion();
    const base = layoutFor(input);
    const page = base.pages[0];
    const b = page.textBlocks[0];
    const result = extractEnemObjective(input, { layout: { ...base, pages: [{ ...page, regions: [
      { id: 'textual', pageNumber: 1, type: 'QUESTION_STATEMENT', boundingBox: b.boundingBox, readingOrder: 0,
        columnIndex: null, textBlockIds: [b.id], visualAssetIds: [] },
      { id: 'sem-vinculo', pageNumber: 1, type: 'IMAGE', boundingBox: b.boundingBox, readingOrder: 1,
        columnIndex: null, textBlockIds: [], visualAssetIds: [] },
    ] }] } });
    const [q] = result.questions;
    expect(q.regions.map(region => region.regionId)).toEqual(['textual']);
    expect(q.visualRegions).toEqual([]);
    expect(q.documentaryCompleteness).toBe('UNVERIFIED');
    expect(q.structure).toBe('COMPLETE');
  });

  it('continua a examinar alternativas conflitantes depois do limite de fragmentos', () => {
    const result = extract('ENEM', languages, 'Questão 07. Enunciado',
      ...Array.from({ length: 1_000 }, (_, i) => 'Trecho ' + i), ...options, 'E) Repetida', end);
    const [q] = result.questions;
    expect(q.statement.fragments).toHaveLength(1_000);
    expect(q.structure).toBe('AMBIGUOUS');
    expect(q.alternatives).toHaveLength(6);
    expect(q.issues).toEqual(expect.arrayContaining(['FRAGMENT_LIMIT', 'DUPLICATE_LABEL']));
    expect(result.omittedFragmentCount).toBe(7);
  });

  it('preserva conflito tardio depois de 500 diagnósticos retidos', () => {
    const result = extract('ENEM', languages, ...Array.from({ length: 520 }, () => 'Questão 01. Curta'),
      'Questão 07. Candidato final', ...options, 'E) Repetida', end);
    expect(result.diagnostics).toHaveLength(500);
    expect(result.omittedDiagnosticCount).toBeGreaterThan(0);
    expect(result.questions.at(-1)).toMatchObject({ structure: 'AMBIGUOUS', issues: ['DUPLICATE_LABEL'] });
  });

  it('preserva a contradição de área após saturação das evidências do detector', () => {
    const result = extract('ENEM', languages, 'Questão 07. Um', 'Questão 08. Dois',
      ...Array.from({ length: 4_996 }, () => 'Referência ao ENEM.'), 'Questão 091. Contraditória', ...options, end);
    expect(result.recognition).toMatchObject({ detection: { status: 'POSSIBLE_MATCH' }, omittedEvidenceCount: 1 });
    expect(result.questions.at(-1)?.issues).toContain('CONTRADICTORY_SECTION');
  });
});

describe('PDFs sintéticos processados com PDF.js', () => {
  function stream(lines: readonly string[], top = 710) {
    return lines.map((text, index) =>
      `1 0 0 1 50 ${top - index * 18} Tm (${text.replace(/[()\\]/g, '\\$&')}) Tj `).join('');
  }

  async function pdf(...pages: string[]) {
    const buffer = buildPdfFromTextStreams(pages.map(value => 'BT /F1 12 Tf ' + value + 'ET'));
    const captured = await new PdfSpatialCapture().capture(buffer);
    const readings = normalizePdfSpatialDocument(captured).pages.map(page =>
      reconstructPdfReadingOrder(reconstructPdfSpatialTextPage(page)));
    return extractEnemObjective(consolidate(readings));
  }

  const heading = 'LINGUAGENS, CODIGOS E SUAS TECNOLOGIAS';

  it('extrai duas questões fechadas com alternativas distintas', async () => {
    const result = await pdf(stream(['ENEM', heading, 'Questao 007. Primeiro enunciado', ...options,
      'Questao 08. Segundo enunciado', ...options, end]));
    expect(result.questions.map(q => [q.originalNumber, q.statement.text.trim(), q.structure])).toEqual([
      ['007', 'Primeiro enunciado', 'COMPLETE'], ['08', 'Segundo enunciado', 'COMPLETE'],
    ]);
    expect(result.questions[0].alternatives.map(option => option.body.text.trim())).toEqual([
      'Primeira', 'Segunda', 'Terceira', 'Quarta', 'Quinta',
    ]);
  });

  it('estende o corpo de uma alternativa e reconhece novas opções na segunda página', async () => {
    const result = await pdf(stream(['ENEM', heading], 740) +
      stream(['Questao 07. Assinale a alternativa correta.', options[0], 'B) Resulta de'], 166),
    stream(['um efeito observado', ...options.slice(2), 'Questao 08. Outra pergunta', ...options, end]));
    const [q, next] = result.questions;
    expect(q.alternatives[1].body.text.trim()).toBe('Resulta de\num efeito observado');
    expect(q.alternatives.map(item => item.label.text)).toEqual(['A', 'B', 'C', 'D', 'E']);
    expect(q.continuity.extensions.map(item => item.pageNumber)).toEqual([2]);
    expect(next.anchor.pageNumber).toBe(2);
  });

  it('mantém texto de apoio compartilhado fora dos enunciados', async () => {
    const result = await pdf(stream(['ENEM', heading, 'Texto para as questoes 07 e 08.', 'Corpo compartilhado.',
      'Questao 07. Enunciado independente', ...options, 'Questao 08. Outro enunciado', ...options, end]));
    expect(result.contexts[0].body.text.trim()).toBe('Corpo compartilhado.');
    expect(result.questions.map(q => q.contexts[0])).toEqual(Array(2).fill(result.contexts[0].source.anchor));
    expect(result.questions.map(q => q.statement.text.trim())).toEqual(['Enunciado independente', 'Outro enunciado']);
  });

  it('mantém recorte sem metadados e opções incompletas', async () => {
    const result = await pdf(stream(['ENEM', heading, 'Questao 007. Recorte', ...options.slice(0, 2)]));
    expect(result.recognition.metadata.year.status).toBe('ABSENT');
    expect(result.questions[0]).toMatchObject({ structure: 'PARTIAL', missingLabels: ['C', 'D', 'E'] });
  });

  it('não transfere séries completas entre candidatos coincidentes', async () => {
    const result = await pdf(stream(['ENEM', 'Questao 007. Enunciado generico', ...options, heading,
      'Questao 07. Questao alinhada', ...options.slice(0, 2), end]));
    expect(result.questions.map(q => q.alternatives.length)).toEqual([5, 2]);
    expect(result.questions.map(q => q.originalNumber)).toEqual(['007', '07']);
    expect(result.questions[0].anchor).not.toBe(result.questions[1].anchor);
  });

  it('reserva variantes de idioma e descarta redação da contagem regular', async () => {
    const result = await pdf(stream(['ENEM', heading, 'INGLES', 'Questao 01. English', ...options, 'ESPANHOL',
      'Questao 001. Espanhol', ...options, 'Questao 06. Regular', ...options,
      'PROPOSTA DE REDACAO', 'TEXTOS MOTIVADORES', 'Questao 007. Marcador aparente', ...options, end]));
    expect(result.questions.map(q => q.kind)).toEqual([
      'FOREIGN_LANGUAGE_PENDING', 'FOREIGN_LANGUAGE_PENDING', 'OBJECTIVE_CANDIDATE', 'ESSAY_SECTION',
    ]);
    expect(result.questions[2].alternatives.at(-1)?.body.text.trim()).toBe('Quinta');
    expect(result.questions[3].alternatives).toHaveLength(0);
    expect(result.questions[3].unclassified.text).toContain('A) Primeira');
  });

  it('não continua através de uma página vazia', async () => {
    const result = await pdf(stream(['ENEM', heading], 740) + stream(['Questao 07. Discuta o efeito de'], 130), '',
      stream(['um efeito sem fronteira comprovada', 'Questao 08. Nova pergunta', ...options, end]));
    expect(result.questions[0].statement.text.trim()).toBe('Discuta o efeito de');
    expect(result.questions[0].continuity.end).toBe('INTERRUPTED');
    expect(result.questions[1].area).toBeNull();
  });

  it('preserva periferia intercalada e o delimitador em um PDF multipágina', async () => {
    const result = await pdf(
      stream(['Pagina 1', 'Caderno experimental'], 760) + stream(['ENEM', heading, 'Questao 07. Discuta o efeito de'], 166),
      stream(['um reagente', 'Pagina 2', 'Caderno experimental', 'e seu resultado.', end], 778),
    );
    const [question] = result.questions;
    expect(question.statement.text.trim()).toBe('Discuta o efeito de\num reagente\ne seu resultado.');
    expect(question.continuity).toMatchObject({ end: 'EXPLICIT_END', extensions: [{ pageNumber: 2, startLine: 0, endLine: 4 }] });
    const lines = result.recognition.source.pages[1].lines;
    expect(lines.slice(1, 3).map(line => line.pieces[0].owner.kind)).toEqual(['PERIPHERAL', 'PERIPHERAL']);
    expect(lines.at(-1)?.pieces[0].owner.kind).toBe('UNASSOCIATED');
  });

  it('mantém contexto parcial quando um alvo está antes do fechamento, no mesmo PDF', async () => {
    const result = await pdf(stream(['ENEM', heading, 'Questao 07. Enunciado anterior', ...options, end,
      'Texto para as questoes 07 e 08.', 'Corpo comum.', 'Questao 08. Enunciado posterior', ...options, end]));
    const [context] = result.contexts;
    expect(context.source.targets.map(target => target.status)).toEqual(['INCOMPATIBLE_POSITION', 'RESOLVED']);
    expect(result.questions.map(question => question.contexts.length)).toEqual([0, 1]);
    expect(result.questions[1].structure).toBe('AMBIGUOUS');
  });
});

describe('contraexemplos da auditoria complementar', () => {
  it('aceita continuidade legítima com periferia intercalada', () => {
    const input = consolidate([
      reading(1, [block(1, ['Página 1', 'Caderno experimental'], 0.032, 'margem'),
        block(1, ['ENEM', languages, 'Questão 07. Discuta o efeito de'], 0.70)]),
      reading(2, [block(2, ['um reagente 😀', 'Página 2', 'Caderno experimental', 'e seu resultado.', end], 0.01)]),
    ]);
    expect(input.source.boundaries[0]).toMatchObject({ decision: 'CONTINUED', prefixStop: 'EXPLICIT_END' });
    expect(input.source.questions[0].extensions).toEqual([{ pageNumber: 2, startLine: 0, endLine: 4 }]);
    expect(input.pages[1].lines.slice(1, 3).map(line => line.pieces[0].owner.kind)).toEqual(['PERIPHERAL', 'PERIPHERAL']);
    const [question] = extractEnemObjective(input).questions;
    expect(question.statement.text).toBe(' Discuta o efeito de\num reagente 😀\ne seu resultado.');
    expect(question.statement.fragments.filter(part => part.pageNumber === 2).map(part => part.range))
      .toEqual([{ start: 0, end: 'um reagente 😀'.length }, { start: 0, end: 'e seu resultado.'.length }]);
  });

  it.each([2, 3])('recusa delimitador apropriado em extensão adulterada até a linha %i', endLine => {
    const input = consolidate([
      reading(1, [block(1, ['ENEM', languages, 'Questão 07. Discuta o efeito de'], 0.70)]),
      reading(2, [block(2, ['um reagente', end, 'Nota posterior'])]),
    ]);
    const [question] = input.source.questions;
    expect(question.extensions).toEqual([{ pageNumber: 2, startLine: 0, endLine: 1 }]);
    expect(input.source.boundaries[0]).toMatchObject({ decision: 'CONTINUED', prefixStop: 'EXPLICIT_END' });
    const changedQuestion = { ...question, extensions: [{ ...question.extensions[0], endLine }] };
    const changedLines = input.source.pages[1].lines.map((line, index) => index === 0 || index >= endLine ? line : {
      ...line, pieces: line.pieces.map(piece => ({
        ...piece, owner: { kind: 'STEM' as const, question: question.anchor },
      })),
    });
    expect(() => extractEnemObjective({
      ...input,
      source: { ...input.source, questions: [changedQuestion], pages: [
        input.source.pages[0], { ...input.source.pages[1], lines: changedLines },
      ] },
      pages: [input.pages[0], { ...input.pages[1], lines: changedLines }],
    })).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });

  it('recusa alvo anterior com associação e índice reverso adulterados', () => {
    const input = source('ENEM', languages, 'Questão 07. Questão anterior', ...options, end,
      'Texto para as questões 07 e 08.', 'Corpo comum.', 'Questão 08. Questão posterior', ...options, end);
    const [context] = input.contexts;
    const [first, next] = input.source.questions.map(question => question.anchor);
    expect(context.targets.map(target => target.status)).toEqual(['INCOMPATIBLE_POSITION', 'RESOLVED']);
    expect(context.association).toBe('PARTIAL');
    const changed = { ...context, association: 'CONFIRMED' as const, targets: [
      { status: 'RESOLVED' as const, number: 7, question: first }, context.targets[1],
    ] };
    expect(() => extractEnemObjective({
      ...input, contexts: [changed], contextsByQuestion: new Map([[first, [context.anchor]], [next, [context.anchor]]]),
    })).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });

  it('recusa escopo incompatível com dois alvos de mesmo número no documento', () => {
    const input = source('ENEM', languages, 'Texto para as questões 07 e 08.', 'Corpo comum.',
      'Questão 07. Primeiro candidato', ...options, 'Questão 007. Segundo candidato', ...options,
      'Questão 08. Outro alvo', ...options, end);
    const [context] = input.contexts;
    const [first, , next] = input.source.questions.map(question => question.anchor);
    expect(context.targets.map(target => target.status)).toEqual(['AMBIGUOUS', 'RESOLVED']);
    const changed = { ...context, association: 'CONFIRMED' as const, targets: [
      { number: 7, status: 'RESOLVED' as const, question: first }, context.targets[1],
    ] };
    expect(() => extractEnemObjective({
      ...input, contexts: [changed], contextsByQuestion: new Map([[first, [context.anchor]], [next, [context.anchor]]]),
    })).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });
});

describe('envoltória e escopos verificáveis', () => {
  it('preserva periferia próxima aos extremos sem ampliar o intervalo', () => {
    const input = consolidate([
      reading(1, [block(1, ['Caderno experimental', 'Nota inicial', 'Página 1'], 0.01, 'margem'),
        block(1, ['ENEM', languages, 'Questão 07. Calcule o efeito de'], 0.70)]),
      reading(2, [block(2, ['Caderno experimental', 'um reagente', 'Página 2', end], 0.01)]),
    ]);
    expect(input.source.questions[0].extensions).toEqual([{ pageNumber: 2, startLine: 1, endLine: 2 }]);
    const [q] = extractEnemObjective(input).questions;
    expect(q.statement.text).toBe(' Calcule o efeito de\num reagente');
    expect(input.pages[1].lines.map(line => line.pieces[0].owner.kind)).toEqual([
      'PERIPHERAL', 'STEM', 'PERIPHERAL', 'UNASSOCIATED',
    ]);
  });

  it.each(['periferia artificial', 'outro candidato'])('recusa expansão coordenada por %s', variant => {
    const input = consolidate([
      reading(1, [block(1, ['ENEM', languages, 'Questão 07. Calcule o efeito de'], 0.70)]),
      reading(2, [block(2, ['um reagente', 'e seu resultado.', 'Questão 08. Outra questão', ...options, end])]),
    ]);
    const [first, second] = input.source.questions;
    const [page1, page2] = input.source.pages;
    const artificial = variant === 'periferia artificial';
    const lines = page2.lines.map((line, i) => (artificial ? i === 1 : i === 2) ? {
      ...line, pieces: line.pieces.map(piece => ({ ...piece,
        owner: artificial ? { kind: 'PERIPHERAL' as const } : { kind: 'STEM' as const, question: first.anchor } })),
    } : line);
    const changed = {
      ...input, source: { ...input.source,
        questions: [{ ...first, extensions: [{ ...first.extensions[0], endLine: artificial ? 2 : 3 }] }, second],
        pages: [page1, { ...page2, lines }] },
      pages: [input.pages[0], { ...input.pages[1], lines }],
    };
    expect(() => extractEnemObjective(changed)).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });

  it('mantém texto que cita o encerramento sem constituir delimitador', () => {
    const input = consolidate([
      reading(1, [block(1, ['ENEM', languages, 'Questão 07. O relato trata de'], 0.70)]),
      reading(2, [block(2, ['um trecho que diz “Fim da prova” como parte da narrativa.', end])]),
    ]);
    const [question] = extractEnemObjective(input).questions;
    expect(question.statement.text).toContain('“Fim da prova” como parte da narrativa.');
    expect(question.continuity.end).toBe('EXPLICIT_END');
  });

  it('recusa fechamento fabricado mesmo quando a fronteira adulterada o declara', () => {
    const input = consolidate([
      reading(1, [block(1, ['ENEM', languages, 'Questão 07. Pergunta', ...options], 0.70)]),
      reading(2, [block(2, ['Material independente sem delimitação'])]),
    ]);
    const [q] = input.source.questions;
    const boundary = { ...input.source.boundaries[0], decision: 'REJECTED' as const, evidence: ['EXPLICIT_END' as const] };
    expect(q.end).toBe('INTERRUPTED');
    expect(() => extractEnemObjective({
      ...input, source: { ...input.source, boundaries: [boundary], questions: [
        { ...q, end: 'EXPLICIT_END', continuation: 'NONE' },
      ] },
    })).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });

  it('resolve contexto com escopo explícito único e recusa troca por candidato de outro escopo', () => {
    const input = source('ENEM', languages, 'Texto para as questões 07 e 08.', 'Corpo comum.',
      'Questão 07. Primeiro candidato', ...options, 'Questão 007. Outro escopo', ...options,
      'Questão 08. Alvo comum', ...options, end);
    const [first, second, other] = input.source.questions.map(question => question.anchor);
    const questionScopes = [
      { documentId, question: first, scope: 'caderno-A' }, { documentId, question: second, scope: 'caderno-B' },
      { documentId, question: other, scope: 'caderno-A' },
    ];
    const recognizeContext: SharedContextRecognizer = evidence => {
      const recognition = recognizeSharedContext(evidence);
      return recognition.kind === 'START' ? { ...recognition, scope: 'caderno-A' } : recognition;
    };
    const scoped = consolidatePdfSharedContexts(input.source, { questionScopes, recognize: recognizeContext });
    const [context] = scoped.contexts;
    expect(context.association).toBe('CONFIRMED');
    expect(extractEnemObjective(scoped, { questionScopes, recognizeContext }).questions.map(q => q.contexts.length)).toEqual([1, 0, 1]);
    expect(() => extractEnemObjective(scoped)).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    const changed = { ...context, targets: [
      { number: 7, status: 'RESOLVED' as const, question: second }, context.targets[1],
    ] };
    expect(() => extractEnemObjective({
      ...scoped, contexts: [changed], contextsByQuestion: new Map([[second, [context.anchor]], [other, [context.anchor]]]),
    }, { questionScopes, recognizeContext })).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    const changedScope = { ...changed, scope: 'caderno-B', association: 'PARTIAL' as const, targets: [
      changed.targets[0], { number: 8, status: 'INCOMPATIBLE_SCOPE' as const },
    ] };
    expect(() => extractEnemObjective({ ...scoped, contexts: [changedScope],
      contextsByQuestion: new Map([[second, [context.anchor]]]),
    }, { questionScopes, recognizeContext })).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });

  it('recusa âncora de contexto inexistente no índice reverso', () => {
    const input = source('ENEM', languages, 'Texto para as questões 07 e 08.', 'Corpo comum.',
      'Questão 07. Primeira', ...options, 'Questão 08. Segunda', ...options, end);
    const [context] = input.contexts;
    const [first, next] = input.source.questions.map(question => question.anchor);
    const forged = { ...context.anchor };
    expect(() => extractEnemObjective({ ...input,
      contextsByQuestion: new Map([[first, [forged]], [next, [context.anchor]]]),
    })).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });

  it('recusa intervalo auxiliar de contexto adulterado mesmo com alvos corretos', () => {
    const input = source('ENEM', languages, 'Texto para as questões 07 e 08.', 'Corpo comum.',
      'Questão 07. Primeira', ...options, 'Questão 08. Segunda', ...options, end);
    const [context] = input.contexts;
    const terms = context.terms.map(term => ({ ...term, range: { start: 0, end: 1 } }));
    expect(() => extractEnemObjective({ ...input, contexts: [{ ...context, terms }] }))
      .toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });
});

describe('limites exatos e conteúdo em branco', () => {
  it.each([1_000, 1_001])('mantém completude coerente com %i fragmentos da questão', count => {
    const rows = Array.from({ length: count - 6 }, (_, i) => 'Linha de enunciado ' + i);
    const output = extract('ENEM', languages, 'Questão 07. Pergunta inicial', ...rows, ...options, end);
    const [q] = output.questions;
    const omissions = count - 1_000;
    const [first] = q.alternatives;
    expect(q.statement.text).toBe([' Pergunta inicial', ...rows].join('\n'));
    expect(q.structure).toBe(omissions ? 'PARTIAL' : 'COMPLETE');
    expect(q.issues.includes('FRAGMENT_LIMIT')).toBe(!!omissions);
    expect(q.alternatives.map(option => option.label.text)).toEqual(['A', 'B', 'C', 'D', 'E']);
    expect(first.body.text).toBe(' Primeira');
    expect(q.alternatives[4].body.text).toBe(omissions ? '' : ' Quinta');
    expect(q.alternatives[4].body.omittedFragmentCount).toBe(omissions);
    expect(q.marker.text).toBe('Questão 07.');
    expect(output.omittedFragmentCount).toBe(omissions);
  });

  it.each([1_000, 1_001])('mantém associação coerente com %i fragmentos do contexto', count => {
    const rows = Array.from({ length: count - 1 }, (_, i) => 'Linha do corpo ' + i);
    const output = extract('ENEM', languages, 'Texto para as questões 07 e 08.', ...rows,
      'Questão 07. Primeira', ...options, 'Questão 08. Segunda', ...options, end);
    const [context] = output.contexts;
    const omissions = count - 1_000;
    expect(context.source.association).toBe('CONFIRMED');
    expect(context.markers.text).toBe('Texto para as questões 07 e 08.');
    expect(context.body.text).toBe(rows.slice(0, 999).join('\n'));
    expect(context.body.omittedFragmentCount).toBe(omissions);
    expect(output.omittedFragmentCount).toBe(omissions);
    expect(output.questions.map(q => q.structure)).toEqual(Array(2).fill(omissions ? 'AMBIGUOUS' : 'COMPLETE'));
    expect(output.questions.every(q => q.issues.includes('UNRESOLVED_CONTEXT') === !!omissions)).toBe(true);
  });

  it('classifica enunciado e alternativa contendo somente espaços como sem conteúdo', () => {
    const result = extract('ENEM', languages, 'Questão 07. Assinale a alternativa correta.', 'A) Texto',
      'B)   ', 'C) Texto', 'D) Texto', 'E) Texto', 'Questão 08.   ', end);
    const [first, second] = result.questions;
    expect(first.alternatives[1].body.text).toBe('   ');
    expect(first.alternatives[1].status).toBe('EMPTY');
    expect(first.issues).toContain('EMPTY_ALTERNATIVE');
    expect(second.statement.text).toBe('   ');
    expect(second.issues).toContain('UNOBSERVED_STATEMENT');
    expect(result.questions.map(q => q.structure)).toEqual(['PARTIAL', 'PARTIAL']);
  });
});
