// @vitest-environment node

import { describe, expect, it, vi } from 'vitest';
import {
  AlternativeReconstructionError, recognizeMinimalAlternativeMarker,
  reconstructPdfAlternatives, reconstructQuestionAlternatives, segmentPdfQuestions,
  type AlternativeMarkerContext, type AlternativeMarkerRecognizer, type AlternativeReconstruction,
  type AlternativeTextPiece, type QuestionCandidateSegment,
} from '../src/document-engine/segmentation/index.ts';
import {
  normalizePdfSpatialDocument, normalizePdfSpatialPage, PdfSpatialCapture,
  reconstructPdfReadingOrder, reconstructPdfSpatialTextPage,
  type PdfReadingPage, type ReconstructedPdfTextBlock, type ReconstructedPdfTextGeometry,
} from '../src/document-engine/spatial/index.ts';
import { buildPdfFromTextStreams } from './helpers/pdf-test.helper.ts';

function geometry(x: number, y: number, width: number, height: number): ReconstructedPdfTextGeometry {
  return {
    availability: 'COMPLETE',
    originalBounds: { minX: x, minY: y, maxX: x + width, maxY: y + height },
    visibleBounds: { x, y, width, height },
  };
}

function block(
  id: string, texts: readonly (string | { text: string; indent: number })[],
  { x = 0.1, y = 0.1, width = 0.38, height = 0.17 } = {},
): ReconstructedPdfTextBlock {
  const lines = texts.map((value, i) => {
    const text = typeof value === 'string' ? value : value.text;
    const indent = typeof value === 'string' ? 0 : value.indent;
    return {
      id: id + '-' + i, pageNumber: 1, text, direction: 'ltr' as const, viewportAngle: 0,
      geometry: geometry(x + indent, y + i * height / texts.length, width - indent, 0.01),
      items: [], separators: [],
    };
  });
  return {
    id, pageNumber: 1, direction: 'ltr', viewportAngle: 0, geometry: geometry(x, y, width, height),
    lines, text: lines.map(line => line.text).join('\n'),
  };
}

function page(blocks: readonly ReconstructedPdfTextBlock[]): PdfReadingPage {
  const source = normalizePdfSpatialPage({
    pageNumber: 1, rotation: 0,
    userSpace: { unit: 'PDF_USER_UNIT', bounds: [0, 0, 600, 800], width: 600, height: 800, userUnit: 1 },
    viewport: { unit: 'PDFJS_VIEWPORT_UNIT', scale: 1, width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] },
    physicalDimensions: { unit: 'PDF_POINT', width: 600, height: 800 }, textItems: [], fontStyles: [],
  });
  return reconstructPdfReadingOrder({
    source, pageNumber: 1, blocks, lines: blocks.flatMap(item => item.lines), unassigned: [],
    diagnostics: [], omittedDiagnosticCount: 0,
  });
}

function createSegment(...texts: string[]): QuestionCandidateSegment {
  const [segment] = segmentPdfQuestions(page([block('b', texts)])).segments;
  expect(segment).toBeDefined();
  return segment;
}

function reconstruct(...texts: string[]): AlternativeReconstruction {
  return reconstructQuestionAlternatives(createSegment(...texts));
}

function text(piece: AlternativeTextPiece): string {
  return piece.unit.line.text.slice(piece.range.start, piece.range.end);
}

function lines(pieces: readonly AlternativeTextPiece[]): string[] {
  return pieces.map(text);
}

function assertCoverage(result: AlternativeReconstruction): void {
  const pieces = [
    result.questionMarker, ...result.stem.pieces,
    ...result.alternatives.flatMap(value => [value.marker.text, ...value.body]),
    ...result.ambiguous.map(value => value.text), ...result.unassociated.map(value => value.text),
  ];
  const byUnit = new Map<number, AlternativeTextPiece[]>();
  for (const piece of pieces) {
    const group = byUnit.get(piece.unitIndex) ?? [];
    group.push(piece);
    byUnit.set(piece.unitIndex, group);
  }
  expect(byUnit.size).toBe(result.source.units.length);
  for (const [i, unit] of result.source.units.entries()) {
    const fragments = byUnit.get(i)!.sort((a, b) => a.range.start - b.range.start);
    let offset = unit.range.start;
    for (const [index, piece] of fragments.entries()) {
      expect(piece.unit).toBe(unit);
      expect(piece.range.start).toBe(offset);
      expect(piece.range.end).toBeGreaterThanOrEqual(offset);
      expect(piece.lineBreakAfter).toBe(index === fragments.length - 1 && unit.lineBreakAfter);
      offset = piece.range.end;
    }
    expect(offset).toBe(unit.range.end);
    expect(fragments.map(text).join('')).toBe(unit.line.text.slice(unit.range.start, unit.range.end));
  }
}

function recognizeText(text: string, start = 0) {
  const context: AlternativeMarkerContext = {
    text, range: { start, end: start + text.length }, pageNumber: 1, unitIndex: 1,
    bandIndex: 0, columnIndex: 0, direction: 'ltr', viewportAngle: 0, left: 0.1, orderEvidence: 'GEOMETRIC',
  };
  return recognizeMinimalAlternativeMarker(context);
}

describe('reconhecimento mínimo de marcadores', () => {
  it.each([
    ['A) alfa', 'A)', 'A', 'CLOSING_PAREN'],
    ['(A) alfa', '(A)', 'A', 'PARENTHESIZED'],
    ['a. alfa', 'a.', 'a', 'PERIOD'],
    ['  a - alfa', 'a -', 'a', 'DASH'],
    ['(a)', '(a)', 'a', 'PARENTHESIZED'],
    ['1) um', '1)', '1', 'CLOSING_PAREN'],
    ['(01) um', '(01)', '01', 'PARENTHESIZED'],
    ['1.', '1.', '1', 'PERIOD'],
  ])('observa %s sem alterar o rótulo', (line, marker, original, format) => {
    const found = recognizeText(line, 10);
    expect(found.kind).toBe('CANDIDATE');
    if (!('markers' in found)) throw new Error('Esperava proposta');
    const [value] = found.markers;
    expect(value.format).toBe(format);
    expect(line.slice(value.range.start - 10, value.range.end - 10)).toBe(marker);
    expect(line.slice(value.labelRange.start - 10, value.labelRange.end - 10)).toBe(original);
  });

  it.each([
    'B)sem espaço', 'II) itens em romano', 'x = 2', 'A) = x + 1', 'A. R$ 4,00',
    '1. 03/01/2025', '10/02/2025', 'R$ 2,00', 'Veja A) como expressão.',
    'Consulte a questão 03.', 'Tabela 1. Experimento', 'Figura 3. Legenda', 'Fonte: Silva (2024)',
  ])('mantém %s como texto', line => expect(recognizeText(line)).toEqual({ kind: 'NONE' }));

  it('mantém abreviação e enumeração romana curta como propostas fracas sem confirmação', () => {
    const result = reconstruct('Questão 01. Texto', 'J. da Silva', 'I) Unidade inicial');
    expect(result.alternatives).toEqual([]);
    expect(result.ambiguous.map(value => value.reason)).toEqual(['INSUFFICIENT_EVIDENCE', 'INSUFFICIENT_EVIDENCE']);
    assertCoverage(result);
  });

  it('recusa rótulo zero, texto inline não escalar e série escalar curta', () => {
    expect(recognizeText('(00) corpo')).toEqual({ kind: 'AMBIGUOUS' });
    expect(recognizeText('A) 10 B) 20')).toEqual({ kind: 'AMBIGUOUS' });
    expect(recognizeText('A) Referência B) no mesmo texto')).toEqual({ kind: 'AMBIGUOUS' });
  });

  it('limita observações inline e examina texto longo de forma conservadora', () => {
    expect(recognizeText(Array.from({ length: 25 }, () => 'A) 1').join(' '))).toEqual({ kind: 'SATURATED' });
    expect(recognizeText(' '.repeat(180_000) + '10/03/2024')).toEqual({ kind: 'NONE' });
    expect(recognizeText('A) ' + 'B'.repeat(100_000)).kind).toBe('CANDIDATE');
  });
});

describe('delimitação e propriedade dos intervalos', () => {
  it('preserva o marcador estrutural, o enunciado e as linhas vazias sem inventar alternativas', () => {
    const result = reconstruct('  Questão 01.  Enunciado 😀', '', '  Argumente.');
    expect(text(result.questionMarker)).toBe('Questão 01.');
    expect(lines(result.stem.pieces)).toEqual(['  Enunciado 😀', '', '  Argumente.']);
    expect(text(result.unassociated[0].text)).toBe('  ');
    expect(result.stem.status).toBe('INCOMPLETE');
    expect(result.alternatives).toEqual([]);
    assertCoverage(result);
  });

  it('mantém uma opção isolada ambígua e permite uma opção com instrução explícita', () => {
    const weak = reconstruct('Questão 01. Enunciado', 'A) Sem confirmação', 'Continuação incerta');
    expect(weak.alternatives).toHaveLength(0);
    expect(weak.ambiguous[0].reason).toBe('INSUFFICIENT_EVIDENCE');
    expect(weak.unassociated.map(value => value.reason)).toEqual(['AFTER_AMBIGUITY']);
    assertCoverage(weak);

    const strong = reconstruct('Questão 01. Assinale a alternativa correta.', '(01) Opção');
    expect(strong.alternatives[0].marker).toMatchObject({
      original: '(01)', originalLabel: '01', identity: '1', kind: 'NUMERIC', evidence: 'CHOICE_PROMPT',
    });
    expect(strong.alternatives[0].end).toEqual({ reason: 'SEGMENT_END', continuation: 'POSSIBLE' });
    assertCoverage(strong);
  });

  it('delimita opções e preserva parágrafos, espaços, fórmulas e ausência de corpo', () => {
    const result = reconstruct(
      'Questão 01. Leia e responda?', 'A) primeira', '  continuação x = 2', '', '  parágrafo',
      'B)', 'C) última 😀 ',
    );
    expect(result.stem.status).toBe('IDENTIFIED');
    expect(result.alternatives.map(value => [value.marker.original, value.hasBody, value.status])).toEqual([
      ['A)', true, 'DELIMITED'], ['B)', false, 'INCOMPLETE'], ['C)', true, 'INCOMPLETE'],
    ]);
    expect(lines(result.alternatives[0].body)).toEqual([' primeira', '  continuação x = 2', '', '  parágrafo']);
    expect(result.diagnostics.map(value => value.code)).toContain('EMPTY_BODY');
    assertCoverage(result);
  });

  it('preserva valores monetários e fórmulas após marcadores corroborados', () => {
    const result = reconstruct('Questão 01. Compare os itens?', 'A) R$ 10,00', 'B) x = 3');
    expect(result.alternatives.map(value => lines(value.body))).toEqual([[' R$ 10,00'], [' x = 3']]);
    assertCoverage(result);
  });

  it('divide séries escalares preservando offsets absolutos e espaços de fronteira', () => {
    const result = reconstruct('Questão 01. Escolha um valor', '  A) 10 B) 20 C) 30 ');
    expect(result.alternatives.map(value => value.marker.text.range)).toEqual([
      { start: 2, end: 4 }, { start: 8, end: 10 }, { start: 14, end: 16 },
    ]);
    expect(result.alternatives.map(value => lines(value.body))).toEqual([[' 10 '], [' 20 '], [' 30 ']]);
    expect(text(result.stem.pieces.at(-1)!)).toBe('  ');
    assertCoverage(result);
  });

  it('preserva uma unidade inline incerta e recupera ao encontrar nova evidência', () => {
    const result = reconstruct(
      'Questão 01. Leia e responda?', 'A) primeira', 'B) segunda',
      'C) referência a D) texto', 'texto posterior incerto', 'Alternativas:', 'D) nova',
    );
    expect(result.alternatives.map(value => value.marker.original)).toEqual(['A)', 'B)', 'D)']);
    expect(result.alternatives[1].end).toEqual({ reason: 'AMBIGUOUS_BOUNDARY', continuation: 'UNDETERMINED' });
    expect(result.ambiguous.map(value => text(value.text))).toEqual(['C) referência a D) texto']);
    expect(result.unassociated.map(value => text(value.text))).toEqual(['texto posterior incerto', 'Alternativas:']);
    assertCoverage(result);
  });

  it('preserva ordem observada e comunica repetição, lacuna, inversão e mistura', () => {
    const result = reconstruct('Questão 01. Assinale a opção correta.', 'A) um', 'a) dois', 'D. quatro',
      'B - três', '(02) outro', '(2) repetido');
    expect(result.alternatives.map(value => [value.position, value.marker.original, value.marker.identity])).toEqual([
      [0, 'A)', 'A'], [1, 'a)', 'A'], [2, 'D.', 'D'], [3, 'B -', 'B'], [4, '(02)', '2'], [5, '(2)', '2'],
    ]);
    expect(result.diagnostics.map(value => value.code)).toEqual(expect.arrayContaining([
      'DUPLICATE_LABEL', 'SEQUENCE_GAP', 'OUT_OF_ORDER', 'MIXED_FORMAT',
    ]));
    assertCoverage(result);
  });

  it('mantém listas alfabéticas e numéricas explicitamente introduzidas no enunciado e no corpo', () => {
    const result = reconstruct(
      'Questão 01. Enunciado', 'Considere os itens:', 'A) dado I', 'B) dado II', '(1) número',
      'Assinale a alternativa correta.', 'A) resposta', 'Lista interna:', '(a) filho', '(b) filho',
      'Alternativas:', 'B) final',
    );
    expect(result.alternatives.map(value => value.marker.original)).toEqual(['A)', 'B)']);
    expect(lines(result.stem.pieces)).toContain('B) dado II');
    expect(lines(result.stem.pieces)).toContain('(1) número');
    expect(lines(result.alternatives[0].body)).toContain('(b) filho');
    assertCoverage(result);
  });

  it('separa uma lista indentada sem evidência suficiente para associá-la ao corpo', () => {
    const source = segmentPdfQuestions(page([block('b', [
      'Questão 01. Enunciado?', 'A) primeira', 'B) segunda', { text: 'A) item', indent: 0.06 },
      { text: 'B) item', indent: 0.06 }, 'C) terceira', 'D) quarta',
    ])])).segments[0];
    const result = reconstructQuestionAlternatives(source);
    expect(result.alternatives.map(value => value.marker.original)).toEqual(['A)', 'B)', 'C)', 'D)']);
    expect(result.ambiguous.map(value => text(value.text))).toEqual(['A) item', 'B) item']);
    assertCoverage(result);
  });

  it('preserva explicitamente o limite espacial e não associa blocos não resolvidos', () => {
    const input = page([
      block('q', ['Questão 01. Enunciado?', 'A) primeira', 'B) segunda'], { y: 0.05, height: 0.11 }),
      block('other', ['A) fora'], { x: 0.45, y: 0.55 }),
      block('overlap', ['B) fora'], { x: 0.45, y: 0.55 }),
    ]);
    const segmentation = segmentPdfQuestions(input);
    const result = reconstructPdfAlternatives(segmentation);
    expect(result.source).toBe(segmentation);
    expect(result.source.source.diagnostics.length).toBeGreaterThan(0);
    expect(result.source.source.unresolved.length).toBeGreaterThan(0);
    const [first] = result.segments;
    expect(first.source.end).toEqual({ reason: 'SPATIAL_INTERRUPTION', continuation: 'UNDETERMINED' });
    expect(first.alternatives.at(-1)?.end).toEqual({ reason: 'SEGMENT_END', continuation: 'UNDETERMINED' });
    expect(first.alternatives.map(value => value.marker.original)).toEqual(['A)', 'B)']);
    assertCoverage(first);
  });

  it('preserva a suspensão na mudança para faixa larga de layout misto', () => {
    const readingPage = page([
      block('left', ['Questão 01. Abertura?', 'A) Primeira', 'B) Segunda'], { x: 0.08, width: 0.34 }),
      block('right', ['Continua a segunda', 'Última linha da segunda'], { x: 0.6, width: 0.32 }),
      block('span', ['C) Fora do segmento'], { x: 0.08, width: 0.84, y: 0.4, height: 0.04 }),
    ]);
    expect(readingPage.kind).toBe('MIXED');
    const result = reconstructPdfAlternatives(segmentPdfQuestions(readingPage));
    const [segment] = result.segments;
    expect(segment.alternatives.map(option => option.marker.original)).toEqual(['A)', 'B)']);
    expect(lines(segment.alternatives[1].body)).toEqual([' Segunda', 'Continua a segunda', 'Última linha da segunda']);
    expect(segment.source.end.reason).toBe('SPATIAL_INTERRUPTION');
    expect(segment.alternatives[1].status).toBe('AMBIGUOUS');
    expect(result.source.ambiguous).toContainEqual(expect.objectContaining({
      unit: expect.objectContaining({ line: expect.objectContaining({ text: 'C) Fora do segmento' }) }),
    }));
    assertCoverage(segment);
  });
});

describe('estratégias injetáveis e limites', () => {
  const none: AlternativeMarkerRecognizer = () => ({ kind: 'NONE' });
  const custom: AlternativeMarkerRecognizer = ({ text, range }) => {
    if (!text.startsWith('#A')) return { kind: 'NONE' };
    return {
      kind: 'CONFIRMED', evidence: 'CUSTOM', markers: [
        { format: 'CUSTOM', range: { start: range.start, end: range.start + 2 },
          labelRange: { start: range.start + 1, end: range.start + 2 } },
      ],
    };
  };

  it('aplica estratégias distintas preservando o contrato de entrada', () => {
    const source = createSegment('Questão 01. Enunciado', '#A Conteúdo', '  sequência');
    const observed = vi.fn(custom);
    const before = structuredClone(source);
    const result = reconstructQuestionAlternatives(source, observed);
    expect(observed.mock.calls[0][0].text).toBe(' Enunciado');
    expect(Object.isFrozen(observed.mock.calls[0][0].range)).toBe(true);
    expect(result.alternatives[0].marker).toMatchObject({ original: '#A', evidence: 'CUSTOM' });
    expect(lines(result.alternatives[0].body)).toEqual([' Conteúdo', '  sequência']);
    expect(reconstructQuestionAlternatives(source).alternatives).toEqual([]);
    expect(reconstructQuestionAlternatives(source, none).alternatives).toEqual([]);
    expect(reconstructQuestionAlternatives(source, custom)).toEqual(result);
    expect(source).toEqual(before);
    assertCoverage(result);
  });

  it('aceita subdivisão explícita de estratégia sem cortar caracteres suplementares', () => {
    const result = reconstructQuestionAlternatives(
      createSegment('Questão 01. Enunciado', 'A) 😀 B) 𐐷'), context => {
        if (context.unitIndex === 0) return { kind: 'NONE' };
        return {
          kind: 'CONFIRMED', evidence: 'CUSTOM', markers: [
            { format: 'CUSTOM', range: { start: 0, end: 2 }, labelRange: { start: 0, end: 1 } },
            { format: 'CUSTOM', range: { start: 6, end: 8 }, labelRange: { start: 6, end: 7 } },
          ],
        };
      },
    );
    expect(result.alternatives.map(value => lines(value.body))).toEqual([[' 😀 '], [' 𐐷']]);
    assertCoverage(result);
  });

  it('isola exceções e saídas assíncronas, sobrepostas ou que cortem um substituto', () => {
    const source = createSegment('Questão 01. Enunciado', 'A😀 valor');
    const invalid: AlternativeMarkerRecognizer[] = [
      () => { throw new Error('mensagem privada'); },
      (() => Promise.reject(new Error('mensagem privada'))) as unknown as AlternativeMarkerRecognizer,
      () => ({ kind: 'CONFIRMED', evidence: 'CUSTOM', markers: [
        { format: 'CUSTOM', range: { start: 0, end: 2 }, labelRange: { start: 0, end: 1 } },
      ] }),
      () => ({ kind: 'CONFIRMED', evidence: 'CUSTOM', markers: [
        { format: 'CUSTOM', range: { start: 0, end: 3 }, labelRange: { start: 0, end: 1 } },
        { format: 'CUSTOM', range: { start: 0, end: 4 }, labelRange: { start: 0, end: 1 } },
      ] }),
    ];
    for (const strategy of invalid) {
      const result = reconstructQuestionAlternatives(source, context =>
        context.unitIndex === 0 ? { kind: 'NONE' } : strategy(context));
      expect(result.diagnostics).toEqual([{ code: 'INVALID_RECOGNITION', unitIndex: 1, offset: 0 }]);
      expect(result.alternatives).toEqual([]);
      assertCoverage(result);
    }
  });

  it('não confirma automaticamente marcadores sem geometria e preserva separadores ambíguos', () => {
    const input = block('b', ['Questão 01. Assinale a alternativa correta.', 'A) corpo', 'B) corpo']);
    const modified = [
      input.lines[0],
      { ...input.lines[1], geometry: { ...input.lines[1].geometry, visibleBounds: null } },
      { ...input.lines[2], separators: [{ kind: 'AMBIGUOUS' as const, beforeSourceIndex: 1, text: ' ' as const }] },
    ];
    const [segment] = segmentPdfQuestions(page([{ ...input, lines: modified }])).segments;
    const result = reconstructQuestionAlternatives(segment);
    expect(result.alternatives).toEqual([]);
    expect(result.ambiguous.map(value => value.reason)).toEqual(['INSUFFICIENT_EVIDENCE', 'AMBIGUOUS_MARKERS']);
    expect(result.ambiguous[1].text.unit.line.separators).toBe(modified[2].separators);
    assertCoverage(result);
  });

  it('verifica referências, limites e partições antes de reconhecer texto', () => {
    const source = createSegment('Questão 01. Texto', 'A) corpo');
    const recognize = vi.fn(none);
    const invalid = { ...source, units: [source.units[0], source.units[0]] };
    expect(() => reconstructQuestionAlternatives(invalid, recognize)).toThrow(
      expect.objectContaining({ constructor: AlternativeReconstructionError, code: 'INVALID_SEGMENT' }),
    );
    expect(recognize).not.toHaveBeenCalled();
    expect(() => reconstructQuestionAlternatives({ ...source, units: new Array(250_001).fill(source.units[0]) }))
      .toThrow(expect.objectContaining({ code: 'LIMIT_EXCEEDED' }));
    const segPage = segmentPdfQuestions(page([block('same', ['Questão 02. Conteúdo'])]));
    expect(() => reconstructPdfAlternatives({ ...segPage, segments: [segPage.segments[0], segPage.segments[0]] }))
      .toThrow(expect.objectContaining({ code: 'INVALID_SEGMENT' }));
  });

  it('preserva muitos candidatos e limita somente diagnósticos até saturar os marcadores da linha', () => {
    const result = reconstruct(
      'Questão 01. Assinale a alternativa correta.',
      ...Array.from({ length: 620 }, () => 'A) corpo'),
      Array.from({ length: 25 }, () => 'A) 1').join(' '),
    );
    expect(result.alternatives).toHaveLength(620);
    expect(result.diagnostics).toHaveLength(500);
    expect(result.omittedDiagnosticCount).toBe(120);
    expect(result.ambiguous[0].reason).toBe('MARKER_LIMIT');
    assertCoverage(result);
  });

  it('preserva apenas os intervalos recebidos e rejeita recorte que divide Unicode', () => {
    const source = createSegment('Questão 01. Texto', '😀 A) fora');
    const unit = source.units[1];
    const result = reconstructQuestionAlternatives({
      ...source,
      units: [source.units[0], { ...unit, range: { start: 2, end: 5 } }],
    });
    expect(result.ambiguous[0].reason).toBe('INSUFFICIENT_EVIDENCE');
    expect(text(result.ambiguous[0].text)).toBe(' A)');
    assertCoverage(result);
    expect(() => reconstructQuestionAlternatives({
      ...source,
      units: [source.units[0], { ...unit, range: { start: 1, end: 5 } }],
    })).toThrow(expect.objectContaining({ code: 'INVALID_SEGMENT' }));
  });
});

describe('fluxo integrado com PDFs sintéticos', () => {
  const line = (x: number, y: number, value: string) =>
    `1 0 0 1 ${x} ${y} Tm (${value.replace(/[()\\]/g, '\\$&')}) Tj `;

  async function run(stream: string) {
    const pdf = buildPdfFromTextStreams([`BT /F1 12 Tf ${stream}ET`]);
    const captured = await new PdfSpatialCapture().capture(pdf);
    const [normalized] = normalizePdfSpatialDocument(captured).pages;
    const segmented = segmentPdfQuestions(reconstructPdfReadingOrder(reconstructPdfSpatialTextPage(normalized)));
    return reconstructPdfAlternatives(segmented);
  }

  it('reconstrói alternativas em múltiplas linhas e blocos em uma coluna', async () => {
    const value = await run(
      line(50, 740, 'Questao 01. Leia o texto') +
      line(50, 725, 'A) Primeira escolha') +
      line(51, 710, 'Continua na linha seguinte') +
      line(50, 684, 'B) Segunda escolha') +
      line(50, 669, 'C) Terceira escolha'),
    );
    expect(value.source.source.kind).toBe('SINGLE_COLUMN');
    const [result] = value.segments;
    expect(new Set(result.source.units.map(unit => unit.entry)).size).toBeGreaterThan(1);
    expect(result.alternatives.map(option => option.marker.original)).toEqual(['A)', 'B)', 'C)']);
    expect(lines(result.alternatives[0].body)).toEqual([' Primeira escolha', 'Continua na linha seguinte']);
    expect(result.alternatives[2].end).toEqual({ reason: 'SEGMENT_END', continuation: 'POSSIBLE' });
    assertCoverage(result);
  });

  it('respeita ordem visual, continuidade e isolamento em duas colunas capturadas da direita', async () => {
    const value = await run(
      line(350, 700, 'Continua na coluna direita') +
      line(350, 685, 'Questao 05. Leia outro texto') +
      line(350, 670, 'A) Primeira escolha da segunda') +
      line(350, 655, 'B) Segunda escolha da segunda') +
      line(50, 700, 'Questao 02. Lea o primeiro') +
      line(50, 685, 'A) Primeira escolha') +
      line(50, 670, 'B) Segunda escolha'),
    );
    expect(value.source.source.kind).toBe('MULTIPLE_COLUMNS');
    expect(value.source.source.source.source.textItems[0].source.text).toBe('Continua na coluna direita');
    expect(value.segments.map(result => result.source.marker.originalNumber)).toEqual(['02', '05']);
    expect(value.segments.map(result => result.alternatives.map(option => option.marker.original)))
      .toEqual([['A)', 'B)'], ['A)', 'B)']]);
    expect(lines(value.segments[0].alternatives[1].body)).toEqual([' Segunda escolha', 'Continua na coluna direita']);
    for (const result of value.segments) assertCoverage(result);
  });

  it('preserva lista interna e enunciado antes de opções legítimas', async () => {
    const value = await run(
      line(50, 750, 'Instrucoes gerais') +
      line(50, 730, 'Questao 03. Leia o texto') +
      line(50, 715, 'Considere os itens:') +
      line(50, 700, '(a) Dado inicial') +
      line(50, 685, '(b) Dado seguinte') +
      line(50, 670, 'Assinale a alternativa correta.') +
      line(50, 655, 'A) Primeira escolha') +
      line(50, 640, 'B) Segunda escolha'),
    );
    const [result] = value.segments;
    expect(lines(result.stem.pieces)).toEqual([
      ' Leia o texto', 'Considere os itens:', '(a) Dado inicial', '(b) Dado seguinte', 'Assinale a alternativa correta.',
    ]);
    expect(value.source.unassociated.map(item => item.unit.line.text)).toContain('Instrucoes gerais');
    expect(result.alternatives.map(option => option.marker.original)).toEqual(['A)', 'B)']);
    expect(result.ambiguous).toEqual([]);
    assertCoverage(result);
  });
});
