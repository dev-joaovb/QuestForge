// @vitest-environment node

import { describe, expect, it, vi } from 'vitest';
import {
  CrossPageReconstructionError, reconstructPdfAlternatives, reconstructPdfCrossPageQuestions, segmentPdfQuestions,
  type AlternativeReconstructionPage, type CrossPageContinuityStrategy, type CrossPageInput,
  type CrossPageReconstruction, type CrossPageTextPiece,
} from '../src/document-engine/segmentation/index.ts';
import {
  normalizePdfSpatialDocument, normalizePdfSpatialPage, PdfSpatialCapture, reconstructPdfReadingOrder,
  reconstructPdfSpatialTextPage, type ReconstructedPdfTextBlock,
} from '../src/document-engine/spatial/index.ts';
import { buildPdfFromTextStreams } from './helpers/pdf-test.helper.ts';

const documentId = 'fixture-sintetica';
type Layout = { readonly x?: number; readonly y?: number; readonly width?: number; readonly height?: number };

function block(page: number, id: string, texts: readonly string[], layout: Layout = {}): ReconstructedPdfTextBlock {
  const { x = 0.09, y = 0.12, width = 0.38, height = texts.length * 0.024 } = layout;
  function geometry(top: number, size: number) {
    return {
      availability: 'COMPLETE' as const,
      originalBounds: { minX: x, minY: top, maxX: x + width, maxY: top + size },
      visibleBounds: { x, y: top, width, height: size },
    };
  }
  return {
    id, pageNumber: page, direction: 'ltr', viewportAngle: 0, geometry: geometry(y, height), text: texts.join('\n'),
    lines: texts.map((text, index) => ({
      id: id + '-' + index, pageNumber: page, direction: 'ltr', viewportAngle: 0, text, items: [],
      separators: index === 1 ? [{ kind: 'INFERRED_SPACE', text: ' ', beforeSourceIndex: 2 }] : [],
      geometry: geometry(y + index * height / texts.length, 0.015),
    })),
  };
}

function page(
  pageNumber: number, blocks: readonly ReconstructedPdfTextBlock[], { width = 600, height = 800 } = {},
): AlternativeReconstructionPage {
  const source = normalizePdfSpatialPage({
    pageNumber, rotation: 0,
    userSpace: { unit: 'PDF_USER_UNIT', bounds: [0, 0, width, height], width, height, userUnit: 1 },
    viewport: { unit: 'PDFJS_VIEWPORT_UNIT', scale: 1, width, height, transform: [1, 0, 0, -1, 0, height] },
    physicalDimensions: { unit: 'PDF_POINT', width, height }, textItems: [], fontStyles: [],
  });
  const layout = reconstructPdfReadingOrder({
    source, pageNumber, blocks, lines: blocks.flatMap(value => value.lines), unassigned: [],
    diagnostics: [], omittedDiagnosticCount: 0,
  });
  return reconstructPdfAlternatives(segmentPdfQuestions(layout));
}

function opening(...texts: string[]): AlternativeReconstructionPage {
  return page(1, [block(1, 'origem', texts, { y: 0.74 })]);
}

function next(number: number, ...texts: string[]): AlternativeReconstructionPage {
  return page(number, [block(number, 'fronteira', texts)]);
}

function input(...pages: AlternativeReconstructionPage[]): CrossPageInput {
  return { documentId, pages: pages.map(source => ({ source, documentId })) };
}

function run(...pages: AlternativeReconstructionPage[]): CrossPageReconstruction {
  return reconstructPdfCrossPageQuestions(input(...pages));
}

function owned(result: CrossPageReconstruction, pageIndex: number, kind: CrossPageTextPiece['owner']['kind']): string[] {
  return result.pages[pageIndex].lines.flatMap(({ unit, pieces }) => pieces
    .filter(piece => piece.owner.kind === kind).map(piece => unit.line.text.slice(piece.range.start, piece.range.end)));
}

function assertCoverage(result: CrossPageReconstruction): void {
  for (const { source, lines, unresolved, unassigned } of result.pages) {
    const reading = source.source.source;
    expect(unresolved).toBe(reading.unresolved);
    expect(unassigned).toBe(source.source.upstreamUnassigned);
    expect(lines.map(line => line.unit.line)).toEqual(reading.readingOrder.flatMap(entry => entry.block.lines));
    for (const { unit, pieces } of lines) {
      let offset = 0;
      let text = '';
      for (const [index, piece] of pieces.entries()) {
        expect(piece.range.start).toBe(offset);
        expect(piece.range.end).toBeGreaterThanOrEqual(offset);
        expect(piece.lineBreakAfter).toBe(index === pieces.length - 1 && unit.lineBreakAfter);
        text += unit.line.text.slice(piece.range.start, piece.range.end);
        offset = piece.range.end;
      }
      expect(offset).toBe(unit.line.text.length);
      expect(text).toBe(unit.line.text);
    }
  }
}

describe('fronteiras e encadeamento de questões', () => {
  it('continua o enunciado e preserva uma questão independente na página seguinte', () => {
    const first = opening('Questão 01. Compare o efeito de');
    const second = next(2, 'um fator sob condições definidas.', 'Questão 02. Independente');
    const result = run(first, second);
    expect(result.boundaries[0]).toMatchObject({ decision: 'CONTINUED', prefixStop: 'NEW_QUESTION' });
    expect(result.boundaries[0].evidence).toContain('SYNTACTIC_CONTINUATION');
    expect(result.questions.map(question => [question.anchor.pageNumber, question.end, question.continuation])).toEqual([
      [1, 'NEXT_QUESTION', 'NONE'], [2, 'PAGE_END', 'POSSIBLE'],
    ]);
    expect(result.questions[0].original).toBe(first.segments[0]);
    expect(owned(result, 1, 'STEM')).toEqual(['um fator sob condições definidas.', ' Independente']);
    expect(result.pages[1].lines[0].pieces[0].owner).toMatchObject({ question: result.questions[0].anchor });
    assertCoverage(result);
  });

  it('interrompe a cadeia na primeira faixa incompatível, sem propagar associação', () => {
    const second = page(2, [
      block(2, 'topo', ['o primeiro fator,']),
      block(2, 'fim', ['e o efeito de'], { y: 0.74 }),
    ]);
    const strategy = vi.fn<CrossPageContinuityStrategy>(() => 'CONTINUE');
    const result = reconstructPdfCrossPageQuestions(input(
      opening('Questão 1. Avalie o efeito de'), second,
      next(3, 'Continuação do enunciado: acrescente outro fator,'), next(4, 'um conteúdo independente'),
    ), strategy);
    // Uma segunda faixa independente na página 2 limita a extensão a uma faixa.
    expect(result.boundaries[0].decision).toBe('CONTINUED');
    expect(result.boundaries[0].prefixStop).toBe('AMBIGUOUS_PREFIX');
    expect(result.boundaries.slice(1).map(entry => entry.decision)).toEqual(['NOT_EVALUABLE', 'NOT_EVALUABLE']);
    expect(owned(result, 1, 'UNASSOCIATED')).toEqual(['e o efeito de']);
    expect(strategy).toHaveBeenCalledTimes(1);
    assertCoverage(result);
  });

  it('acumula uma cadeia longa e atribui cada página apenas uma vez', () => {
    const pages = Array.from({ length: 40 }, (_, index) => next(index + 2, 'Continuação do enunciado: texto 😀,'));
    const strategy: CrossPageContinuityStrategy = ({ toPage }) => toPage < 41 ? 'CONTINUE' : 'AMBIGUOUS';
    const first = opening('Questão 01. Enunciado de');
    const source = input(first, ...pages);
    const before = structuredClone(source);
    const result = reconstructPdfCrossPageQuestions(source, strategy);
    expect(result.questions).toHaveLength(1);
    expect(result.questions[0].extensions.map(value => value.pageNumber)).toEqual(
      Array.from({ length: 39 }, (_, index) => index + 2),
    );
    expect(result.boundaries.at(-1)?.decision).toBe('AMBIGUOUS');
    expect(owned(result, 40, 'UNASSOCIATED')).toEqual(['Continuação do enunciado: texto 😀,']);
    expect(source).toEqual(before);
    expect(reconstructPdfCrossPageQuestions(source, strategy)).toEqual(result);
    assertCoverage(result);
  });

  it('preserva final da página quando o documento termina com uma questão aberta', () => {
    const result = run(opening('Questão 01. Texto'));
    expect(result.boundaries).toEqual([]);
    expect(result.questions[0]).toMatchObject({ extensions: [], continuation: 'POSSIBLE', end: 'PAGE_END' });
    assertCoverage(result);
  });

  it('mantém conteúdo incerto, seções independentes e marcadores de questão fora da associação', () => {
    const first = opening('Questão 01. Texto concluído.');
    expect(run(first, next(2, 'Outro documento ou contexto')).boundaries[0]).toMatchObject({ decision: 'AMBIGUOUS' });
    expect(run(first, next(2, 'Contexto compartilhado para as questões')).boundaries[0]).toMatchObject({
      decision: 'REJECTED', evidence: ['INDEPENDENT_SECTION'],
    });
    expect(run(first, next(2, 'Questão 02. Outro')).boundaries[0]).toMatchObject({
      decision: 'REJECTED', evidence: ['NEW_QUESTION'],
    });
  });

  it('interrompe por lacuna, página vazia, encerramento explícito ou suspensão anterior', () => {
    const first = opening('Questão 1. Texto de');
    const sequel = next(2, 'continuação de avaliação');
    expect(run(first, next(3, 'continuação de avaliação')).boundaries[0].evidence).toEqual(['PAGE_GAP']);
    expect(run(first, page(2, [])).boundaries[0].evidence).toEqual(['EMPTY_PAGE']);
    expect(run(opening('Questão 01. Texto', 'Fim da prova.'), sequel).boundaries[0].evidence).toEqual(['EXPLICIT_END']);
    expect(run(opening('Questão 01. Texto', '5. Marcador incerto'), sequel).boundaries[0]).toMatchObject({
      decision: 'NOT_EVALUABLE', evidence: ['SUSPENDED'], suspension: 'AMBIGUOUS_MARKER',
    });
  });

  it('não dá acesso à estratégia a regiões sobrepostas ou sinais contraditórios', () => {
    const strategy = vi.fn<CrossPageContinuityStrategy>(() => 'CONTINUE');
    const first = opening('Questão 1. Texto de');
    const unresolved = page(2, [
      block(2, 'a', ['Proposta A'], { y: 0.12 }),
      block(2, 'b', ['Proposta B'], { y: 0.12 }),
    ]);
    const a = reconstructPdfCrossPageQuestions(input(first, unresolved), strategy);
    expect(a.boundaries[0].evidence).toEqual(['UNRELIABLE_ORDER']);
    expect(a.pages[1].unresolved).toHaveLength(2);
    const b = reconstructPdfCrossPageQuestions(input(first, next(2, 'Continuação da alternativa: trecho')), strategy);
    expect(b.boundaries[0]).toMatchObject({ decision: 'REJECTED' });
    expect(b.boundaries[0].evidence).toContain('CONTRADICTORY_CUE');
    expect(strategy).not.toHaveBeenCalled();
    assertCoverage(a);
    assertCoverage(b);
  });
});

describe('continuidade de alternativas e integridade', () => {
  it('abre alternativas em outra página a partir de instrução de escolha e geometria', () => {
    const result = run(opening('Questão 1. Assinale a alternativa correta:'), next(2, 'A) Uma', 'B) Duas'));
    expect(result.boundaries[0].decision).toBe('CONTINUED');
    expect(owned(result, 1, 'ALTERNATIVE_MARKER')).toEqual(['A)', 'B)']);
    expect(owned(result, 1, 'ALTERNATIVE_BODY')).toEqual([' Uma', ' Duas']);
    assertCoverage(result);
  });

  it('continua o corpo e cria alternativas sem renumerar ou perder inconsistências', () => {
    const result = run(
      opening('Questão 1. Assinale a alternativa correta.', 'A) Primeiro', 'B) compare o efeito de'),
      next(2, 'um fator 😀', '(B) repetida', '(C) seguinte', '(E) lacuna', '(D) fora de ordem'),
    );
    expect(result.boundaries[0].decision).toBe('CONTINUED');
    expect(owned(result, 1, 'ALTERNATIVE_MARKER')).toEqual(['(B)', '(C)', '(E)', '(D)']);
    expect(result.diagnostics.map(value => value.code)).toEqual(expect.arrayContaining([
      'DUPLICATE_LABEL', 'MIXED_FORMAT', 'SEQUENCE_GAP', 'OUT_OF_ORDER',
    ]));
    const previous = result.pages[0].lines[2].pieces[0].owner;
    expect(result.pages[1].lines[0].pieces[0].owner).toMatchObject({
      kind: 'ALTERNATIVE_BODY', alternative: previous.kind === 'ALTERNATIVE_MARKER' ? previous.alternative : null,
    });
    expect(result.pages[1].lines[1].unit.line.id).toBe('fronteira-1');
    expect(result.pages[1].lines[1].unit.line.separators[0].kind).toBe('INFERRED_SPACE');
    assertCoverage(result);
  });

  it('continua o corpo ausente após marcador isolado confirmado', () => {
    const result = run(opening('Questão 1. Assinale a alternativa correta.', 'A) Primeiro', 'B)'), next(2, 'um último item'));
    expect(result.boundaries[0].evidence).toContain('EMPTY_ALTERNATIVE');
    expect(owned(result, 1, 'ALTERNATIVE_BODY')).toEqual(['um último item']);
    expect(result.questions[0].original.diagnostics.map(value => value.code)).toContain('EMPTY_BODY');
    assertCoverage(result);
  });

  it('propaga uma nova alternativa a uma terceira página somente com evidência nesta fronteira', () => {
    const middle = page(2, [block(2, 'mid', [
      'Continuação da alternativa: primeiro valor.', 'B) Segundo valor', 'C) Terceiro',
      'Considere medições adicionais', 'no experimento realizado', 'para avaliar o efeito de',
    ], { y: 0.12, height: 0.8 })]);
    const result = run(opening('Questão 1. Assinale a alternativa correta.', 'A) Primeira parte'), middle,
      next(3, 'um fator adicional.'));
    expect(result.boundaries.map(border => border.decision)).toEqual(['CONTINUED', 'CONTINUED']);
    expect(owned(result, 1, 'ALTERNATIVE_MARKER')).toEqual(['B)', 'C)']);
    expect(owned(result, 2, 'ALTERNATIVE_BODY')).toEqual(['um fator adicional.']);
    expect(result.questions[0].tail).toMatchObject({
      kind: 'ALTERNATIVE_BODY', alternative: { pageNumber: 2, lineId: 'mid-2' }, hasBody: true,
    });
    assertCoverage(result);
  });

  it('mantém a série de marcadores isolada quando a sequência alfabética é a única evidência', () => {
    const result = run(opening('Questão 1. Leia?', 'A) Um', 'B) Dois.'), next(2, 'C) Três', 'D) Quatro'));
    expect(result.boundaries[0].decision).toBe('AMBIGUOUS');
    expect(owned(result, 1, 'UNASSOCIATED')).toEqual(['C) Três', 'D) Quatro']);
    assertCoverage(result);
  });

  it('interrompe quando a PR 03.2 já registrou ambiguidade no último candidato', () => {
    const first = opening('Questão 1. Texto', 'A) Marcador sem respaldo');
    const result = run(first, next(2, 'Continuação: incerta'));
    expect(result.boundaries[0].evidence).toEqual(['ALTERNATIVE_SUSPENSION']);
    expect(owned(result, 0, 'SEGMENT_AMBIGUOUS')).toEqual(['A) Marcador sem respaldo']);
    assertCoverage(result);
  });

  it('preserva offsets iguais em páginas diferentes e subdivisões inline com Unicode', () => {
    const result = run(
      opening('Questão 1. Assinale a alternativa correta:', 'A) 1 B) 2 C) 3'),
      next(2, 'Continuação da alternativa: texto 😀', 'D) 4 E) 5 F) 6'),
    );
    expect(result.boundaries[0].decision).toBe('CONTINUED');
    expect(owned(result, 1, 'ALTERNATIVE_MARKER')).toEqual(['D)', 'E)', 'F)']);
    expect(result.pages[1].lines[1].pieces[0].range).toEqual({ start: 0, end: 2 });
    assertCoverage(result);
  });
});

describe('periferia, layout e estratégias', () => {
  it('separa cabeçalho, rodapé, identificadores e numeração somente quando recorrentes', () => {
    const first = page(1, [
      block(1, 'id', ['Caderno 02'], { y: 0.02 }),
      block(1, 'q', ['Questão 1. Compare o efeito de'], { y: 0.90 }),
      block(1, 'num', ['Página 1'], { y: 0.95 }),
    ]);
    const second = page(2, [
      block(2, 'id', ['Caderno 02'], { y: 0.02 }),
      block(2, 'seq', ['uma linha legítima próxima à margem'], { y: 0.07 }),
      block(2, 'num', ['Página 2'], { y: 0.95 }),
    ]);
    const result = run(first, second);
    expect(result.boundaries[0].decision).toBe('CONTINUED');
    expect(owned(result, 0, 'PERIPHERAL')).toEqual(['Caderno 02', 'Página 1']);
    expect(owned(result, 1, 'PERIPHERAL')).toEqual(['Caderno 02', 'Página 2']);
    expect(owned(result, 1, 'STEM')).toEqual(['uma linha legítima próxima à margem']);
    expect(result.pages[1].lines[0].unit.line).toBe(second.source.unassociated[0].unit.line);
    assertCoverage(result);
  });

  it('preserva identificador marginal sem recorrência e não o trata como continuação automática', () => {
    const result = run(opening('Questão 1. Texto de'), page(2, [
      block(2, 'm', ['Caderno singular'], { y: 0.02 }),
    ]));
    expect(owned(result, 1, 'PERIPHERAL')).toEqual([]);
    expect(owned(result, 1, 'UNASSOCIATED')).toEqual(['Caderno singular']);
    expect(result.boundaries[0].decision).toBe('AMBIGUOUS');
  });

  function twoColumns(number: number, left: readonly string[], right: readonly string[], y: number) {
    return page(number, [
      block(number, 'right', right, { x: 0.57, y, width: 0.34, height: 0.1 }),
      block(number, 'left', left, { x: 0.08, y, width: 0.34, height: 0.1 }),
    ]);
  }

  it('usa a última e a primeira coluna na direção de leitura sem comparar seus índices físicos', () => {
    const previous = twoColumns(1, ['Preâmbulo', 'Instrução da página'], ['Questão 1. Analise', 'o efeito de'], 0.74);
    const following = twoColumns(2, ['um novo fator', 'e suas causas.'], ['Questão 2. Independente', 'Outro texto'], 0.12);
    const result = run(previous, following);
    expect(result.boundaries[0]).toMatchObject({ decision: 'CONTINUED', prefixStop: 'NEW_QUESTION' });
    expect(owned(result, 1, 'STEM')).toEqual(['um novo fator', 'e suas causas.', ' Independente', 'Outro texto']);
    assertCoverage(result);
  });

  it('exige marcador explícito para mudança de uma para duas colunas ou de duas para uma', () => {
    const one = opening('Questão 1. Avalie o efeito de');
    const ambiguous = twoColumns(2, ['um fator', 'e seu resultado'], ['Questão 2. Independente', 'Outro texto'], 0.12);
    const confirmed = twoColumns(2, ['Continuação do enunciado: um fator', 'e seu resultado'], ['Questão 2. Independente', 'Outro texto'], 0.12);
    expect(run(one, ambiguous).boundaries[0]).toMatchObject({ decision: 'AMBIGUOUS' });
    expect(run(one, confirmed).boundaries[0]).toMatchObject({ decision: 'CONTINUED' });
    const priorTwo = twoColumns(1, ['Preâmbulo', 'Orientação'], ['Questão 1. Analise', 'o fator de'], 0.74);
    expect(run(priorTwo, next(2, 'Continuação do enunciado: os fatores')).boundaries[0].evidence)
      .toEqual(expect.arrayContaining(['LAYOUT_CHANGED', 'EXPLICIT_CONTINUATION']));
  });

  it('compara proporções e rejeita dimensões incompatíveis mesmo com estratégia afirmativa', () => {
    const one = opening('Questão 1. Analise o efeito de');
    const comparable = page(2, [block(2, 'seq', ['um fenômeno.'])], { width: 900, height: 1_200 });
    const incompatible = page(2, [block(2, 'seq', ['Continuação: um fenômeno.'])], { width: 1_200, height: 600 });
    expect(run(one, comparable).boundaries[0].decision).toBe('CONTINUED');
    const selected = vi.fn<CrossPageContinuityStrategy>(() => 'CONTINUE');
    const result = reconstructPdfCrossPageQuestions(input(one, incompatible), selected);
    expect(result.boundaries[0].evidence).toEqual(['INCOMPATIBLE_LAYOUT']);
    expect(selected).not.toHaveBeenCalled();
  });

  it('preserva faixas largas como barreiras do prefixo em layout misto', () => {
    const to = page(2, [
      block(2, 'span', ['Continuação do enunciado: texto'], { x: 0.08, width: 0.84, y: 0.12 }),
      block(2, 'left', ['outro trecho', 'antes das questões'], { x: 0.08, width: 0.34, y: 0.3, height: 0.1 }),
      block(2, 'right', ['Questão 8. Independente', 'Outra linha'], { x: 0.57, width: 0.34, y: 0.3, height: 0.1 }),
    ]);
    expect(to.source.source.kind).toBe('MIXED');
    const result = run(opening('Questão 1. Analise o efeito de'), to);
    expect(result.boundaries[0]).toMatchObject({ decision: 'CONTINUED', prefixStop: 'AMBIGUOUS_PREFIX' });
    expect(owned(result, 1, 'UNASSOCIATED')).toEqual(['outro trecho', 'antes das questões']);
    assertCoverage(result);
  });

  it('expõe contexto limitado e aceita uma decisão especializada sem mutação', () => {
    const first = opening('Questão 1. ' + '😀'.repeat(400));
    const second = next(2, 'Outro trecho');
    const strategy = vi.fn<CrossPageContinuityStrategy>(() => 'CONTINUE');
    const result = reconstructPdfCrossPageQuestions(input(first, second), strategy);
    expect(result.boundaries[0].evidence).toContain('CUSTOM_EVIDENCE');
    expect(strategy.mock.calls[0][0]).toMatchObject({ fromPage: 1, toPage: 2, target: 'STEM' });
    expect(strategy.mock.calls[0][0].previousText.length).toBe(512);
    expect(Object.isFrozen(strategy.mock.calls[0][0].evidence)).toBe(true);
    expect(reconstructPdfCrossPageQuestions(input(first, second), () => 'REJECT').boundaries[0].decision).toBe('REJECTED');
    const invalid = (() => Promise.reject(new Error('não propagar'))) as unknown as CrossPageContinuityStrategy;
    expect(reconstructPdfCrossPageQuestions(input(first, second), invalid).boundaries[0].evidence).toContain('INVALID_STRATEGY');
    assertCoverage(result);
  });

  it('recusa documentos distintos, páginas duplicadas, ordem inválida e sobreposição textual', () => {
    const first = opening('Questão 1. Enunciado de');
    const second = next(2, 'um item');
    const requests = [
      { documentId, pages: [{ documentId: 'outro', source: first }] },
      input(first, first),
      input(second, first),
    ];
    for (const request of requests) {
      expect(() => reconstructPdfCrossPageQuestions(request)).toThrow(
        expect.objectContaining({ constructor: CrossPageReconstructionError, code: 'INVALID_DOCUMENT' }),
      );
    }
    const original = first.segments[0];
    const invalid = { ...first, segments: [{ ...original, stem: {
      ...original.stem, pieces: [original.questionMarker, ...original.stem.pieces],
    } }] };
    expect(() => run(invalid)).toThrow(expect.objectContaining({ code: 'INVALID_PAGE' }));
    const extensive = 'z'.repeat(5_150_000);
    expect(() => run(next(1, extensive), next(2, extensive)))
      .toThrow(expect.objectContaining({ code: 'LIMIT_EXCEEDED' }));
    expect(() => reconstructPdfCrossPageQuestions({ documentId, pages: new Array(1_001) }))
      .toThrow(expect.objectContaining({ code: 'LIMIT_EXCEEDED' }));
  });

  it('satura diagnósticos sem truncar as alternativas ou descartar marcador sem corpo', () => {
    const second = page(2, [block(2, 'many', [
      ...Array.from({ length: 520 }, () => 'A) Texto'), 'A)',
    ], { height: 0.16 })]);
    const result = run(opening('Questão 1. Assinale a alternativa correta:'), second);
    expect(owned(result, 1, 'ALTERNATIVE_MARKER')).toHaveLength(521);
    expect(result.diagnostics).toHaveLength(500);
    expect(result.omittedDiagnosticCount).toBe(21);
    expect(result.questions[0].tail).toMatchObject({ kind: 'ALTERNATIVE_BODY', hasBody: false });
    assertCoverage(result);
  });
});

describe('fluxo integral com PDFs sintéticos multipágina', () => {
  function line(x: number, y: number, value: string) {
    return `1 0 0 1 ${x} ${y} Tm (${value.replace(/[()\\]/g, '\\$&')}) Tj `;
  }
  async function pdf(pages: string[]) {
    const buffer = buildPdfFromTextStreams(pages.map(stream => `BT /F1 12 Tf ${stream}ET`));
    const spatial = await new PdfSpatialCapture().capture(buffer);
    return run(...normalizePdfSpatialDocument(spatial).pages.map(page =>
      reconstructPdfAlternatives(segmentPdfQuestions(reconstructPdfReadingOrder(reconstructPdfSpatialTextPage(page))))));
  }

  it('continua o enunciado e inicia alternativas na segunda página', async () => {
    const result = await pdf([
      line(50, 130, 'Questao 01. Compare o efeito de'),
      line(50, 700, 'um reagente no experimento.') + line(50, 681, 'A) Aumenta') + line(50, 662, 'B) Diminui'),
    ]);
    expect(result.boundaries[0].decision).toBe('CONTINUED');
    expect(owned(result, 1, 'STEM')).toEqual(['um reagente no experimento.']);
    expect(owned(result, 1, 'ALTERNATIVE_MARKER')).toEqual(['A)', 'B)']);
    assertCoverage(result);
  });

  it('continua um corpo, delimita novas opções e respeita nova questão', async () => {
    const result = await pdf([
      line(50, 166, 'Questao 01. Assinale a alternativa correta.') +
        line(50, 148, 'A) Uma possibilidade') + line(50, 130, 'B) Sao decorrentes de'),
      line(50, 700, 'um efeito observado') + line(50, 682, 'C) Resultado inicial') +
        line(50, 664, 'D) Resultado final') + line(50, 646, 'Questao 02. Outra pergunta'),
    ]);
    expect(result.boundaries[0]).toMatchObject({ decision: 'CONTINUED', prefixStop: 'NEW_QUESTION' });
    expect(owned(result, 1, 'ALTERNATIVE_BODY')).toEqual(['um efeito observado', ' Resultado inicial', ' Resultado final']);
    expect(owned(result, 1, 'ALTERNATIVE_MARKER')).toEqual(['C)', 'D)']);
    expect(result.questions[1].anchor.pageNumber).toBe(2);
    assertCoverage(result);
  });

  it('ignora periferia recorrente, percorre três páginas e reconhece mudança de colunas', async () => {
    const header = line(50, 762, 'Caderno experimental');
    const footer = (number: number) => line(50, 22, 'Pagina ' + number);
    const middle = Array.from({ length: 31 }, (_, i) => line(50, 700 - 19 * i,
      i === 0 ? 'um componente sob condicoes definidas' : i === 30 ? 'e depois analise o efeito de' : 'medicao em condicoes de referencia'));
    const result = await pdf([
      header + line(50, 54, 'Questao 01. Compare o efeito de') + footer(1),
      header + middle.join('') + footer(2),
      header + line(350, 700, 'Questao 02. Assunto independente') + line(350, 681, 'Descreva o mecanismo') +
        line(50, 700, 'Continuacao do enunciado: um item') + line(50, 681, 'e seu resultado final') + footer(3),
    ]);
    expect(result.boundaries.map(value => value.decision)).toEqual(['CONTINUED', 'CONTINUED']);
    expect(result.boundaries[1].evidence).toContain('LAYOUT_CHANGED');
    expect(result.questions[0].extensions.map(value => value.pageNumber)).toEqual([2, 3]);
    expect(owned(result, 1, 'PERIPHERAL')).toEqual(['Caderno experimental', 'Pagina 2']);
    expect(owned(result, 2, 'STEM')).toEqual([
      'Continuacao do enunciado: um item', 'e seu resultado final', ' Assunto independente', 'Descreva o mecanismo',
    ]);
    assertCoverage(result);
  });

  it('mantém um conteúdo inicial independente sem associação automática', async () => {
    const result = await pdf([
      line(50, 130, 'Questao 01. Enunciado finalizado.'),
      line(50, 700, 'Material introdutorio independente') + line(50, 682, 'Questao 02. Outra pergunta'),
    ]);
    expect(result.boundaries[0]).toMatchObject({ decision: 'AMBIGUOUS' });
    expect(result.questions[0].extensions).toEqual([]);
    expect(owned(result, 1, 'UNASSOCIATED')).toEqual(['Material introdutorio independente']);
    assertCoverage(result);
  });
});
