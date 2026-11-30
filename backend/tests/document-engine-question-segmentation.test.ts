// @vitest-environment node

import { describe, expect, it, vi } from 'vitest';
import {
  QuestionSegmentationError, recognizeMinimalQuestionMarker, segmentPdfQuestions,
  type QuestionMarkerContext, type QuestionMarkerRecognizer, type QuestionSegmentationPage,
} from '../src/document-engine/segmentation/index.ts';
import {
  normalizePdfSpatialDocument, normalizePdfSpatialPage, PdfSpatialCapture,
  reconstructPdfReadingOrder, reconstructPdfSpatialTextPage,
  type PdfReadingPage, type ReconstructedPdfTextBlock, type ReconstructedPdfTextPage,
} from '../src/document-engine/spatial/index.ts';
import { buildPdfFromTextStreams } from './helpers/pdf-test.helper.ts';

function context(text: string, overrides: Partial<QuestionMarkerContext> = {}): QuestionMarkerContext {
  return {
    text, pageNumber: 1, blockId: 'b1', lineId: 'l1', lineIndex: 0, bandIndex: 0, columnIndex: 0,
    orderEvidence: 'GEOMETRIC', direction: 'ltr', viewportAngle: 0, hasVisibleGeometry: true,
    ...overrides,
  };
}

function block(
  id: string, texts: readonly string[],
  { x = 0.1, y = 0.1, width = 0.62, height = 0.2, pageNumber = 1 } = {},
): ReconstructedPdfTextBlock {
  const geometry = {
    availability: 'COMPLETE',
    originalBounds: { minX: x, minY: y, maxX: x + width, maxY: y + height },
    visibleBounds: { x, y, width, height },
  } as const;
  return {
    id, pageNumber, text: texts.join('\n'), direction: 'ltr', viewportAngle: 0, geometry,
    lines: texts.map((text, index) => ({
      id: `${id}-l${index}`, pageNumber, text, direction: 'ltr', viewportAngle: 0,
      geometry, items: [], separators: [],
    })),
  };
}

function page(blocks: readonly ReconstructedPdfTextBlock[], pageNumber = 1): PdfReadingPage {
  const source = normalizePdfSpatialPage({
    pageNumber, rotation: 0,
    userSpace: { unit: 'PDF_USER_UNIT', bounds: [0, 0, 600, 800], width: 600, height: 800, userUnit: 1 },
    viewport: { unit: 'PDFJS_VIEWPORT_UNIT', scale: 1, width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] },
    physicalDimensions: { unit: 'PDF_POINT', width: 600, height: 800 }, textItems: [], fontStyles: [],
  });
  return reconstructPdfReadingOrder({
    source, pageNumber, blocks, lines: blocks.flatMap(entry => entry.lines), unassigned: [],
    diagnostics: [], omittedDiagnosticCount: 0,
  });
}

function segmentLines(...texts: string[]): QuestionSegmentationPage {
  return segmentPdfQuestions(page([block('b', texts)]));
}

function assertAccounting(result: QuestionSegmentationPage): void {
  const units = [
    ...result.segments.flatMap(segment => segment.units),
    ...result.unassociated.map(entry => entry.unit),
    ...result.ambiguous.flatMap(entry => entry.kind === 'LINE' ? [entry.unit] : []),
  ];
  const expected = result.source.readingOrder.flatMap(entry => entry.block.lines);
  expect(units).toHaveLength(expected.length);
  expect(new Set(units.map(unit => unit.line))).toEqual(new Set(expected));
  for (const entry of result.source.readingOrder) {
    const reconstructed = units.filter(unit => unit.entry === entry).sort((a, b) => a.lineIndex - b.lineIndex)
      .map(unit => unit.line.text.slice(unit.range.start, unit.range.end) + (unit.lineBreakAfter ? '\n' : '')).join('');
    expect(reconstructed).toBe(entry.block.text);
  }
  expect(result.ambiguous.flatMap(entry => entry.kind === 'UNRESOLVED_BLOCK' ? [entry.source] : []))
    .toEqual(result.source.unresolved);
}

describe('reconhecimento mínimo de marcadores', () => {
  it.each([
    ['Questão 01.', 'Questão 01.', '01'],
    ['QUESTÃO 02: Um enunciado', 'QUESTÃO 02:', '02'],
    ['  Questão 003 - Outra questão', 'Questão 003 -', '003'],
    ['Questão 4', 'Questão 4', '4'],
    ['Questao 05) Um enunciado', 'Questao 05)', '05'],
    ['Questão 007 — Enunciado', 'Questão 007 —', '007'],
  ])('reconhece %s preservando texto e índice original', (text, label, number) => {
    const result = recognizeMinimalQuestionMarker(context(text));
    expect(result.kind).toBe('START');
    if (result.kind !== 'NONE') {
      expect(text.slice(result.range.start, result.range.end)).toBe(label);
      expect(text.slice(result.numberRange!.start, result.numberRange!.end)).toBe(number);
    }
  });

  it.each(['5.', '6)', '07 - Um item', '0008', '1. Instruções numeradas'])(
    'deixa marcador numérico %s como evidência insuficiente',
    text => {
      expect(recognizeMinimalQuestionMarker(context(text))).toMatchObject({ kind: 'UNCERTAIN', evidence: 'NUMERIC_PATTERN' });
      expect(segmentLines(text).segments).toEqual([]);
    },
  );

  it.each([
    'Questão 0.', 'Questão 000', 'Questão -1', 'Questão 12B', 'Questão se refere ao texto',
    '12/05/2025', '01.01.2025', '3.14159', '5 + 2 = 7', '5 - 2 = 3', '5. R$ 23,00',
    'R$ 15,00', 'Página 12', 'Tabela 03. Valores', 'Referência 12. Autor',
    'Consulte a questão 02.', 'Instrução 4. Preencha a folha.',
  ])('não abre candidato para %s', text => {
    const result = segmentLines(text);
    expect(result.segments).toEqual([]);
    assertAccounting(result);
  });

  it('mantém referências sem delimitador e orientação incompatível como evidência incerta', () => {
    expect(recognizeMinimalQuestionMarker(context('Questão 2 foi anulada.')).kind).toBe('UNCERTAIN');
    expect(recognizeMinimalQuestionMarker(context('Questão 2.', { direction: 'rtl' })).kind).toBe('UNCERTAIN');
    expect(recognizeMinimalQuestionMarker(context('Questão 2.', { viewportAngle: Math.PI / 2 })).kind).toBe('UNCERTAIN');
    expect(recognizeMinimalQuestionMarker(context('Questão 2.', { hasVisibleGeometry: false })).kind).toBe('UNCERTAIN');
    expect(recognizeMinimalQuestionMarker(context('0'.repeat(240_000))).kind).toBe('NONE');
    expect(recognizeMinimalQuestionMarker(context('Questão ' + ' '.repeat(240_000) + '2.')).kind).toBe('NONE');
  });
});

describe('máquina de estados e delimitação por linha', () => {
  it('preserva página vazia e a fase inicial sem fabricar segmentos', () => {
    expect(segmentPdfQuestions(page([]))).toMatchObject({ segments: [], ambiguous: [], unassociated: [] });
    const result = segmentLines('Texto compartilhado', '', 'Instruções gerais');
    expect(result.segments).toEqual([]);
    expect(result.unassociated.map(entry => entry.unit.line.text)).toEqual(['Texto compartilhado', '', 'Instruções gerais']);
    assertAccounting(result);
  });

  it('delimita várias questões em um bloco e preserva preâmbulo, alternativas e texto posterior', () => {
    const result = segmentLines(
      'Instruções gerais',
      'Questão 003. Compare os dados da questão 2.',
      'A) Primeira possibilidade',
      'B) Segunda possibilidade',
      'Questão 001. Examine a origem.',
      'Questão 001.',
      'Fim das questões.',
      'Apêndice de instruções',
    );
    expect(result.segments.map(segment => [segment.marker.originalNumber, segment.status, segment.end.reason])).toEqual([
      ['003', 'DELIMITED', 'NEW_START'], ['001', 'DELIMITED', 'NEW_START'], ['001', 'INCOMPLETE', 'EXPLICIT_END'],
    ]);
    expect(new Set(result.segments.map(segment => segment.id)).size).toBe(3);
    expect(result.segments[0].units.map(unit => unit.line.text)).toEqual([
      'Questão 003. Compare os dados da questão 2.', 'A) Primeira possibilidade', 'B) Segunda possibilidade',
    ]);
    expect(result.segments[0].end).toMatchObject({ boundary: { originalNumber: '001' }, continuation: 'NONE' });
    expect(result.unassociated.map(entry => [entry.unit.line.text, entry.reason])).toEqual([
      ['Instruções gerais', 'OUTSIDE_SEGMENT'], ['Fim das questões.', 'END_MARKER'],
      ['Apêndice de instruções', 'OUTSIDE_SEGMENT'],
    ]);
    assertAccounting(result);
  });

  it('suspende no final da página sem unir conteúdo subsequente', () => {
    const first = segmentPdfQuestions(page([block('first', ['Questão 7. Corpo da questão'])]));
    const second = segmentPdfQuestions(page([block('second', ['Continuação possível'], { pageNumber: 2 })], 2));
    expect(first.segments[0]).toMatchObject({
      pageNumber: 1, status: 'INCOMPLETE', hasBody: true,
      end: { reason: 'PAGE_END', continuation: 'POSSIBLE' },
    });
    expect(second.segments).toEqual([]);
    expect(second.unassociated[0].unit.line.pageNumber).toBe(2);
    assertAccounting(first);
    assertAccounting(second);
  });

  it('mantém intervalo incerto separado e recupera com o próximo início confirmado', () => {
    const result = segmentLines(
      'Questão 1. Enunciado.',
      '5. Possível item interno',
      'Texto sem associação segura',
      'Questão 7. Novo início.',
    );
    expect(result.segments.map(segment => [segment.marker.originalNumber, segment.status, segment.end.reason])).toEqual([
      ['1', 'AMBIGUOUS', 'AMBIGUOUS_MARKER'], ['7', 'INCOMPLETE', 'PAGE_END'],
    ]);
    expect(result.ambiguous).toMatchObject([
      { kind: 'LINE', reason: 'AMBIGUOUS_MARKER', marker: { originalNumber: '5' } },
      { kind: 'LINE', reason: 'AWAITING_RECOVERY' },
    ]);
    assertAccounting(result);
  });

  it('preserva linha com dois marcadores plausíveis sem inventar um corte', () => {
    const result = segmentLines('Questão 1. Texto. Questão 2. Outro texto.', 'Frase subsequente.');
    expect(result.segments).toEqual([]);
    expect(result.ambiguous[0]).toMatchObject({
      kind: 'LINE', reason: 'AMBIGUOUS_MARKER', marker: { evidence: 'AMBIGUOUS_INLINE' },
    });
    assertAccounting(result);
  });

  it('registra encerramento sem segmento e recupera a fase de texto não associado', () => {
    const result = segmentLines('5. Numeração ambígua', 'Fim da prova.', 'Apêndice', 'Questão 09.');
    expect(result.diagnostics).toContainEqual({ code: 'END_WITHOUT_OPEN_SEGMENT', blockId: 'b', lineId: 'b-l1' });
    expect(result.unassociated.map(entry => entry.unit.line.text)).toEqual(['Fim da prova.', 'Apêndice']);
    expect(result.segments[0]).toMatchObject({ status: 'INCOMPLETE', hasBody: false, marker: { originalNumber: '09' } });
    assertAccounting(result);
  });
});

describe('integração espacial de faixas, colunas e diagnósticos', () => {
  it('segue ordem heurística conhecida e admite continuação entre colunas adjacentes', () => {
    const left = block('left', ['Questão 001. Esquerda', 'Linha da esquerda'], { x: 0.08, width: 0.34 });
    const right = block('right', ['Continuação direita', 'Questão 004. Direita'], { x: 0.6, width: 0.32 });
    const source = page([right, left]);
    const result = segmentPdfQuestions(source);
    expect(result.segments[0].units.map(unit => unit.line.text)).toEqual([
      'Questão 001. Esquerda', 'Linha da esquerda', 'Continuação direita',
    ]);
    expect(result.segments[0].units.map(unit => [unit.entry.columnIndex, unit.entry.evidence])).toEqual([
      [0, 'HEURISTIC'], [0, 'HEURISTIC'], [1, 'HEURISTIC'],
    ]);
    expect(result.segments[1].marker.originalNumber).toBe('004');
    assertAccounting(result);
  });

  it('suspende um segmento ao entrar em faixa larga de layout misto', () => {
    const source = page([
      block('left', ['Questão 1. Esquerda', 'Corpo'], { x: 0.08, width: 0.34 }),
      block('right', ['Continuação', 'Texto'], { x: 0.6, width: 0.32 }),
      block('span', ['Faixa geral'], { x: 0.08, width: 0.84, y: 0.4, height: 0.04 }),
    ]);
    expect(source.kind).toBe('MIXED');
    const result = segmentPdfQuestions(source);
    expect(result.segments[0].end).toEqual({ reason: 'SPATIAL_INTERRUPTION', continuation: 'UNDETERMINED' });
    expect(result.ambiguous[0]).toMatchObject({ kind: 'LINE', unit: { line: { text: 'Faixa geral' } } });
    assertAccounting(result);
  });

  it('mantém continuidade entre faixas simples com sobreposição horizontal e distância suficiente', () => {
    const first = block('a', ['Questão 1. Abertura'], { y: 0.1, height: 0.02 });
    const second = block('b', ['Continuação após uma separação'], { y: 0.156, height: 0.02 });
    const original = page([first, second]);
    // A mesma projeção pode ser fornecida como duas faixas conhecidas.
    const band = original.bands[0];
    const source: PdfReadingPage = {
      ...original,
      bands: [{ ...band, maxY: 0.12 }, { ...band, index: 1, minY: 0.156 }],
      readingOrder: original.readingOrder.map((entry, index) => ({ ...entry, bandIndex: index })),
    };
    const result = segmentPdfQuestions(source);
    expect(result.segments[0].units).toHaveLength(2);
    expect(result.segments[0].end.reason).toBe('PAGE_END');
    assertAccounting(result);
  });

  it('preserva sobreposições e a lista técnica sem chamar o reconhecedor nesses blocos', () => {
    const source = page([
      block('first', ['Questão 1. Corpo'], { y: 0.04, height: 0.05 }),
      block('over-a', ['Questão 2. Sobreposição A'], { y: 0.2, height: 0.08 }),
      block('over-b', ['Questão 3. Sobreposição B'], { y: 0.2, height: 0.08 }),
      block('after', ['Continuação indeterminada', 'Questão 9. Recuperação'], { y: 0.38, height: 0.08 }),
    ]);
    const recognize = vi.fn(recognizeMinimalQuestionMarker);
    const result = segmentPdfQuestions(source, recognize);
    expect(recognize.mock.calls.map(([input]) => input.blockId)).toEqual(['first', 'after', 'after']);
    expect(result.segments.map(entry => [entry.marker.originalNumber, entry.end.reason])).toEqual([
      ['1', 'SPATIAL_INTERRUPTION'], ['9', 'PAGE_END'],
    ]);
    expect(result.ambiguous.map(entry => entry.kind)).toEqual(['UNRESOLVED_BLOCK', 'UNRESOLVED_BLOCK', 'LINE']);
    expect(result.source.diagnostics).toBe(source.diagnostics);
    assertAccounting(result);
  });

  it('mantém explícita uma interrupção espacial no fim da página', () => {
    const source = page([
      block('first', ['Questão 1. Texto'], { y: 0.1, height: 0.05 }),
      block('tail-a', ['Texto sobreposto A'], { y: 0.3, height: 0.07 }),
      block('tail-b', ['Texto sobreposto B'], { y: 0.3, height: 0.07 }),
    ]);
    const result = segmentPdfQuestions(source);
    expect(result.segments[0].end).toEqual({ reason: 'SPATIAL_INTERRUPTION', continuation: 'UNDETERMINED' });
    assertAccounting(result);
  });

  it('preserva registros de origem não associados e bloqueia continuação entre blocos sem localização', () => {
    const normalized = normalizePdfSpatialPage({
      pageNumber: 1, rotation: 0,
      userSpace: { unit: 'PDF_USER_UNIT', bounds: [0, 0, 600, 800], width: 600, height: 800, userUnit: 1 },
      viewport: { unit: 'PDFJS_VIEWPORT_UNIT', scale: 1, width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] },
      physicalDimensions: { unit: 'PDF_POINT', width: 600, height: 800 }, fontStyles: [],
      textItems: [{
        pageNumber: 1, sourceIndex: 0, text: 'Vertical incerto', direction: 'ttb', hasEOL: false,
        fontName: 'missing', origin: [20, 30], transform: [12, 0, 0, 12, 20, 30], width: 12, height: 20,
      }],
    });
    const unassigned = reconstructPdfSpatialTextPage(normalized).unassigned;
    const source = page([
      block('one', ['Questão 1. Corpo'], { y: 0.1, height: 0.05 }),
      block('two', ['Texto de associação incerta'], { y: 0.19, height: 0.05 }),
    ]);
    const diagnostics: ReconstructedPdfTextPage['diagnostics'] = [{ code: 'VERTICAL_GEOMETRY', sourceIndex: 0 }];
    const upstream = reconstructPdfReadingOrder({ ...source.source, unassigned, diagnostics });
    const result = segmentPdfQuestions(upstream);
    expect(result.upstreamUnassigned).toBe(unassigned);
    expect(result.source.source.diagnostics).toBe(diagnostics);
    expect(result.segments[0].units).toHaveLength(1);
    expect(result.segments[0].end.reason).toBe('SPATIAL_INTERRUPTION');
    expect(result.diagnostics).toContainEqual({ code: 'UNPOSITIONED_CONTENT' });
    assertAccounting(result);
  });

  it('preserva marcador com separação ambígua ou sem geometria suficiente', () => {
    const first = block('b', ['Questão 1. Corpo', 'Questão 2. Corpo']);
    const geometry = { availability: 'UNAVAILABLE', originalBounds: null, visibleBounds: null } as const;
    const modified = { ...first, lines: [
      { ...first.lines[0], separators: [{ beforeSourceIndex: 1, kind: 'AMBIGUOUS', text: '' }] as const },
      { ...first.lines[1], geometry },
    ] };
    const result = segmentPdfQuestions(page([modified]));
    expect(result.segments).toEqual([]);
    expect(result.ambiguous.map(value => value.kind === 'LINE' && value.reason)).toEqual([
      'AMBIGUOUS_MARKER', 'AMBIGUOUS_MARKER',
    ]);
    assertAccounting(result);
  });
});

describe('extensibilidade e defensividade', () => {
  it('aplica estratégias distintas e permite confirmar números em contexto próprio', () => {
    const source = page([block('b', ['5) Enunciado', 'Questão 6. Outro', 'Corpo'])]);
    const numeric: QuestionMarkerRecognizer = input => {
      expect(Object.isFrozen(input)).toBe(true);
      const signal = recognizeMinimalQuestionMarker(input);
      return signal.kind === 'UNCERTAIN' && signal.evidence === 'NUMERIC_PATTERN'
        ? { ...signal, kind: 'START', evidence: 'CUSTOM' }
        : { kind: 'NONE' };
    };
    const original = segmentPdfQuestions(source);
    const customized = segmentPdfQuestions(source, numeric);
    expect(original.segments.map(entry => entry.marker.originalNumber)).toEqual(['6']);
    expect(customized.segments.map(entry => entry.marker.originalNumber)).toEqual(['5']);
    expect(customized.segments[0].units).toHaveLength(3);
    assertAccounting(customized);
  });

  it('isola eventos inválidos ou falhas de estratégia e recupera no próximo marcador', () => {
    const source = page([block('b', ['Questão 1. Corpo', 'Evento inválido', 'Falha privada', 'Questão 2. Corpo'])]);
    const recognize: QuestionMarkerRecognizer = input => {
      if (input.text === 'Evento inválido') {
        return { kind: 'START', evidence: 'CUSTOM', range: { start: 2, end: 6 } };
      }
      if (input.text === 'Falha privada') {
        throw new Error('detalhe privado do reconhecedor');
      }
      return recognizeMinimalQuestionMarker(input);
    };
    const result = segmentPdfQuestions(source, recognize);
    expect(result.segments[0].end.reason).toBe('INVALID_RECOGNITION');
    expect(result.segments[1].marker.originalNumber).toBe('2');
    expect(result.diagnostics.map(entry => entry.code)).toEqual(['INVALID_RECOGNITION', 'INVALID_RECOGNITION']);
    expect(JSON.stringify(result.diagnostics)).not.toContain('detalhe privado');
    assertAccounting(result);
  });

  it('rejeita resultado assíncrono e intervalo fora da linha', () => {
    const source = page([block('b', ['not a marker'])]);
    const bad = (async () => { throw new Error('fixture rejection'); }) as unknown as QuestionMarkerRecognizer;
    expect(segmentPdfQuestions(source, bad).ambiguous[0]).toMatchObject({ reason: 'INVALID_RECOGNITION' });
    expect(segmentPdfQuestions(source, () => ({
      kind: 'END', evidence: 'CUSTOM', range: { start: 0, end: 500 },
    })).ambiguous[0]).toMatchObject({ reason: 'INVALID_RECOGNITION' });
  });

  it('preserva mais de 500 candidatos intermediários e limita somente os diagnósticos', () => {
    const headings = Array.from({ length: 501 }, (_, index) => `Questão ${index + 1}. Texto`);
    const result = segmentLines(...headings);
    expect(result.segments).toHaveLength(501);
    expect(result.segments[500].marker.originalNumber).toBe('501');
    assertAccounting(result);
    const ambiguous = segmentLines(...Array.from({ length: 750 }, () => '1. Item'));
    expect(ambiguous.ambiguous).toHaveLength(750);
    expect(ambiguous.diagnostics).toHaveLength(500);
    expect(ambiguous.omittedDiagnosticCount).toBe(250);
    assertAccounting(ambiguous);
  });

  it('recusa partições inválidas e excedentes sem truncar o resultado', () => {
    const source = page([block('b', ['Questão 1. Corpo'])]);
    const entry = source.readingOrder[0];
    expect(() => segmentPdfQuestions({ ...source, readingOrder: [] })).toThrow(
      expect.objectContaining({ constructor: QuestionSegmentationError, code: 'INVALID_PAGE' }),
    );
    expect(() => segmentPdfQuestions({ ...source, readingOrder: [entry, entry] })).toThrow(
      expect.objectContaining({ code: 'INVALID_PAGE' }),
    );
    expect(() => segmentPdfQuestions({ ...source, readingOrder: new Array(250_001) })).toThrow(
      expect.objectContaining({ code: 'LIMIT_EXCEEDED' }),
    );
    const long = block('long', ['a'.repeat(10_250_001)]);
    expect(() => segmentPdfQuestions({ ...source, source: { ...source.source, blocks: [long] } })).toThrow(
      expect.objectContaining({ code: 'LIMIT_EXCEEDED' }),
    );
  });

  it('é determinístico e preserva referências, separadores e offsets UTF-16', () => {
    const content = '  Questão 004. Enunciado com 😀';
    const source = page([block('b', [content, 'Texto seguinte'])]);
    const before = structuredClone(source);
    const result = segmentPdfQuestions(source);
    expect(segmentPdfQuestions(source)).toEqual(result);
    const firstLine = source.readingOrder[0].block.lines[0];
    const marker = result.segments[0].marker;
    expect(marker.unit.line).toBe(firstLine);
    expect(marker.unit.line.separators).toBe(firstLine.separators);
    expect(marker.unit.range.end).toBe(content.length);
    expect(content.slice(marker.range.start, marker.range.end)).toBe('Questão 004.');
    expect(result.source).toBe(source);
    expect(source).toEqual(before);
    assertAccounting(result);
  });
});

describe('fluxo integrado com PDFs reais sintéticos', () => {
  const line = (x: number, y: number, text: string) => `1 0 0 1 ${x} ${y} Tm (${text}) Tj `;

  async function run(stream: string) {
    const pdf = buildPdfFromTextStreams([`BT /F1 12 Tf ${stream}ET`]);
    const captured = await new PdfSpatialCapture().capture(pdf);
    const [normalized] = normalizePdfSpatialDocument(captured).pages;
    return segmentPdfQuestions(reconstructPdfReadingOrder(reconstructPdfSpatialTextPage(normalized)));
  }

  it('delimita várias questões em uma coluna e preserva preâmbulo e apêndice', async () => {
    const result = await run(
      line(50, 740, 'Instrucoes gerais') +
      line(50, 715, 'Questao 01. Leia o texto') +
      line(50, 700, 'A. Uma alternativa') +
      line(50, 675, 'Questao 03. Resolva o problema') +
      line(50, 660, 'Fim da prova.') +
      line(50, 645, 'Apendice'),
    );
    expect(result.source.kind).toBe('SINGLE_COLUMN');
    expect(result.segments.map(value => [value.marker.originalNumber, value.end.reason])).toEqual([
      ['01', 'NEW_START'], ['03', 'EXPLICIT_END'],
    ]);
    expect(result.unassociated.map(entry => entry.unit.line.text)).toEqual([
      'Instrucoes gerais', 'Fim da prova.', 'Apendice',
    ]);
    assertAccounting(result);
  });

  it('preserva a ordem visual em duas colunas capturadas com a direita primeiro', async () => {
    const result = await run(
      line(350, 700, 'Continuacao na coluna direita') +
      line(350, 685, 'Questao 05. Assunto seguinte') +
      line(350, 670, 'Resposta em desenvolvimento') +
      line(50, 700, 'Questao 02. Enunciado na esquerda') +
      line(50, 685, 'Corpo continuado da primeira questao'),
    );
    expect(result.source.kind).toBe('MULTIPLE_COLUMNS');
    expect(result.source.source.source.textItems[0].source.text).toBe('Continuacao na coluna direita');
    expect(result.segments.map(value => value.marker.originalNumber)).toEqual(['02', '05']);
    expect(result.segments[0].units.map(value => value.line.text)).toEqual([
      'Questao 02. Enunciado na esquerda', 'Corpo continuado da primeira questao', 'Continuacao na coluna direita',
    ]);
    expect(result.segments[1].end).toEqual({ reason: 'PAGE_END', continuation: 'POSSIBLE' });
    assertAccounting(result);
  });
});
