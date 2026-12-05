// @vitest-environment node

import { describe, expect, it } from 'vitest';
import {
  detectEnemStructure, extractEnemForeignLanguage, extractEnemObjective, recognizeEnemAlternativeMarker, recognizeEnemQuestionMarker,
} from '../src/document-engine/extractors/enem/index.ts';
import {
  consolidatePdfSharedContexts, reconstructPdfAlternatives, reconstructPdfCrossPageQuestions, segmentPdfQuestions,
  type QuestionMarkerRecognizer, type SharedContextRecognizer,
} from '../src/document-engine/segmentation/index.ts';
import {
  adaptPdfReadingLayout, normalizePdfSpatialDocument, normalizePdfSpatialPage, PdfSpatialCapture, reconstructPdfReadingOrder,
  reconstructPdfSpatialTextPage, type PdfReadingPage, type PdfSpatialTextItem, type ReconstructedPdfTextBlock,
} from '../src/document-engine/spatial/index.ts';
import { buildPdfFromTextStreams } from './helpers/pdf-test.helper.ts';
import { reconstructEnemObjective } from '../src/document-engine/extractors/enem/enem-objective-extractor.ts';
import { recognizeSharedContext } from '../src/document-engine/segmentation/shared-context-recognizer.ts';

const documentId = 'idiomas-sinteticos';
const languages = 'LINGUAGENS, CÓDIGOS E SUAS TECNOLOGIAS';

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
  return consolidate([reading(1, [block(1, ['ENEM', languages, ...texts])])]);
}

function extract(...texts: string[]) {
  return extractEnemForeignLanguage(source(...texts));
}

function answers(prefix: string) {
  return [...'ABCDE'].map(letter => `${letter}) ${prefix} ${letter}`);
}

describe('localidade da incerteza na extração especializada', () => {
  type Entry = Omit<PdfSpatialTextItem, 'pageNumber' | 'sourceIndex'>;
  const text = (value: string, x: number, y: number, width = 220, height = 10): Entry => ({
    text: value, width, height, direction: 'ltr', hasEOL: false, fontName: 'f',
    origin: [x, y], transform: [height, 0, 0, height, x, y],
  });
  const column = (lines: readonly string[], start: number) => lines.map((line, i) => text(line, 50, start - 15 * i));
  const headings = ['SIMULADO ENEM', 'ANO 2025', languages, 'LÍNGUA INGLESA'];
  const questions = ['Questao 008. Oitava pergunta.', ...options, 'Questao 009. Nona pergunta.', ...options, end];
  const context = ['Texto para as questões 008 e 009', 'Texto compartilhado pelas duas questões.'];
  const quote = (rows: number, y: number) => [
    text('Citação longa segue', 50, y, 100),
    text('Questao 002. Excerto incidental.', 163, y, 120),
    ...Array.from({ length: rows }, (_, i) => text('Glosa ' + i, 50, y - 5 - 0.49 * i, 0.9, 0.36)),
  ];
  function fixture(...entries: readonly Entry[][]) {
    const provenance = new Map(entries.map((items, index) => {
      const pageNumber = index + 1;
      const source = {
        pageNumber, rotation: 0,
        userSpace: { unit: 'PDF_USER_UNIT', userUnit: 1, bounds: [0, 0, 600, 800], width: 600, height: 800 },
        viewport: { unit: 'PDFJS_VIEWPORT_UNIT', scale: 1, width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] },
        physicalDimensions: { unit: 'PDF_POINT', width: 600, height: 800 },
        textItems: items.map((item, sourceIndex) => ({ ...item, pageNumber, sourceIndex })),
        fontStyles: [{ fontName: 'f', fontFamily: 'serif', vertical: false, ascent: 0.8, descent: -0.2 }],
      } satisfies Parameters<typeof normalizePdfSpatialPage>[0];
      return [pageNumber, source] as const;
    }));
    const pages = [...provenance.values()].map(source => ({
      documentId,
      source: reconstructPdfAlternatives(segmentPdfQuestions(
        reconstructPdfReadingOrder(reconstructPdfSpatialTextPage(normalizePdfSpatialPage(source))),
        recognizeEnemQuestionMarker,
      ), recognizeEnemAlternativeMarker),
    }));
    return consolidatePdfSharedContexts(reconstructPdfCrossPageQuestions({ documentId, pages },
      undefined, recognizeEnemAlternativeMarker, provenance));
  }
  const localizedCount = (input: ReturnType<typeof fixture>) => input.pages.flatMap(page =>
    page.unresolved.filter(item => item.reason === 'ANALYSIS_LIMIT')).length;

  it.each([64, 65])('confirma conteúdo, contexto e idioma com %s glosas antes do cabeçalho', count => {
    const input = fixture([...quote(count, 700), ...column([...headings, ...context, ...questions], 400)]);
    expect(localizedCount(input)).toBe(count === 65 ? 1 : 0);
    const out = extractEnemForeignLanguage(input);
    expect(out.objective.questions.map(q => [q.originalNumber, q.structure, q.alternatives.length]))
      .toEqual([['008', 'COMPLETE', 5], ['009', 'COMPLETE', 5]]);
    expect(out.candidates.map(c => [c.status, c.language])).toEqual([['RESOLVED', 'INGLES'], ['RESOLVED', 'INGLES']]);
    expect(out.objective.contexts.map(c => c.source.association)).toEqual(['CONFIRMED']);
  });

  it('preserva escopo delimitado antes de uma barreira distante', () => {
    const input = fixture([...quote(65, 210), ...column([...headings, ...questions], 710)]);
    expect(localizedCount(input)).toBe(1);
    expect(extractEnemForeignLanguage(input).candidates.map(c => [c.status, c.language]))
      .toEqual([['RESOLVED', 'INGLES'], ['RESOLVED', 'INGLES']]);
  });

  it('suspende a ligação quando a barreira fica entre o cabeçalho e as questões', () => {
    const input = fixture([...quote(65, 615), ...column(headings, 700), ...column(questions, 570)]);
    expect(localizedCount(input)).toBe(1);
    const out = extractEnemForeignLanguage(input);
    expect(out.candidates.map(c => [c.status, c.language])).toEqual([['SUSPENDED', null], ['SUSPENDED', null]]);
    expect(out.objective.questions.every(q => q.issues.includes('UNRESOLVED_CONTENT'))).toBe(true);
  });

  it('suspende o idioma quando a caixa da citação intercepta a caixa do cabeçalho', () => {
    const input = fixture([...quote(65, 700), ...column(headings.slice(0, 3), 775),
      text('LÍNGUA INGLESA', 50, 706, 220, 15), ...column(questions, 650)]);
    expect(localizedCount(input)).toBe(1);
    const out = extractEnemForeignLanguage(input);
    expect(out.candidates.map(candidate => [candidate.status, candidate.language]))
      .toEqual([['SUSPENDED', null], ['SUSPENDED', null]]);
  });

  it.each(['anterior', 'posterior'])('preserva o escopo independente com barreira em página %s', border => {
    const document = column([...headings, ...context, ...questions], 640);
    const affected = quote(65, 700);
    const input = border === 'anterior' ? fixture(affected, document) : fixture(document, affected);
    expect(localizedCount(input)).toBe(1);
    expect(extractEnemForeignLanguage(input).candidates.map(candidate => [candidate.status, candidate.language]))
      .toEqual([['RESOLVED', 'INGLES'], ['RESOLVED', 'INGLES']]);
  });

  it('preserva a região documentada entre duas barreiras independentes', () => {
    const input = fixture([...quote(65, 745), ...column([...headings, ...questions], 610), ...quote(65, 160)]);
    expect(localizedCount(input)).toBe(2);
    expect(extractEnemForeignLanguage(input).candidates.map(candidate => [candidate.status, candidate.language]))
      .toEqual([['RESOLVED', 'INGLES'], ['RESOLVED', 'INGLES']]);
  });

  it('preserva ambiguidade quando uma barreira interrompe as alternativas', () => {
    const lines = [...headings, ...questions];
    const input = fixture([...quote(65, 565), ...column(lines.slice(0, 7), 700), ...column(lines.slice(7), 510)]);
    expect(localizedCount(input)).toBe(1);
    const out = extractEnemForeignLanguage(input);
    expect(out.candidates[0]).toMatchObject({ status: 'SUSPENDED', language: null,
      question: { originalNumber: '008', structure: 'AMBIGUOUS', issues: expect.arrayContaining(['UNRESOLVED_CONTENT']) } });
    expect(out.candidates[0].question.alternatives.map(a => a.label.text)).toEqual(['A', 'B']);
  });

  it('mantém a proteção global se também houver texto genuinamente não posicionado', () => {
    const degenerate = { ...text('Trecho sem geometria', 420, 550, 120), transform: [10, 0, 10, 0, 420, 550] as const };
    const input = fixture([...quote(65, 700), ...column([...headings, ...questions], 400), degenerate]);
    expect(localizedCount(input)).toBe(1);
    const out = extractEnemForeignLanguage(input);
    expect(out.candidates).toHaveLength(2);
    expect(out.candidates.every(c => c.status === 'SUSPENDED' && c.language === null &&
      c.issues.includes('UNRELIABLE_ORDER'))).toBe(true);
  });

  it.each(['texto', 'geometria', 'marca'])('rejeita adulteração posterior à continuidade de %s', field => {
    const input = fixture([...quote(65, 700), ...column([...headings, ...context, ...questions], 400)]);
    const { block: affected } = input.pages[0].unresolved.find(e => e.reason === 'ANALYSIS_LIMIT')!;
    const [line] = affected.lines;
    if (field === 'texto') Object.assign(affected, { text: '' });
    if (field === 'geometria') {
      const geometry = { ...line.geometry, visibleBounds: { ...line.geometry.visibleBounds!, y: 0.75 } };
      Object.assign(line, { geometry });
      Object.assign(affected, { geometry });
    }
    if (field === 'marca') Object.assign(line, { association: undefined });
    expect(() => extractEnemObjective(input)).toThrow(expect.objectContaining({ code: 'INVALID_PAGE' }));
    expect(() => extractEnemForeignLanguage(input)).toThrow(expect.objectContaining({ code: 'INVALID_PAGE' }));
  });

  const interrupted = (following?: Entry[]) => fixture([
    ...column([...headings, ...questions.slice(0, 6)], 730),
    ...quote(65, 540),
    ...column(questions.slice(6), 470),
  ], ...(following ? [following] : []));

  function rejectEnding(input: ReturnType<typeof fixture>, code = 'INVALID_PAGE') {
    expect(() => extractEnemObjective(input)).toThrow(expect.objectContaining({ code }));
    expect(() => extractEnemForeignLanguage(input)).toThrow(expect.objectContaining({ code }));
  }

  it.each(['alternativa', 'enunciado', 'texto incidental', 'delimitador posterior', 'delimitador de outra página'])(
    'rejeita encerramento explícito fabricado com %s', kind => {
      const input = interrupted(column([end], 700));
      const question = input.source.questions[0];
      const segment = question.original.source;
      expect(segment.end.reason).toBe('SPATIAL_INTERRUPTION');
      const objective = extractEnemForeignLanguage(input);
      expect(objective.candidates[0]).toMatchObject({ status: 'SUSPENDED', language: null, question: {
        structure: 'AMBIGUOUS', continuity: { end: 'INTERRUPTED' },
      } });
      expect(objective.candidates[0].question.alternatives).toHaveLength(5);
      const find = (pageIndex: number, value: string) =>
        input.source.pages[pageIndex].lines.find(({ unit }) => unit.line.text === value)!.unit;
      const units = {
        'alternativa': segment.units.at(-1)!,
        'enunciado': segment.units[0],
        'texto incidental': find(0, 'Citação longa segue'),
        'delimitador posterior': find(0, end),
        'delimitador de outra página': find(1, end),
      };
      const unit = units[kind as keyof typeof units];
      const boundary = { unit, range: unit.range, evidence: 'EXPLICIT_END', originalNumber: null };
      Object.assign(segment, { status: 'DELIMITED', end: { reason: 'EXPLICIT_END', continuation: 'NONE', boundary } });
      Object.assign(question, { end: 'EXPLICIT_END', continuation: 'NONE' });
      expect(() => reconstructPdfCrossPageQuestions({
        documentId, pages: input.source.pages.map(({ source }) => ({ documentId, source })),
      })).toThrow(expect.objectContaining({ code: 'INVALID_PAGE' }));
      rejectEnding(input);
    },
  );

  it.each(['segmentação', 'continuidade', 'ambas'])('rejeita fim de página fabricado em %s', layer => {
    const input = interrupted();
    const question = input.source.questions[0];
    expect(question.original.source.end.reason).toBe('SPATIAL_INTERRUPTION');
    if (layer !== 'continuidade') {
      Object.assign(question.original.source, { status: 'INCOMPLETE', end: { reason: 'PAGE_END', continuation: 'POSSIBLE' } });
    }
    if (layer !== 'segmentação') Object.assign(question, { end: 'PAGE_END', continuation: 'POSSIBLE' });
    rejectEnding(input, layer === 'continuidade' ? 'INVALID_INPUT' : 'INVALID_PAGE');
  });

  it('rejeita transformar um início real além da barreira em encerramento por nova questão', () => {
    const input = interrupted();
    const [first, second] = input.source.questions;
    expect(first.original.source.end.reason).toBe('SPATIAL_INTERRUPTION');
    Object.assign(first.original.source, { status: 'DELIMITED',
      end: { reason: 'NEW_START', continuation: 'NONE', boundary: second.original.source.marker } });
    Object.assign(first, { end: 'NEXT_QUESTION', continuation: 'NONE' });
    rejectEnding(input);
  });

  it('rejeita fabricar continuidade transpondo uma suspensão canônica', () => {
    const input = fixture([...column([...headings, ...questions.slice(0, 6)], 730), ...quote(65, 540)], column([end], 700));
    const [question] = input.source.questions;
    expect(question).toMatchObject({ end: 'INTERRUPTED', continuation: 'UNDETERMINED' });
    const [boundary] = input.source.boundaries;
    Object.assign(question, { end: 'EXPLICIT_END', continuation: 'NONE' });
    Object.assign(boundary, { decision: 'REJECTED', evidence: ['EXPLICIT_END'], suspension: undefined });
    rejectEnding(input, 'INVALID_INPUT');
  });

  it('rejeita um marcador de fim fabricado fora do segmento em página sem incerteza', () => {
    const input = fixture(column(['Texto editorial sem questão', ...headings, ...questions], 730));
    const segmentation = input.source.pages[0].source.source;
    const entry = segmentation.unassociated.find(({ unit }) => unit.line.text === 'Texto editorial sem questão')!;
    expect(entry.reason).toBe('OUTSIDE_SEGMENT');
    Object.assign(entry, { reason: 'END_MARKER' });
    rejectEnding(input);
  });

  it('rejeita deslocar a ordem canônica de um delimitador real junto com a segmentação', () => {
    const input = interrupted();
    const readingPage = input.source.pages[0].source.source.source;
    const delimiter = readingPage.readingOrder.find(({ block }) => block.lines.some(line => line.text === end))!;
    expect(readingPage.readingOrder[0]).not.toBe(delimiter);
    Object.assign(readingPage, { readingOrder: [delimiter, ...readingPage.readingOrder.filter(entry => entry !== delimiter)] });
    const altered = reconstructPdfAlternatives(segmentPdfQuestions(readingPage, recognizeEnemQuestionMarker), recognizeEnemAlternativeMarker);
    expect(() => reconstructPdfCrossPageQuestions({ documentId, pages: [{ documentId, source: altered }] }))
      .toThrow(expect.objectContaining({ code: 'INVALID_PAGE' }));
  });

  it('aceita a função, a posição e o alcance de um delimitador genuíno antes da barreira', () => {
    const input = fixture([...column([...headings, ...questions.slice(0, 6), end], 730), ...quote(65, 490)]);
    const [question] = input.source.questions;
    expect(question.original.source.end).toMatchObject({
      reason: 'EXPLICIT_END', boundary: { unit: { line: { text: end } } },
    });
    expect(localizedCount(input)).toBe(1);
    const recreated = structuredClone({ ...input, pages: input.pages.map(page => ({
      lines: page.lines, source: page.source, unresolved: page.unresolved, unassigned: page.unassigned,
    })) });
    Object.assign(recreated.pages[0].source.source, { diagnostics: [], omittedDiagnosticCount: 0 });
    expect(extractEnemForeignLanguage(recreated).candidates[0]).toMatchObject({
      status: 'RESOLVED', language: 'INGLES', question: { structure: 'COMPLETE' },
    });
  });

  it('aceita o primeiro delimitador autêntico da página seguinte', () => {
    const input = fixture(column([...headings, ...questions.slice(0, 6)], 730), column([end], 700));
    const [question] = input.source.questions;
    expect(question.original.source.end.reason).toBe('PAGE_END');
    expect(question).toMatchObject({ end: 'EXPLICIT_END', continuation: 'NONE' });
    expect(extractEnemObjective(input).questions[0].continuity.end).toBe('EXPLICIT_END');
  });

  const overlappingLane = [
    text('Trecho sobreposto inicial', 48, 625, 105),
    text('Questao 002. Excerto', 81, 619, 116),
    text('Trecho sobreposto final', 57, 613, 107),
  ];
  const localColumn = (lines: readonly string[], x = 350, y = 755, width = 190) =>
    lines.map((line, index) => text(line, x, y - 14 * index, width));

  it('recupera questões, alternativas, contexto e idioma em pista geometricamente independente', () => {
    const input = fixture([...overlappingLane, ...localColumn([...headings, ...context, ...questions])]);
    const readingPage = input.source.pages[0].source.source.source;
    expect(readingPage).toMatchObject({ kind: 'AMBIGUOUS', bands: [{ localOnly: true }] });
    expect(readingPage.unresolved).toHaveLength(2);
    expect(readingPage.source.lines.flatMap(line => line.items)).toHaveLength(overlappingLane.length +
      headings.length + context.length + questions.length);
    const out = extractEnemForeignLanguage(input);
    expect(out.objective.questions.map(q => [q.originalNumber, q.structure, q.alternatives.length]))
      .toEqual([['008', 'COMPLETE', 5], ['009', 'COMPLETE', 5]]);
    expect(out.objective.contexts.map(c => c.source.association)).toEqual(['CONFIRMED']);
    expect(out.candidates.map(c => [c.status, c.language])).toEqual([['RESOLVED', 'INGLES'], ['RESOLVED', 'INGLES']]);

    Object.assign(readingPage.bands[0], { localOnly: undefined });
    rejectEnding(input);
  });

  it('rejeita vincular o contexto a uma pista recuperada sem ordem relativa demonstrada', () => {
    const input = fixture([
      ...overlappingLane,
      ...localColumn([...headings, 'Texto para as questões 008 e 046', context[1], ...questions.slice(0, 6), end], 231, 755, 140),
      ...localColumn(['Questao 046. Pergunta independente.', ...options, end], 405, 689, 155),
    ]);
    const readingPage = input.source.pages[0].source.source.source;
    expect(readingPage.readingOrder.map(entry => entry.columnIndex)).toEqual([1, 2]);
    expect(input.contexts[0].targets.map(({ status }) => status)).toEqual(['RESOLVED', 'INCOMPATIBLE_POSITION']);
    const { objective } = extractEnemForeignLanguage(input);
    expect(objective.contexts[0].source.association).toBe('PARTIAL');
    expect(objective.questions.map(question => [question.originalNumber, question.area])).toEqual([
      ['008', 'LINGUAGENS'], ['046', null],
    ]);
    expect(objective.questions[1].issues).not.toContain('CONTRADICTORY_SECTION');
  });

  it('conserva a interrupção entre páginas quando a questão começou em uma pista recuperada', () => {
    const input = fixture([...overlappingLane,
      ...localColumn([...headings, ...questions.slice(0, 6), 'Complemento da última alternativa.'])], column([end], 700));
    const [question] = input.source.questions;
    expect(question.original.source.end.reason).toBe('SPATIAL_INTERRUPTION');
    expect(question).toMatchObject({ end: 'INTERRUPTED', continuation: 'UNDETERMINED', extensions: [] });
    expect(extractEnemForeignLanguage(input).candidates[0]).toMatchObject({ status: 'SUSPENDED', language: null });
  });

  it('mantém proteção global quando uma faixa local coexiste com texto sem posição', () => {
    const withoutGeometry = { ...text('Texto sem posição', 270, 610, 35), transform: [10, 0, 10, 0, 270, 610] as const };
    const input = fixture([...overlappingLane, ...localColumn([...headings, ...context, ...questions]), withoutGeometry]);
    expect(input.source.pages[0].source.source.source.bands[0].localOnly).toBe(true);
    const out = extractEnemForeignLanguage(input);
    expect(out.candidates).toEqual([]);
    expect(out.objective.questions.map(question => [question.originalNumber, question.structure]))
      .toEqual([['008', 'AMBIGUOUS'], ['009', 'AMBIGUOUS']]);
    expect(out.objective.contexts.map(context => context.source.association)).toEqual(['REJECTED']);
  });
});

describe('escopos e identidade linguística', () => {
  it.each([['INGLÊS', 'ESPANHOL'], ['ESPANHOL', 'INGLÊS']])('preserva variantes na ordem %s seguida de %s', (first, second) => {
    const result = extract(first, 'Questão 01. Primeira versão 😀', ...answers('Primeira'), end,
      second, 'Questão 001. Segunda versão', ...answers('Segunda'), end);
    expect(result.candidates.map(candidate => [candidate.language, candidate.question.originalNumber, candidate.textualStructure]))
      .toEqual([[first === 'INGLÊS' ? 'INGLES' : 'ESPANHOL', '01', 'COMPLETE'],
        [second === 'INGLÊS' ? 'INGLES' : 'ESPANHOL', '001', 'COMPLETE']]);
    expect(new Set(result.candidates.map(candidate => candidate.question.anchor)).size).toBe(2);
    expect(result.candidates.map(candidate => candidate.question.alternatives[4].body.text.trim()))
      .toEqual(['Primeira E', 'Segunda E']);
    expect(result.candidates[0].question.statement.text).toContain('😀');
    expect(result.scopes.map(scope => [scope.closing.reason, scope.questions.length])).toEqual([['EXPLICIT_END', 1], ['EXPLICIT_END', 1]]);
    expect(result.objective.recognition).toMatchObject({ provenance: 'UNVERIFIED', detection: { confidence: null } });
    expect(result.candidates.every(candidate => candidate.question.documentaryCompleteness === 'UNVERIFIED')).toBe(true);
    expect(result.requiresHumanReview).toBe(true);
  });

  it.each([['LÍNGUA INGLESA', 'INGLES'], ['LÍNGUA ESPANHOLA', 'ESPANHOL']])(
    'resolve uma única variante %s fora da faixa convencional', (label, language) => {
      const result = extract('  ' + label + ':  ', 'Questão 017. Pergunta em português', ...options, end);
      expect(result.candidates).toHaveLength(1);
      expect(result.candidates[0]).toMatchObject({ language, status: 'RESOLVED', question: { originalNumber: '017' } });
      const [{ location }] = result.scopes[0].evidence;
      expect(location.source.unit.line.text.slice(location.range.start, location.range.end)).toBe(label + ':');
    },
  );

  it('reconhece compatibilidade sem modificar a decisão original', () => {
    const input = source('INGLÊS', 'Questão 01. Primeira', ...options, 'Questão 02. Segunda', ...options, end);
    const result = extractEnemForeignLanguage(input);
    const detection = detectEnemStructure(input);
    expect(result.objective.recognition.detection).toEqual(detection.detection);
    expect(result.objective.recognition.detection.status).toBe('MATCH');
  });

  it('preserva ambos os candidatos de mesmo idioma e número como ambíguos', () => {
    const result = extract('INGLÊS', 'Questão 01. Uma', ...options, 'Questão 001. Outra', ...options, end);
    expect(result.candidates.map(candidate => [candidate.status, candidate.language, candidate.issues]))
      .toEqual(Array(2).fill(['AMBIGUOUS', null, ['REPEATED_VARIANT_NUMBER']]));
    expect(result.scopes[0].questions).toHaveLength(2);
  });

  it('distingue texto completo de idioma indeterminado', () => {
    const result = extract('LÍNGUA ESTRANGEIRA', 'Questão 01. Enunciado', ...options, end);
    expect(result.candidates[0]).toMatchObject({
      language: null, status: 'UNDETERMINED', textualStructure: 'COMPLETE', issues: ['INSUFFICIENT_HEADING'],
    });
    expect(result.objective.recognition.detection.status).toBe('POSSIBLE_MATCH');
  });

  it('registra conflito entre cabeçalhos concorrentes antes do mesmo marcador', () => {
    const result = extract('INGLÊS', 'ESPANHOL', 'Questão 01. Enunciado', ...options, end);
    expect(result.candidates[0]).toMatchObject({ status: 'CONTRADICTORY', language: null, issues: ['CONFLICTING_LABELS'] });
    expect(result.scopes[0].evidence.map(item => item.language)).toEqual(['INGLES', 'ESPANHOL']);
  });

  it('preserva uma reinicialização sem cabeçalho sem adivinhar a variante', () => {
    const result = extract('ESPANHOL', 'Questão 02. Anterior', ...options, 'Questão 01. Reinício', ...options, end);
    expect(result.candidates.map(candidate => [candidate.status, candidate.language]))
      .toEqual([['RESOLVED', 'ESPANHOL'], ['UNDETERMINED', null]]);
    expect(result.scopes[0].closing.reason).toBe('NUMBER_RESTART');
  });

  it.each([['INGLÊS', 'ESPANHOL', 'INGLES'], ['ESPANHOL', 'INGLÊS', 'ESPANHOL']])(
    'preserva %s quando %s aparece na continuação de uma alternativa', (heading, incidental, expected) => {
      const result = extract(heading, 'Questão 01. Um', ...options.slice(0, 2), incidental, ...options.slice(2),
        'Questão 02. Dois', ...options, end);
      expect(result.candidates.map(candidate => candidate.language)).toEqual([expected, expected]);
      expect(result.candidates[0].question.alternatives[1].body.text).toContain(incidental);
      expect(result.candidates[0].question.unclassified.text).not.toContain(incidental);
    },
  );

  it('preserva rótulo de fronteira ainda pertencente à alternativa e sinaliza a variante seguinte', () => {
    const result = extract('INGLÊS', 'Questão 01. Um', ...options, 'ESPANHOL', 'Questão 001. Dois', ...options, end);
    expect(result.candidates.map(candidate => [candidate.status, candidate.language, candidate.issues]))
      .toEqual([['RESOLVED', 'INGLES', []], ['AMBIGUOUS', null, ['OWNED_LABEL']]]);
    expect(result.candidates[0].question.alternatives[4].body.text).toContain('ESPANHOL');
    expect(result.scopes[1].evidence[0].kind).toBe('OWNED_LABEL');
    expect(extractEnemObjective(source('INGLÊS', 'Questão 01. Um', ...options, 'ESPANHOL',
      'Questão 001. Dois', ...options, end)).questions[0].unclassified.text).toContain('ESPANHOL');
  });

  it('ignora menções incidentais, rótulos sem aproximação corroborada e extremos com Unicode suplementar', () => {
    const result = extract('INGLÊS', 'Nota intermediária', '😀 INGLÊS', 'INGLÊS 😀', 'Questão 06. Cite o espanhol.',
      ...options, end);
    expect(result.candidates).toEqual([]);
    expect(result.scopes).toEqual([]);
    expect(result.objective.questions[0].statement.text).toBe(' Cite o espanhol.');
  });

  it('preserva a redação e a questão regular depois de um fechamento', () => {
    const result = extract('INGLÊS', 'Questão 01. Foreign text', ...options, end, 'Questão 06. Um texto em inglês',
      ...options, 'PROPOSTA DE REDAÇÃO', 'TEXTOS MOTIVADORES', 'ESPANHOL', 'Questão 07. Texto motivador', ...options, end);
    expect(result.candidates).toHaveLength(1);
    expect(result.objective.questions.slice(1).map(question => question.kind)).toEqual(['OBJECTIVE_CANDIDATE', 'ESSAY_SECTION']);
    expect(result.objective.questions[2]).toMatchObject({ structure: 'NOT_EXTRACTABLE', alternatives: [] });
  });

  it('mantém documento incompatível sem atribuição linguística', () => {
    const input = consolidate([reading(1, [block(1, ['PROVA FUVEST', 'ESPANHOL', 'Questão 01. Uma', ...options, end])])]);
    expect(extractEnemForeignLanguage(input)).toMatchObject({ candidates: [], scopes: [],
      objective: { outcome: 'INCOMPATIBLE', recognition: { detection: { status: 'NO_MATCH' } } } });
  });

  it('produz resultado equivalente e preserva a entrada', () => {
    const input = source('INGLÊS', 'Questão 01. Antes 😀 depois', ...options, end);
    const snapshot = structuredClone(input);
    const result = extractEnemForeignLanguage(input);
    expect(extractEnemForeignLanguage(structuredClone(input))).toEqual(result);
    expect(input).toEqual(snapshot);
  });
});

describe('continuidade e integridade de referências', () => {
  function continued() {
    return consolidate([
      reading(1, [block(1, ['Página 1', 'Caderno experimental'], 0.032, 'margem'),
        block(1, ['ENEM', languages, 'INGLÊS', 'Questão 01. Discuta o efeito de'], 0.70)]),
      reading(2, [block(2, ['um reagente 😀', 'Página 2', 'Caderno experimental', 'e seu resultado.', end,
        'ESPANHOL', 'Questão 001. Segunda variante', ...options, end], 0.01)]),
    ]);
  }

  it('preserva periferia, texto suplementar e delimitador da primeira variante', () => {
    const input = continued();
    expect(input.source.boundaries[0]).toMatchObject({ decision: 'CONTINUED', prefixStop: 'EXPLICIT_END' });
    const { candidates, scopes } = extractEnemForeignLanguage(input);
    expect(candidates.map(item => item.language)).toEqual(['INGLES', 'ESPANHOL']);
    const [first] = candidates;
    expect(first.question.statement.text.trim()).toBe('Discuta o efeito de\num reagente 😀\ne seu resultado.');
    expect(first.question.continuity.extensions).toEqual([{ pageNumber: 2, startLine: 0, endLine: 4 }]);
    expect(first.question.statement.fragments.find(fragment => fragment.text.includes('😀'))?.range.end).toBe('um reagente 😀'.length);
    expect(scopes[0].closing.boundary).toBe(input.source.boundaries[0]);
    expect(input.pages[1].lines.slice(1, 3).map(line => line.pieces[0].owner.kind)).toEqual(['PERIPHERAL', 'PERIPHERAL']);
  });

  it.each([5, 6])('rejeita extensão e propriedade adulteradas até índice %i', endLine => {
    const input = continued();
    const [first, second] = input.source.questions;
    const lines = input.source.pages[1].lines.map((line, index) => index < 4 || index >= endLine ? line : {
      ...line, pieces: line.pieces.map(piece => ({ ...piece, owner: { kind: 'STEM' as const, question: first.anchor } })),
    });
    const altered = { ...first, extensions: [{ ...first.extensions[0], endLine }] };
    expect(() => extractEnemForeignLanguage({ ...input, source: { ...input.source, questions: [altered, second],
      pages: [input.source.pages[0], { ...input.source.pages[1], lines }] },
    pages: [input.pages[0], { ...input.pages[1], lines }] })).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });

  it('não herda idioma estrutural através de página ausente', () => {
    const result = extractEnemForeignLanguage(consolidate([
      reading(1, [block(1, ['ENEM', languages, 'INGLÊS', 'Questão 01. Antes'], 0.70)]),
      reading(3, [block(3, ['Questão 02. Depois', ...options, end])]),
    ]));
    expect(result.candidates.map(item => item.question.number)).toEqual([1]);
    expect(result.scopes[0].closing.boundary?.evidence).toContain('PAGE_GAP');
    expect(result.objective.questions[1].statement.text.trim()).toBe('Depois');
  });

  it('rejeita divisão de par substituto em partição efetiva', () => {
    const input = source('ESPANHOL', 'Questão 01. Antes 😀 depois', ...options, end);
    const [page] = input.pages;
    const lines = page.lines.map(line => {
      const offset = line.unit.line.text.indexOf('😀');
      if (offset < 0) return line;
      return { ...line, pieces: line.pieces.map((piece, index) => index === 0 ?
        { ...piece, range: { ...piece.range, end: offset + 1 } } : { ...piece, range: { ...piece.range, start: offset + 1 } }) };
    });
    expect(() => extractEnemForeignLanguage({ ...input, pages: [{ ...page, lines }] }))
      .toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });
});

describe('contextos e declarações de escopo', () => {
  function scopedFixture(useSpanish = false) {
    const input = source('INGLÊS', 'Texto para as questões 01 e 02.', 'Apoio em comum.',
      'Questão 01. Primeira', ...options, 'Questão 02. Segunda', ...options, end,
      'ESPANHOL', 'Questão 001. Variante de espanhol', ...options, end);
    const [english, second, spanish] = input.source.questions.map(question => question.anchor);
    const questionScopes = [english, second, spanish].map(question => ({ documentId, question: { ...question },
      scope: (question === english || question === second) !== useSpanish ? 'coleção-A' : 'coleção-B' }));
    const recognizeContext: SharedContextRecognizer = evidence => {
      const recognition = recognizeSharedContext(evidence);
      return recognition.kind === 'START' ? { ...recognition, scope: 'coleção-A' } : recognition;
    };
    const scoped = consolidatePdfSharedContexts(input.source, { questionScopes, recognize: recognizeContext });
    return { scoped, extractionOptions: { questionScopes, recognizeContext } };
  }

  it('preserva contexto, unicidade e proveniência das declarações externas', () => {
    const { scoped, extractionOptions } = scopedFixture();
    const result = extractEnemForeignLanguage(scoped, extractionOptions);
    const [context] = result.objective.contexts;
    expect(context.source.association).toBe('CONFIRMED');
    expect(context.body.text).toBe('Apoio em comum.');
    expect(result.candidates.map(({ question }) => question.contexts)).toEqual([[context.source.anchor], [context.source.anchor], []]);
    expect(result.candidates.map(({ question }) => question.statement.text.trim())).toEqual(['Primeira', 'Segunda', 'Variante de espanhol']);
    expect(result.candidates.map(candidate => [candidate.language, candidate.externalScope?.scope]))
      .toEqual([['INGLES', 'coleção-A'], ['INGLES', 'coleção-A'], ['ESPANHOL', 'coleção-B']]);
    expect(result.candidates[0].externalScope?.question).not.toBe(result.candidates[0].question.anchor);
  });

  it('rejeita declarações e índices concordantes entre si, mas contraditórios com o cabeçalho', () => {
    const { scoped, extractionOptions } = scopedFixture(true);
    const [context] = scoped.contexts;
    expect(context.targets.map(target => target.status)).toEqual(['RESOLVED', 'INCOMPATIBLE_SCOPE']);
    expect(scoped.contextsByQuestion.get(scoped.source.questions[2].anchor)).toEqual([context.anchor]);
    expect(extractEnemObjective(scoped, extractionOptions).outcome).toBe('REVIEW_REQUIRED');
    expect(() => extractEnemForeignLanguage(scoped, extractionOptions)).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });

  it('rejeita troca coordenada de âncora, alvo e índice reverso e alterações nos offsets do marcador', () => {
    const { scoped, extractionOptions } = scopedFixture();
    const [context] = scoped.contexts;
    const [, second, spanish] = scoped.source.questions.map(question => question.anchor);
    expect(() => extractEnemForeignLanguage({ ...scoped, contexts: [{ ...context, targets: [
      { status: 'RESOLVED', number: 1, question: spanish }, context.targets[1],
    ] }], contextsByQuestion: new Map([[spanish, [context.anchor]], [second, [context.anchor]]]) }, extractionOptions))
      .toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    expect(() => extractEnemForeignLanguage({ ...scoped, contexts: [{
      ...context, terms: context.terms.map(term => ({ ...term, range: { start: term.range.start - 1, end: term.range.end } })),
    }] }, extractionOptions)).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });

  it('preserva ambiguidade global por número e resultado textual separado', () => {
    const result = extract('LÍNGUA INGLESA', 'Texto para as questões 01 e 02.', 'Apoio comum.',
      'Questão 01. Primeira', ...options, 'Questão 02. Segunda', ...options, end,
      'LÍNGUA ESPANHOLA', 'Questão 001. Outra variante', ...options, end);
    expect(result.objective.contexts[0].source.targets.map(target => target.status)).toEqual(['AMBIGUOUS', 'RESOLVED']);
    expect(result.candidates.map(candidate => candidate.question.contexts.length)).toEqual([0, 1, 0]);
    expect(result.candidates[1]).toMatchObject({ status: 'SUSPENDED', language: null, textualStructure: 'AMBIGUOUS' });
  });

  it('aceita contexto sem escopo explícito entre variantes quando os alvos são únicos e posteriores', () => {
    const result = extract('INGLÊS', 'Texto para as questões 01 e 03.', 'Apoio comum.',
      'Questão 01. Primeira', ...options, end, 'ESPANHOL', 'Questão 03. Segunda', ...options, end);
    const [context] = result.objective.contexts;
    expect(context.source.association).toBe('CONFIRMED');
    expect(result.candidates.map(candidate => candidate.question.contexts)).toEqual([[context.source.anchor], [context.source.anchor]]);
    expect(result.candidates.map(candidate => candidate.language)).toEqual(['INGLES', 'ESPANHOL']);
  });

  it('rejeita alvo anterior mesmo quando o índice reverso adulterado concorda', () => {
    const input = source('INGLÊS', 'Questão 01. Anterior', ...options, end,
      'ESPANHOL', 'Texto para as questões 01 e 02.', 'Apoio comum.', 'Questão 02. Posterior', ...options, end);
    const [context] = input.contexts;
    const [first, second] = input.source.questions.map(question => question.anchor);
    expect(context.targets.map(target => target.status)).toEqual(['INCOMPATIBLE_POSITION', 'RESOLVED']);
    expect(() => extractEnemForeignLanguage({ ...input, contexts: [{ ...context, association: 'CONFIRMED', targets: [
      { number: 1, status: 'RESOLVED', question: first }, context.targets[1],
    ] }], contextsByQuestion: new Map([[first, [context.anchor]], [second, [context.anchor]]]) }))
      .toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });

  it('não transforma declaração de outro documento em evidência linguística', () => {
    const input = source('LÍNGUA ESTRANGEIRA', 'Questão 01. Indeterminada', ...options, end);
    expect(() => extractEnemForeignLanguage(input, { questionScopes: [
      { documentId: 'outro-documento', question: input.source.questions[0].anchor, scope: 'INGLES' },
    ] })).toThrow(expect.objectContaining({ code: 'INVALID_DOCUMENT' }));
    expect(extractEnemForeignLanguage(input, { questionScopes: [
      { documentId, question: input.source.questions[0].anchor, scope: 'INGLES' },
    ] }).candidates[0]).toMatchObject({ status: 'UNDETERMINED', language: null, externalScope: { scope: 'INGLES' } });
  });

  it('preserva identificador externo de coleção que agrupa as duas variantes', () => {
    const input = source('INGLÊS', 'Questão 01. Primeira', ...options, end, 'ESPANHOL', 'Questão 01. Segunda', ...options, end);
    const questionScopes = input.source.questions.map(({ anchor }) => ({ documentId, question: anchor, scope: 'coleção única' }));
    const result = extractEnemForeignLanguage(input, { questionScopes });
    expect(result.candidates.map(candidate => [candidate.status, candidate.language, candidate.externalScope?.scope]))
      .toEqual([['RESOLVED', 'INGLES', 'coleção única'], ['RESOLVED', 'ESPANHOL', 'coleção única']]);
  });
});

describe('limites e regressões de leitura', () => {
  it('distingue várias opções de uma variante documental resolvida', () => {
    const result = extract('LÍNGUA ESTRANGEIRA: INGLÊS OU ESPANHOL', 'Questão 01. Única', ...options, end);
    expect(result.candidates[0]).toMatchObject({ status: 'AMBIGUOUS', language: null,
      issues: ['MULTIPLE_LANGUAGE_OPTIONS'] });
  });

  it('preserva questão regular sem novo cabeçalho depois da faixa convencional', () => {
    const result = extract('INGLÊS', 'Questão 02. Linguística', ...options, 'Questão 07. Regular sobre espanhol', ...options, end);
    expect(result.candidates.map(candidate => candidate.question.number)).toEqual([2]);
    expect(result.scopes[0].closing.reason).toBe('SUSPENSION');
    expect(result.objective.questions[1].kind).toBe('OBJECTIVE_CANDIDATE');
  });

  it('continua a avaliar conflitos após reter 1.000 referências no escopo e 5.000 evidências no detector', () => {
    const result = extract(...Array.from({ length: 5_100 }, () => 'INGLÊS'), 'ESPANHOL',
      'Questão 01. Posterior', ...options, end);
    expect(result.objective.recognition.evidence).toHaveLength(5_000);
    expect(result.objective.recognition.omittedEvidenceCount).toBeGreaterThan(0);
    expect(result.scopes[0].evidence).toHaveLength(1_000);
    expect(result.scopes[0].omittedEvidenceCount).toBe(4_101);
    expect(result.candidates[0]).toMatchObject({ status: 'CONTRADICTORY', language: null, issues: ['CONFLICTING_LABELS'] });
  });

  it('mantém contradições efetivas após reter 500 diagnósticos linguísticos', () => {
    const result = extract('INGLÊS', ...Array.from({ length: 501 }, () => 'Questão 01. Repetida'), end,
      'INGLÊS', 'ESPANHOL', 'Questão 02. Posterior', ...options, end);
    expect(result.diagnostics).toHaveLength(500);
    expect(result.omittedDiagnosticCount).toBe(2);
    expect(result.candidates.at(-1)).toMatchObject({ status: 'CONTRADICTORY', language: null, issues: ['CONFLICTING_LABELS'] });
  });

  it('suspende resolução diante de conteúdo truncado sem apagar alternativas ou origem', () => {
    const result = extract('ESPANHOL', 'Questão 01. Extensa', ...Array.from({ length: 1_001 }, () => 'Trecho.'),
      ...options, end);
    expect(result.candidates[0]).toMatchObject({ status: 'SUSPENDED', language: null, textualStructure: 'PARTIAL',
      question: { issues: ['FRAGMENT_LIMIT'] } });
    expect(result.candidates[0].question.statement.fragments).toHaveLength(1_000);
    expect(result.candidates[0].question.alternatives).toHaveLength(5);
  });

  it('mantém referências visuais verificáveis sem inferir propriedade exata', () => {
    const input = source('ESPANHOL', 'Questão 01. Com figura', ...options, end);
    const base = adaptPdfReadingLayout({ sourceDocumentId: documentId, checksumSha256: 'a'.repeat(64),
      pages: [{ reading: input.pages[0].source.source.source, requiresOcr: false }] });
    if (base.status !== 'ADAPTED') throw new Error('Layout indisponível');
    const [page] = base.layout.pages;
    const [textBlock] = page.textBlocks;
    const layout = { ...base.layout, pages: [{ ...page, regions: [{ id: 'figura', pageNumber: 1,
      type: 'IMAGE' as const, boundingBox: textBlock.boundingBox, readingOrder: 0, columnIndex: null,
      textBlockIds: [textBlock.id], visualAssetIds: [] }] }] };
    const [result] = extractEnemForeignLanguage(input, { layout }).candidates;
    expect(result).toMatchObject({ status: 'RESOLVED', language: 'ESPANHOL', textualStructure: 'PARTIAL',
      question: { documentaryCompleteness: 'UNVERIFIED', visualRegions: [{ regionId: 'figura' }] } });
  });
});

describe('PDFs sintéticos processados pelo PDF.js', () => {
  function stream(lines: readonly string[], top = 710) {
    return lines.map((value, index) =>
      `1 0 0 1 50 ${top - index * 18} Tm (${value.replace(/[()\\]/g, '\\$&')}) Tj `).join('');
  }

  async function extractPdf(...pages: string[]) {
    const bytes = buildPdfFromTextStreams(pages.map(page => 'BT /F1 12 Tf ' + page + 'ET'));
    const captured = await new PdfSpatialCapture().capture(bytes);
    const readings = normalizePdfSpatialDocument(captured).pages.map(page => reconstructPdfReadingOrder(reconstructPdfSpatialTextPage(page)));
    return extractEnemForeignLanguage(consolidate(readings));
  }

  const area = 'LINGUAGENS, CODIGOS E SUAS TECNOLOGIAS';

  it.each([['INGLES', 'ESPANHOL'], ['ESPANHOL', 'INGLES']])('mantém %s e %s separados com número coincidente', async (a, b) => {
    const { candidates, objective } = await extractPdf(stream(['ENEM', area, a, 'Questao 01. Primeira', ...options, end,
      b, 'Questao 001. Segunda', ...options, end, 'Questao 06. Regular', ...options,
      'PROPOSTA DE REDACAO', 'TEXTOS MOTIVADORES', 'Questao 07. Redacao', ...options, end]));
    expect(candidates.map(candidate => [candidate.language, candidate.question.originalNumber])).toEqual([[a, '01'], [b, '001']]);
    expect(objective.questions.slice(2).map(question => question.kind)).toEqual(['OBJECTIVE_CANDIDATE', 'ESSAY_SECTION']);
  });

  it.each(['INGLES', 'ESPANHOL'])('preserva uma variante %s com contexto único e rótulo incidental', async heading => {
    const other = heading === 'INGLES' ? 'ESPANHOL' : 'INGLES';
    const result = await extractPdf(stream(['ENEM', area, heading, 'Texto para as questoes 01 e 02.', 'Apoio comum.',
      'Questao 01. Primeira', ...options.slice(0, 1), other, ...options.slice(1), 'Questao 02. Segunda', ...options, end]));
    expect(result.candidates.map(candidate => candidate.language)).toEqual([heading, heading]);
    expect(result.candidates.map(({ question }) => question.contexts.length)).toEqual([1, 1]);
    expect(result.candidates[0].question.alternatives[0].body.text).toContain(other);
    expect(result.objective.contexts[0].body.text).toBe('Apoio comum.');
  });

  it('continua o enunciado com periferia intercalada, depois preserva a outra variante', async () => {
    const result = await extractPdf(
      stream(['Pagina 1', 'Caderno experimental'], 760) + stream(['ENEM', area, 'INGLES', 'Questao 01. Discuta o efeito de'], 166),
      stream(['um reagente', 'Pagina 2', 'Caderno experimental', 'e seu resultado.', end, 'ESPANHOL',
        'Questao 001. Outra variante', ...options, end], 778),
    );
    expect(result.candidates.map(candidate => candidate.language)).toEqual(['INGLES', 'ESPANHOL']);
    expect(result.candidates[0].question.statement.text.trim()).toBe('Discuta o efeito de\num reagente\ne seu resultado.');
    expect(result.candidates[0].question.continuity.extensions).toEqual([{ pageNumber: 2, startLine: 0, endLine: 4 }]);
  });

  it('preserva recorte e reinício de número sem escolher idioma, e interrompe escopo diante de página vazia', async () => {
    const result = await extractPdf(stream(['ENEM', area, 'LINGUA ESTRANGEIRA'], 740) +
      stream(['LINGUA ESTRANGEIRA', 'Questao 02. Antes', ...options.slice(0, 2), 'Questao 01. Reinicio'], 164),
    '', stream(['Questao 03. Depois', ...options, end]));
    expect(result.candidates.map(candidate => [candidate.question.number, candidate.status, candidate.language]))
      .toEqual([[2, 'UNDETERMINED', null], [1, 'UNDETERMINED', null]]);
    expect(result.scopes.at(-1)?.closing.boundary?.evidence).toContain('EMPTY_PAGE');
    expect(result.objective.questions[2].marker.pageNumber).toBe(3);
  });
  it.each([['INGLES', 'ESPANHOL'], ['ESPANHOL', 'INGLES']])(
    'LANG-01 atravessa página sem título repetido e distingue a variante %s da variante %s', async (first, second) => {
      const result = await extractPdf(
        stream(['ENEM', area, first, 'Questao 01. Uma', ...options, 'Questao 02. Duas', ...options]),
        stream(['Questao 03. Tres', ...options, 'Questao 04. Quatro', ...options, 'Questao 05. Cinco', ...options, end],
          755),
        stream([area, second, 'Questao 01. Outra variante', ...options, end]),
      );
      expect(result.candidates.map(item => [item.question.number, item.language]))
        .toEqual([[1, first], [2, first], [3, first], [4, first], [5, first], [1, second]]);
      expect(result.scopes.map(scope => scope.questions.length)).toEqual([5, 1]);
    },
  );

  it('LANG-02 recupera seção objetiva independente após página de redação sem delimitador', async () => {
    const result = await extractPdf(
      stream(['ENEM', 'PROPOSTA DE REDACAO', 'TEXTOS MOTIVADORES', 'Questao 01. Marcador aparente', ...options]),
      stream([area, 'Questao 06. Questao regular', ...options, end]),
    );
    expect(result.objective.questions.map(question => [question.kind, question.alternatives.length]))
      .toEqual([['ESSAY_SECTION', 0], ['OBJECTIVE_CANDIDATE', 5]]);
    expect(result.objective.questions[0].unclassified.text).toContain('A) Primeira');
  });

  it('LANG-04 respeita a interrupção espacial intrapágina seguida por marcador válido no PDF', async () => {
    const second = stream(['Questao 02. Novo bloco', ...options, end], 400)
      .replaceAll('1 0 0 1 50 ', '0.997888 0.064954 -0.064954 0.997888 50 ');
    const result = await extractPdf(stream(['ENEM', area, 'INGLES', 'Questao 01. Primeira', ...options], 740) + second);
    expect(result.objective.recognition.source.source.questions[0].original.source.end.reason).toBe('SPATIAL_INTERRUPTION');
    expect(result.candidates.map(item => [item.question.number, item.language, item.status])).toEqual([
      [1, null, 'SUSPENDED'], [2, null, 'SUSPENDED'],
    ]);
  });

});

describe('auditoria de seções e fronteiras', () => {
  it('mantém a redação quando um título de área aparece no material motivador', () => {
    const result = extract('INGLÊS', 'Questão 01. Uma', ...options, end,
      'PROPOSTA DE REDAÇÃO', 'TEXTOS MOTIVADORES', 'Questão 02. Marcador aparente', ...options,
      languages, 'Questão 03. Outro marcador do texto motivador', ...options, end);
    expect(result.candidates.map(candidate => candidate.question.number)).toEqual([1]);
    const question = result.objective.questions[2];
    expect([question.kind, question.structure, question.alternatives.length]).toEqual(['ESSAY_SECTION', 'NOT_EXTRACTABLE', 0]);
    expect(question.unclassified.text).toContain('A) Primeira');
  });

  it('permite nova variante corroborada após fechamento efetivo da redação', () => {
    const result = extract('PROPOSTA DE REDAÇÃO', 'Questão 02. Marcador aparente', ...options, end,
      languages, 'ESPANHOL', 'Questão 01. Outra seção', ...options, end);
    expect(result.objective.questions[0].kind).toBe('ESSAY_SECTION');
    expect(result.candidates[0]).toMatchObject({ status: 'RESOLVED', language: 'ESPANHOL' });
  });

  it('recusa fechamento fabricado ao atravessar lacuna de páginas', () => {
    const input = consolidate([
      reading(1, [block(1, ['ENEM', languages, 'INGLÊS', 'Questão 01. Antes'], 0.70)]),
      reading(3, [block(3, ['Questão 02. Depois', ...options, end])]),
    ]);
    const [first, second] = input.source.questions;
    expect(first.end).toBe('INTERRUPTED');
    expect(() => extractEnemForeignLanguage({ ...input, source: { ...input.source, questions: [
      { ...first, end: 'EXPLICIT_END', continuation: 'NONE' }, second,
    ] } })).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });

  it('recusa periferia fabricada dentro de extensão legítima', () => {
    const input = consolidate([
      reading(1, [block(1, ['ENEM', languages, 'INGLÊS', 'Questão 01. Discuta o efeito de'], 0.70)]),
      reading(2, [block(2, ['um reagente', 'com expansão', 'e seu resultado.', end], 0.01)]),
    ]);
    const [first, second] = input.pages;
    expect(input.source.boundaries[0].decision).toBe('CONTINUED');
    const lines = input.source.pages[1].lines.map((line, index) => index !== 1 ? line : {
      ...line, pieces: line.pieces.map(piece => ({ ...piece, owner: { kind: 'PERIPHERAL' as const } })),
    });
    expect(() => extractEnemForeignLanguage({ ...input, source: { ...input.source, pages: [
      input.source.pages[0], { ...input.source.pages[1], lines },
    ] }, pages: [first, { ...second, lines }] })).toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });
});

describe('retomada depois de interrupções', () => {
  it('suspende a questão afetada e resolve novo cabeçalho depois de ordem não confiável', () => {
    const input = consolidate([
      reading(1, [block(1, ['ENEM', languages, 'INGLÊS', 'Questão 01. Enunciado'], 0.70)]),
      reading(2, [block(2, ['Trecho sobreposto'], 0.12, 'a'), block(2, ['ESPANHOL'], 0.12, 'b')]),
      reading(3, [block(3, ['ESPANHOL', 'Questão 001. Novo cabeçalho', ...options, end])]),
    ]);
    expect(input.pages[1].unresolved).toHaveLength(2);
    const result = extractEnemForeignLanguage(input);
    expect(result.candidates.map(candidate => [candidate.question.marker.pageNumber, candidate.status, candidate.language]))
      .toEqual([[1, 'SUSPENDED', null], [3, 'RESOLVED', 'ESPANHOL']]);
    expect(result.scopes[0].closing.boundary?.evidence).toContain('UNRELIABLE_ORDER');
  });

  it('preserva questão que atravessa página sem atribuir idioma aos novos candidatos só pela continuidade', () => {
    const input = consolidate([
      reading(1, [block(1, ['ENEM', languages, 'INGLÊS', 'Questão 01. Discuta o efeito de'], 0.70)]),
      reading(2, [block(2, ['um reagente', ...options, 'Questão 02. Candidato independente', ...options, end], 0.01)]),
    ]);
    expect(input.source.boundaries[0]).toMatchObject({ decision: 'CONTINUED', prefixStop: 'NEW_QUESTION' });
    const result = extractEnemForeignLanguage(input);
    expect(result.candidates.map(candidate => [candidate.status, candidate.language])).toEqual([
      ['RESOLVED', 'INGLES'], ['SUSPENDED', null],
    ]);
    expect(result.candidates[0].question.alternatives.map(alternative => alternative.marker.pageNumber)).toEqual(Array(5).fill(2));
    expect(result.candidates[1].issues).toContain('UNVERIFIED_BOUNDARY');
  });

  it('não cria escopo apoiado por marcador injetado que divide par substituto', () => {
    const input = consolidate([reading(1, [block(1, ['ENEM', languages, 'ESPANHOL', '01😀',
      'Questão 06. Regular', ...options, end])])], context => context.text === '01😀' ? {
      kind: 'UNCERTAIN', evidence: 'CUSTOM', numberRange: { start: 0, end: 2 }, range: { start: 0, end: 3 },
    } : recognizeEnemQuestionMarker(context));
    const result = extractEnemForeignLanguage(input);
    expect(result.objective.recognition.diagnostics.map(item => item.code)).toContain('INVALID_MARKER_RANGE');
    expect(result.candidates).toEqual([]);
  });
});

describe('regressões da auditoria complementar', () => {
  it.each([['INGLÊS', 'INGLES'], ['ESPANHOL', 'ESPANHOL']])(
    'LANG-01 continua a seção %s quando a página seguinte começa por nova questão', (heading, language) => {
      const input = consolidate([
        reading(1, [block(1, ['ENEM', languages, heading, 'Questão 01. Uma', ...options, 'Questão 02. Duas', ...options])]),
        reading(2, [block(2, ['Questão 03. Três', ...options, 'Questão 04. Quatro', ...options, 'Questão 05. Cinco', ...options, end])]),
      ]);
      expect(input.source.boundaries[0]).toMatchObject({ decision: 'REJECTED', evidence: ['NEW_QUESTION'] });
      const result = extractEnemForeignLanguage(input);
      expect(result.candidates.map(item => [item.question.number, item.status, item.language]))
        .toEqual([1, 2, 3, 4, 5].map(number => [number, 'RESOLVED', language]));
      expect(result.scopes).toHaveLength(1);
    },
  );

  it('LANG-02 retoma questões após uma seção de redação sem delimitador textual', () => {
    const input = consolidate([
      reading(1, [block(1, ['ENEM', 'PROPOSTA DE REDAÇÃO', 'TEXTOS MOTIVADORES', 'Questão 01. Texto motivador', ...options])]),
      reading(2, [block(2, [languages, 'Questão 06. Nova seção', ...options, end])]),
    ]);
    expect(extractEnemObjective(input).questions[1].kind).toBe('OBJECTIVE_CANDIDATE');
    const result = extractEnemForeignLanguage(input);
    expect(result.objective.questions.map(q => [q.kind, q.alternatives.length]))
      .toEqual([['ESSAY_SECTION', 0], ['OBJECTIVE_CANDIDATE', 5]]);
  });

  it('LANG-02 retoma após delimitador sem inventar área ou idioma', () => {
    const result = extract('PROPOSTA DE REDAÇÃO', 'Questão 01. Texto motivador', ...options, end,
      'Questão 06. Nova seção', 'Trecho do enunciado', ...options, end);
    const q = result.objective.questions[1];
    expect([q.kind, q.area, q.day, q.alternatives.length]).toEqual(['OBJECTIVE_CANDIDATE', null, null, 5]);
    expect(q.statement.text).toBe(' Nova seção\nTrecho do enunciado');
  });

  it('LANG-02 descarta a área aparente do material motivador após o delimitador', () => {
    const result = extract('PROPOSTA DE REDAÇÃO', 'Questão 01. Texto motivador', ...options,
      languages, 'Questão 02. Outro trecho motivador', ...options, end,
      'Questão 03. Seção objetiva sem área explícita', ...options, end);
    expect(result.objective.questions.map(q => [q.kind, q.area, q.day, q.alternatives.length])).toEqual([
      ['ESSAY_SECTION', null, null, 0], ['ESSAY_SECTION', null, null, 0], ['OBJECTIVE_CANDIDATE', null, null, 5],
    ]);
    expect(result.objective.questions[0].unclassified.text).toContain(languages);
  });

  function contextAcross(targetHeading: string, unresolved = false, scoped = true) {
    const secondPageBlocks = [block(2, [targetHeading, 'Questão 02. Alvo posterior', ...options, end])];
    if (unresolved) secondPageBlocks.push({ ...block(2, ['Margem não posicionada'], 0.8, 'margem'), viewportAngle: 0.5 });
    const base = consolidate([
      reading(1, [block(1, ['ENEM', languages, 'INGLÊS', 'Texto para as questões 01 e 02.', 'Corpo comum.',
        'Questão 01. Uma', ...options, end])]),
      reading(2, secondPageBlocks),
    ]);
    if (!scoped) return { input: base, extractionOptions: {} };
    const questionScopes = base.source.questions.map(({ anchor }) => ({ documentId, question: anchor, scope: 'edição' }));
    const recognizeContext: SharedContextRecognizer = evidence => {
      const recognition = recognizeSharedContext(evidence);
      return recognition.kind === 'START' ? { ...recognition, scope: 'edição' } : recognition;
    };
    return { input: consolidatePdfSharedContexts(base.source, { questionScopes, recognize: recognizeContext }),
      extractionOptions: { questionScopes, recognizeContext } };
  }

  it('LANG-03 distingue vínculo documental CONFIRMED e alvo indeterminado', () => {
    const { input, extractionOptions } = contextAcross('LÍNGUA ESTRANGEIRA');
    expect(input.contexts[0].association).toBe('CONFIRMED');
    const result = extractEnemForeignLanguage(input, extractionOptions);
    expect(result.candidates[1].status).toBe('UNDETERMINED');
    expect(result).toMatchObject({ contextLinks: [
      { linguisticCompatibility: 'COMPATIBLE' }, { linguisticCompatibility: 'PENDING' },
    ] });
  });

  it('LANG-03 explicita pendência se escopo suspenso tem evidência contrária inconclusiva', () => {
    const { input, extractionOptions } = contextAcross('ESPANHOL', true);
    expect(input.contexts[0].association).toBe('CONFIRMED');
    expect(input.pages[1].unresolved).toHaveLength(1);
    const result = extractEnemForeignLanguage(input, extractionOptions);
    expect(result.candidates[1].status).toBe('SUSPENDED');
    expect(result).toMatchObject({ contextLinks: [
      { linguisticCompatibility: 'COMPATIBLE' },
      { linguisticCompatibility: 'PENDING', originEvidenceLanguage: 'INGLES', targetEvidenceLanguage: 'ESPANHOL' },
    ] });
  });

  it.each(['INGLÊS', 'ESPANHOL'])('LANG-03 compara âncoras de contexto inglês com destino %s', heading => {
    const { input, extractionOptions } = contextAcross(heading);
    if (heading === 'ESPANHOL') {
      expect(() => extractEnemForeignLanguage(input, extractionOptions)).toThrow(expect.objectContaining({
        code: 'INVALID_INPUT',
        link: {
          linguisticCompatibility: 'INCOMPATIBLE', documentaryAssociation: 'CONFIRMED',
          originEvidenceLanguage: 'INGLES', targetEvidenceLanguage: 'ESPANHOL',
          context: input.contexts[0].anchor, target: input.source.questions[1].anchor,
        },
      }));
    } else {
      const { contextLinks } = extractEnemForeignLanguage(input, extractionOptions);
      expect(contextLinks.map(link => [link.linguisticCompatibility, link.documentaryAssociation]))
        .toEqual([['COMPATIBLE', 'CONFIRMED'], ['COMPATIBLE', 'CONFIRMED']]);
      expect(contextLinks.map(link => link.context)).toEqual([input.contexts[0].anchor, input.contexts[0].anchor]);
    }
  });

  it('LANG-03 mantém a evidência igual sem validar vínculo suspenso por ordem inconclusiva', () => {
    const { input, extractionOptions } = contextAcross('INGLÊS', true);
    expect(extractEnemForeignLanguage(input, extractionOptions).contextLinks[1]).toMatchObject({
      linguisticCompatibility: 'PENDING', targetEvidenceLanguage: 'INGLES', originEvidenceLanguage: 'INGLES',
    });
  });

  it('LANG-03 preserva estado não aplicável e os alvos do contexto global legítimo', () => {
    const { input, extractionOptions } = contextAcross('ESPANHOL', false, false);
    const { contextLinks } = extractEnemForeignLanguage(input, extractionOptions);
    expect(contextLinks.map(link => [link.target, link.linguisticCompatibility])).toEqual(
      input.source.questions.map(({ anchor }) => [anchor, 'NOT_APPLICABLE']),
    );
    expect(contextLinks[1]).toMatchObject({ originEvidenceLanguage: 'INGLES', targetEvidenceLanguage: 'ESPANHOL' });
  });

  it.each(['ESPANHOL', 'LÍNGUA ESTRANGEIRA', ''])('LANG-03 qualifica origem %s sem confundir escopo externo e idioma', heading => {
    const input = source(...(heading ? [heading] : []), 'Texto para as questões 01 e 02.', 'INGLÊS',
      'Questão 01. Primeira', ...options, end, 'ESPANHOL', 'Questão 02. Segunda', ...options, end);
    const questionScopes = input.source.questions.map(({ anchor }) => ({ documentId, question: anchor, scope: 'caderno' }));
    const recognizeContext: SharedContextRecognizer = evidence => {
      const recognized = recognizeSharedContext(evidence);
      return recognized.kind === 'START' ? { ...recognized, scope: 'caderno' } : recognized;
    };
    const consolidated = consolidatePdfSharedContexts(input.source, { questionScopes, recognize: recognizeContext });
    expect(consolidated.contexts[0].association).toBe('CONFIRMED');
    const result = extractEnemForeignLanguage(consolidated, { questionScopes, recognizeContext });
    expect(result.objective.contexts[0].body.text).toBe('INGLÊS');
    expect(result.contextLinks[1]).toMatchObject({
      originEvidenceLanguage: heading === 'ESPANHOL' ? 'ESPANHOL' : null, targetEvidenceLanguage: 'ESPANHOL',
      linguisticCompatibility: heading === 'ESPANHOL' ? 'COMPATIBLE' : 'PENDING',
    });
    expect(result.candidates.some(candidate => candidate.language === 'INGLES')).toBe(false);
  });

  it('LANG-03 rejeita oposição espanhola para inglesa com âncoras documentais distintas', () => {
    const input = source('ESPANHOL', 'Texto para as questões 01 e 02.', 'Corpo local.',
      'Questão 01. Primeira', ...options, end, 'INGLÊS', 'Questão 02. Segunda', ...options, end);
    const questionScopes = input.source.questions.map(({ anchor }) => ({ documentId, question: anchor, scope: 'caderno' }));
    const recognizeContext: SharedContextRecognizer = evidence => {
      const recognized = recognizeSharedContext(evidence);
      return recognized.kind === 'START' ? { ...recognized, scope: 'caderno' } : recognized;
    };
    const consolidated = consolidatePdfSharedContexts(input.source, { questionScopes, recognize: recognizeContext });
    expect(() => extractEnemForeignLanguage(consolidated, { questionScopes, recognizeContext })).toThrow(expect.objectContaining({
      code: 'INVALID_INPUT',
      link: expect.objectContaining({
        linguisticCompatibility: 'INCOMPATIBLE', originEvidenceLanguage: 'ESPANHOL', targetEvidenceLanguage: 'INGLES',
      }),
    }));
  });

  it('LANG-04 não propaga escopo após interrupção efetiva na mesma coluna', () => {
    const next = block(1, ['Questão 02. Novo bloco', ...options, end], 0.45, 'segundo');
    const angled = { ...next, viewportAngle: 0.065, lines: next.lines.map(line => ({ ...line, viewportAngle: 0.065 })) };
    const input = consolidate([reading(1, [
      block(1, ['ENEM', languages, 'INGLÊS', 'Questão 01. Primeiro bloco', ...options]), angled,
    ])]);
    const [first, second] = input.source.questions;
    expect(first.original.source.end.reason).toBe('SPATIAL_INTERRUPTION');
    expect(first.original.questionMarker.unit.entry.columnIndex).toBe(second.original.questionMarker.unit.entry.columnIndex);
    expect(input.pages[0].source.source.ambiguous).toEqual([]);
    const result = extractEnemForeignLanguage(input);
    expect(result.candidates.map(item => [item.status, item.language])).toEqual([['SUSPENDED', null], ['SUSPENDED', null]]);
    expect(result.objective.questions.map(q => q.alternatives.length)).toEqual([5, 5]);
  });

  it('LANG-05 protege evidências e objetos aninhados alteráveis em JavaScript', () => {
    const input = source('INGLÊS', 'Questão 01. Primeira', ...options, end);
    const snapshot = structuredClone(input);
    const kinds: string[] = [];
    const result = reconstructEnemObjective(input, {}, evidence => {
      kinds.push(evidence.kind);
      if (evidence.kind !== 'AREA' && evidence.kind !== 'FOREIGN_LANGUAGE') return;
      Reflect.set(evidence, 'value', evidence.kind === 'AREA' ? 'HUMANAS' : 'ESPANHOL');
      const location = Reflect.get(evidence, 'locations')[0];
      Reflect.set(location.range, 'start', 999);
      const source = Reflect.get(location, 'source');
      if (source) Reflect.set(source.unit.line.geometry.visibleBounds, 'x', 42);
    });
    expect(kinds).toEqual(expect.arrayContaining(['AREA', 'FOREIGN_LANGUAGE']));
    expect(result.questions[0].area).toBe('LINGUAGENS');
    expect(result.questions[0].foreignEvidence?.value).toBe('INGLES');
    expect(result.recognition.evidence.find(item => item.kind === 'AREA')?.locations[0].range.start).toBe(0);
    expect(input).toEqual(snapshot);
  });
});

describe('interações entre fronteiras, propriedade e retenção', () => {
  it('LANG-01 recupera a seção após extensão comprovada, distinguindo diagnóstico histórico', () => {
    const input = consolidate([
      reading(1, [block(1, ['ENEM', languages, 'INGLÊS', 'Questão 01. Primeira', ...options,
        'Questão 02. Discuta o efeito de'], 0.55)]),
      reading(2, [block(2, ['um reagente', ...options, 'Questão 03. Uma nova questão', ...options, end], 0.01)]),
    ]);
    expect(input.source.boundaries[0]).toMatchObject({ decision: 'CONTINUED', prefixStop: 'NEW_QUESTION' });
    const annotated = { ...input, source: { ...input.source, diagnostics: [
      { pageNumber: 1, code: 'EMPTY_BODY' as const, lineId: input.source.questions[1].anchor.segmentId },
    ] } };
    expect(extractEnemForeignLanguage(annotated).candidates.map(item => [item.question.number, item.language]))
      .toEqual([[1, 'INGLES'], [2, 'INGLES'], [3, 'INGLES']]);
  });

  it.each([3, 4])('LANG-01 mantém candidatos sem herança quando a página seguinte é a %i', movedPage => {
    const input = consolidate([
      reading(1, [block(1, ['ENEM', languages, 'INGLÊS', 'Questão 01. Primeira', ...options, 'Questão 02. Segunda', ...options])]),
      ...(movedPage === 3 ? [] : [reading(2, [])]),
      reading(movedPage, [block(movedPage, ['Questão 03. Depois', ...options, end])]),
    ]);
    const result = extractEnemForeignLanguage(input);
    expect(result.candidates.map(item => item.question.number)).toEqual([1, 2]);
    expect(result.objective.questions.map(item => item.number)).toEqual([1, 2, 3]);
  });

  it('LANG-01 exige um novo título depois de reinício numérico na página seguinte', () => {
    const input = consolidate([
      reading(1, [block(1, ['ENEM', languages, 'INGLÊS', 'Questão 01. Primeira', ...options, 'Questão 02. Segunda', ...options])]),
      reading(2, [block(2, ['Questão 01. Reinício', ...options, end, 'ESPANHOL', 'Questão 02. Retomada', ...options, end])]),
    ]);
    const result = extractEnemForeignLanguage(input);
    expect(result.candidates.map(item => [item.question.marker.pageNumber, item.question.number, item.language]))
      .toEqual([[1, 1, 'INGLES'], [1, 2, 'INGLES'], [2, 1, null], [2, 2, 'ESPANHOL']]);
  });

  it('LANG-01 preserva sequência não convencional corroborada entre páginas', () => {
    const input = consolidate([
      reading(1, [block(1, ['ENEM', languages, 'LÍNGUA INGLESA', 'Questão 017. Primeira', ...options, 'Questão 018. Segunda', ...options])]),
      reading(2, [block(2, ['Questão 019. Terceira', ...options, end])]),
    ]);
    expect(extractEnemForeignLanguage(input).candidates.map(item => [item.question.originalNumber, item.language]))
      .toEqual([['017', 'INGLES'], ['018', 'INGLES'], ['019', 'INGLES']]);
  });

  it('LANG-02 preserva título aparente em material motivador de página posterior', () => {
    const input = consolidate([
      reading(1, [block(1, ['ENEM', 'PROPOSTA DE REDAÇÃO', 'TEXTOS MOTIVADORES', 'Questão 01. Primeiro trecho', ...options])]),
      reading(2, [block(2, ['Continuação do texto motivador.', languages, 'Questão 02. Outro trecho', ...options, end])]),
    ]);
    const result = extractEnemForeignLanguage(input);
    const q = result.objective.questions[1];
    expect(q.kind).toBe('ESSAY_SECTION');
    expect(q.alternatives).toEqual([]);
    expect(q.unclassified.text).toContain('A) Primeira');
  });

  it('LANG-02 reconhece variante com área e título independentes depois da redação', () => {
    const input = consolidate([
      reading(1, [block(1, ['ENEM', 'PROPOSTA DE REDAÇÃO', 'TEXTOS MOTIVADORES', 'Questão 01. Texto motivador', ...options])]),
      reading(2, [block(2, [languages, 'ESPANHOL', 'Questão 01. Nova seção', ...options, end])]),
    ]);
    const result = extractEnemForeignLanguage(input);
    expect(result.objective.questions[0].kind).toBe('ESSAY_SECTION');
    expect(result.candidates.map(item => [item.question.marker.pageNumber, item.language, item.question.alternatives.length]))
      .toEqual([[2, 'ESPANHOL', 5]]);
  });

  it('LANG-04 combina continuidade multipágina e interrupção efetiva intrapágina', () => {
    const next = block(2, ['Questão 04. Após a queda', ...options, end], 0.50, 'isolado');
    const angled = { ...next, viewportAngle: 0.065, lines: next.lines.map(line => ({ ...line, viewportAngle: 0.065 })) };
    const input = consolidate([
      reading(1, [block(1, ['ENEM', languages, 'INGLÊS', 'Questão 01. Primeira', ...options, 'Questão 02. Segunda', ...options])]),
      reading(2, [block(2, ['Questão 03. Terceira', ...options]), angled]),
    ]);
    expect(input.source.boundaries[0].evidence).toEqual(['NEW_QUESTION']);
    expect(input.source.questions[2].original.source.end.reason).toBe('SPATIAL_INTERRUPTION');
    const result = extractEnemForeignLanguage(input);
    expect(result.candidates.map(item => [item.question.number, item.language, item.status])).toEqual([
      [1, 'INGLES', 'RESOLVED'], [2, 'INGLES', 'RESOLVED'], [3, null, 'SUSPENDED'], [4, null, 'SUSPENDED'],
    ]);
  });

  it('LANG-04 permite nova evidência após interrupção efetiva e delimitador', () => {
    const next = block(1, [end, 'ESPANHOL', 'Questão 001. Nova variante', ...options, end], 0.45, 'segundo');
    const angled = { ...next, viewportAngle: 0.065, lines: next.lines.map(line => ({ ...line, viewportAngle: 0.065 })) };
    const input = consolidate([reading(1, [
      block(1, ['ENEM', languages, 'INGLÊS', 'Questão 01. Primeira', ...options]), angled,
    ])]);
    expect(input.source.questions[0].original.source.end.reason).toBe('SPATIAL_INTERRUPTION');
    const result = extractEnemForeignLanguage(input);
    expect(result.candidates.map(item => [item.question.originalNumber, item.language, item.status]))
      .toEqual([['01', null, 'SUSPENDED'], ['001', 'ESPANHOL', 'RESOLVED']]);
  });

  it('mantém o rótulo incidental no proprietário e resolve escopo posterior independente', () => {
    const result = extract('INGLÊS', 'Questão 02. Primeira', ...options, 'ESPANHOL',
      'Questão 01. Ambígua', ...options, end, 'INGLÊS', 'Questão 03. Independente', ...options, end);
    expect(result.candidates.map(candidate => candidate.status)).toEqual(['RESOLVED', 'AMBIGUOUS', 'RESOLVED']);
    expect(result.candidates[0].question.alternatives[4].body.text).toContain('ESPANHOL');
  });

  it('mantém os efeitos de uma contradição tardia com número repetido', () => {
    const result = extract('INGLÊS', 'Questão 01. Primeira', ...options, end,
      ...Array.from({ length: 1_001 }, () => 'INGLÊS'), 'ESPANHOL', 'Questão 001. Outra', ...options, end);
    expect(result.scopes[1].omittedEvidenceCount).toBe(2);
    expect(result.candidates[1]).toMatchObject({ status: 'CONTRADICTORY', language: null, textualStructure: 'AMBIGUOUS' });
    expect(result.candidates.map(item => item.question.originalNumber)).toEqual(['01', '001']);
  });

  it('mantém retenção de evidência proporcional para muitos escopos independentes', () => {
    const count = 120;
    const result = extract(...Array.from({ length: count }, (_, index) =>
      [index % 2 ? 'ESPANHOL' : 'INGLÊS', 'Questão 01. Uma', ...options, end]).flat());
    expect(result.scopes).toHaveLength(count);
    expect(result.scopes.every(scope => scope.evidence.length === 1 && scope.omittedEvidenceCount === 0)).toBe(true);
    expect(new Set(result.scopes.map(scope => scope.evidence[0].location.source)).size).toBe(count);
    expect(result.candidates.map(item => item.status)).toEqual(Array(count).fill('AMBIGUOUS'));
  });
});

describe('contratos especializados e paridade objetiva', () => {
  it('mantém o contexto multipágina original e a pendência da compatibilidade das âncoras', () => {
    const base = consolidate([
      reading(1, [block(1, ['ENEM', languages, 'INGLÊS', 'Texto para as questões 01 e 02.', 'Primeiro trecho'], 0.70)]),
      reading(2, [block(2, ['Continuação do contexto compartilhado: trecho final 😀',
        'Questão 01. Primeira', ...options, 'Questão 02. Segunda', ...options, end])]),
    ]);
    const questionScopes = base.source.questions.map(({ anchor }) => ({ documentId, question: anchor, scope: 'edição' }));
    const recognizeContext: SharedContextRecognizer = evidence => {
      const recognized = recognizeSharedContext(evidence);
      return recognized.kind === 'START' ? { ...recognized, scope: 'edição' } : recognized;
    };
    const input = consolidatePdfSharedContexts(base.source, { questionScopes, recognize: recognizeContext });
    expect(input.contextBoundaries[0].decision).toBe('CONTINUED');
    const result = extractEnemForeignLanguage(input, { questionScopes, recognizeContext });
    expect(result.objective.contexts[0].body.text).toBe('Primeiro trecho\n trecho final 😀');
    expect(result.contextLinks.map(link => [link.context.pageNumber, link.target.pageNumber, link.linguisticCompatibility]))
      .toEqual([[1, 2, 'PENDING'], [1, 2, 'PENDING']]);
  });

  it('separa evidência linguística e layout incompatível nas páginas', () => {
    const input = consolidate([
      reading(1, [block(1, ['ENEM', languages, 'INGLÊS', 'Questão 01. Primeiro texto', ...options,
        'Questão 02. Discuta o efeito de'], 0.65)]),
      reading(2, [block(2, ['um reagente'], 0.12, 'rtl', 'rtl'),
        block(2, ['Questão 03. Independente', ...options, end], 0.28, 'ltr')]),
    ]);
    expect(input.source.boundaries[0].evidence).toContain('INCOMPATIBLE_LAYOUT');
    const result = extractEnemForeignLanguage(input);
    expect(result.candidates.map(item => [item.question.number, item.status])).toEqual([[1, 'RESOLVED'], [2, 'SUSPENDED']]);
    expect(result.objective.questions[2].number).toBe(3);
  });

  it('mantém o contrato objetivo público com redação, contextos, layout e rótulo de idioma', () => {
    const input = source('INGLÊS', 'Texto para as questões 01 e 02.', 'Apoio comum.',
      'Questão 01. Primeira', ...options, 'Questão 02. Segunda', ...options, 'ESPANHOL', 'Questão 001. Terceira',
      ...options, end, 'PROPOSTA DE REDAÇÃO', 'Questão 07. Marcador aparente', ...options, end);
    const adaptation = adaptPdfReadingLayout({ sourceDocumentId: documentId, checksumSha256: 'a'.repeat(64),
      pages: [{ reading: input.pages[0].source.source.source, requiresOcr: false }] });
    if (adaptation.status !== 'ADAPTED') throw new Error('Layout indisponível');
    const result = extractEnemObjective(input, { layout: adaptation.layout });
    expect(result).toEqual(reconstructEnemObjective(input, { layout: adaptation.layout }));
    expect(result.layout).toBe(adaptation.layout);
    expect(result.recognition.provenance).toBe('UNVERIFIED');
    expect(result.questions.map(question => [question.originalNumber, question.kind, question.alternatives.length]))
      .toEqual([['01', 'FOREIGN_LANGUAGE_PENDING', 5], ['02', 'FOREIGN_LANGUAGE_PENDING', 5],
        ['001', 'FOREIGN_LANGUAGE_PENDING', 5], ['07', 'ESSAY_SECTION', 0]]);
    expect(result.contexts[0].source.targets.map(target => target.status)).toEqual(['AMBIGUOUS', 'RESOLVED']);
    expect(result.questions[1].contexts[0]).toBe(result.contexts[0].source.anchor);
    expect(result.questions[1].unclassified.text).toContain('ESPANHOL');
    expect(result.questions[1].alternatives[4].status).toBe('AMBIGUOUS');
    expect(result.questions[3].unclassified.text).toContain('A) Primeira');
  });
});
