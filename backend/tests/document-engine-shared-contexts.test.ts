// @vitest-environment node

import { describe, expect, it, vi } from 'vitest';
import {
  consolidatePdfSharedContexts, recognizeSharedContext, reconstructPdfAlternatives, reconstructPdfCrossPageQuestions,
  segmentPdfQuestions, SharedContextError,
  type AlternativeReconstructionPage, type CrossPageReconstruction, type SharedContextConsolidation,
  type SharedContextOptions, type SharedContextRecognizer, type SharedContextOwner,
} from '../src/document-engine/segmentation/index.ts';
import {
  normalizePdfSpatialDocument, normalizePdfSpatialPage, PdfSpatialCapture, reconstructPdfReadingOrder,
  reconstructPdfSpatialTextPage, type ReconstructedPdfTextBlock,
} from '../src/document-engine/spatial/index.ts';
import { buildPdfFromTextStreams } from './helpers/pdf-test.helper.ts';

const documentId = 'sintetico-contextos';
type LineText = string | { readonly text: string; readonly inset: number };
type Layout = { readonly x?: number; readonly y?: number; readonly width?: number; readonly height?: number };

function block(pageNumber: number, id: string, texts: readonly LineText[], options: Layout = {}): ReconstructedPdfTextBlock {
  const { x = 0.09, y = 0.1, width = 0.43, height = Math.min(0.64, texts.length * 0.021) } = options;
  function geometry(left: number, top: number, size: number) {
    const w = width - (left - x);
    return {
      availability: 'COMPLETE' as const,
      originalBounds: { minX: left, minY: top, maxX: left + w, maxY: top + size },
      visibleBounds: { x: left, y: top, width: w, height: size },
    };
  }
  const lines = texts.map((value, index) => ({
    id: id + '-' + index, pageNumber, direction: 'ltr' as const, viewportAngle: 0,
    text: typeof value === 'string' ? value : value.text, items: [],
    separators: index === 1 ? [{ kind: 'INFERRED_SPACE' as const, text: ' ' as const, beforeSourceIndex: 2 }] : [],
    geometry: geometry(x + (typeof value === 'string' ? 0 : value.inset), y + index * height / texts.length, 0.014),
  }));
  return {
    id, pageNumber, direction: 'ltr', viewportAngle: 0, geometry: geometry(x, y, height),
    lines, text: lines.map(value => value.text).join('\n'),
  };
}

function page(
  pageNumber: number, blocks: readonly ReconstructedPdfTextBlock[], { width = 600, height = 800 } = {},
): AlternativeReconstructionPage {
  const normalized = normalizePdfSpatialPage({
    pageNumber, rotation: 0,
    userSpace: { unit: 'PDF_USER_UNIT', bounds: [0, 0, width, height], width, height, userUnit: 1 },
    viewport: { unit: 'PDFJS_VIEWPORT_UNIT', scale: 1, width, height, transform: [1, 0, 0, -1, 0, height] },
    physicalDimensions: { unit: 'PDF_POINT', width, height }, textItems: [], fontStyles: [],
  });
  return reconstructPdfAlternatives(segmentPdfQuestions(reconstructPdfReadingOrder({
    pageNumber, source: normalized, lines: blocks.flatMap(value => value.lines), blocks,
    unassigned: [], diagnostics: [], omittedDiagnosticCount: 0,
  })));
}

function upstream(...pages: AlternativeReconstructionPage[]): CrossPageReconstruction {
  return reconstructPdfCrossPageQuestions({ documentId, pages: pages.map(source => ({ documentId, source })) });
}

function single(...lines: LineText[]): CrossPageReconstruction {
  return upstream(page(1, [block(1, 'p1', lines)]));
}

function owned(result: SharedContextConsolidation, pageIndex: number, kind: SharedContextOwner['kind']): string[] {
  return result.pages[pageIndex].lines.flatMap(({ unit, pieces }) => pieces
    .filter(piece => piece.owner.kind === kind).map(piece => unit.line.text.slice(piece.range.start, piece.range.end)));
}

function assertCoverage(result: SharedContextConsolidation): void {
  for (const [index, page] of result.pages.entries()) {
    const original = result.source.pages[index];
    expect(page.unresolved).toBe(original.unresolved);
    expect(page.unassigned).toBe(original.unassigned);
    expect(page.lines.map(line => line.unit)).toEqual(original.lines.map(line => line.unit));
    for (const { unit, pieces } of page.lines) {
      let offset = 0;
      for (const [i, piece] of pieces.entries()) {
        expect(piece.range.start).toBe(offset);
        expect(piece.lineBreakAfter).toBe(i === pieces.length - 1 && unit.lineBreakAfter);
        offset = piece.range.end;
      }
      expect(offset).toBe(unit.line.text.length);
      expect(pieces.map(piece => unit.line.text.slice(piece.range.start, piece.range.end)).join(''))
        .toBe(unit.line.text);
    }
  }
}

describe('reconhecimento e resolução', () => {
  it.each([
    ['Texto para as questões 010 e 011.', [10, 11], '010 e 011'],
    ['Texto para as questões 10, 11 e 12.', [10, 11, 12], '10, 11 e 12'],
    ['Leia o texto a seguir para responder às questões 10 e 11.', [10, 11], '10 e 11'],
    ['Com base no texto seguinte, responda às questões 10 a 12.', [10, 11, 12], '10 a 12'],
    ['Texto para as questões 10–11, 012.', [10, 11, 12], '10–11, 012'],
  ])('resolve %s e preserva a referência original', (heading, numbers, raw) => {
    const source = single(heading, 'Corpo compartilhado 😀', 'Questão 10. Primeiro', 'Questão 011. Segundo', 'Questão 12. Terceiro');
    const before = structuredClone(source);
    const result = consolidatePdfSharedContexts(source);
    const [context] = result.contexts;
    expect(context).toMatchObject({ status: 'DELIMITED', association: 'CONFIRMED', delimiter: 'QUESTION' });
    expect(context.targets.map(target => target.number)).toEqual(numbers);
    expect(heading.slice(context.reference.start, context.reference.end)).toBe(raw);
    expect(owned(result, 0, 'CONTEXT_BODY')).toEqual(['Corpo compartilhado 😀']);
    expect(result.pages[0].lines[1].unit.line.separators).toBe(source.pages[0].lines[1].unit.line.separators);
    expect(result.contextsByQuestion.size).toBe(numbers.length);
    expect(consolidatePdfSharedContexts(source)).toEqual(result);
    expect(source).toEqual(before);
    assertCoverage(result);
  });

  it('mantém alvos na ordem observada, preserva a ausência e informa associação parcial', () => {
    const result = consolidatePdfSharedContexts(single(
      'Texto para as questões 12, 10 e 99.', 'Corpo', 'Questão 10. Um', 'Questão 12. Dois',
    ));
    const [context] = result.contexts;
    expect(context.association).toBe('PARTIAL');
    expect(context.targets.map(target => [target.number, target.status])).toEqual([
      [12, 'RESOLVED'], [10, 'RESOLVED'], [99, 'NOT_FOUND'],
    ]);
    expect(result.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'REFERENCE_NOT_FOUND', number: 99 }),
      expect.objectContaining({ code: 'QUESTION_NUMBER_GAP', number: 12 }),
    ]));
    assertCoverage(result);
  });

  it('reconhece um alvo isolado sem confirmar contexto compartilhado', () => {
    const result = consolidatePdfSharedContexts(single('Texto para a questão 10.', 'Corpo', 'Questão 10. Um'));
    expect(result.contexts[0]).toMatchObject({ association: 'REJECTED', targets: [{ number: 10, status: 'RESOLVED' }] });
    expect(owned(result, 0, 'CONTEXT_BODY')).toEqual([]);
    assertCoverage(result);
  });

  it('preserva duas referências legítimas ao mesmo candidato sem duplicar o texto', () => {
    const result = consolidatePdfSharedContexts(single(
      'Texto para as questões 10 e 11.', 'Primeiro corpo',
      'Texto para as questões 10 e 12.', 'Segundo corpo',
      'Questão 10. Um', 'Questão 11. Dois', 'Questão 12. Três',
    ));
    expect(result.contexts.map(context => context.association)).toEqual(['CONFIRMED', 'CONFIRMED']);
    expect(result.contextsByQuestion.get(result.source.questions[0].anchor)).toEqual(result.contexts.map(context => context.anchor));
    expect(owned(result, 0, 'CONTEXT_BODY')).toEqual(['Primeiro corpo', 'Segundo corpo']);
    assertCoverage(result);
  });

  it('não escolhe numeração duplicada sem escopo e resolve escopo explicitamente fornecido', () => {
    const source = single('Texto para as questões 01 e 02.', 'Corpo', 'Questão 01. Um',
      'Questão 02. Dois', 'Questão 01. Outro');
    const unresolved = consolidatePdfSharedContexts(source);
    expect(unresolved.contexts[0]).toMatchObject({ association: 'PARTIAL',
      targets: [{ number: 1, status: 'AMBIGUOUS' }, { number: 2, status: 'RESOLVED' }] });
    expect(unresolved.diagnostics.map(value => value.code)).toEqual(expect.arrayContaining([
      'AMBIGUOUS_REFERENCE', 'QUESTION_NUMBER_REPEATED', 'QUESTION_NUMBER_OUT_OF_ORDER',
    ]));

    const recognize: SharedContextRecognizer = context => {
      const marker = recognizeSharedContext(context);
      return marker.kind === 'START' ? { ...marker, scope: 'parte I' } : marker;
    };
    const scoped = consolidatePdfSharedContexts(source, {
      recognize,
      questionScopes: source.questions.map(({ anchor }, index) => ({
        documentId, question: anchor, scope: index === 0 ? 'parte I' : 'parte II',
      })),
    });
    expect(scoped.contexts[0].targets).toEqual([
      { number: 1, status: 'RESOLVED', question: source.questions[0].anchor },
      { number: 2, status: 'INCOMPATIBLE_SCOPE' },
    ]);
    expect(scoped.contexts[0].association).toBe('PARTIAL');
  });

  it.each([
    ['Texto para as questões 12 a 10.', 'INVALID'],
    ['Texto para as questões 01 a 999999999999.', 'EXCESSIVE'],
    ['Texto para as questões 0 e 11.', 'INVALID'],
    ['Texto para as questões 99999999999999 e 11.', 'INVALID'],
    ['Texto para as questões 10 e alínea b.', 'INVALID'],
  ])('preserva marcador com referência inválida ou excessiva %s', (marker, status) => {
    const result = consolidatePdfSharedContexts(single(marker, 'Corpo', 'Questão 10. Um'));
    expect(result.contexts[0]).toMatchObject({ referenceStatus: status, association: 'REJECTED', targets: [] });
    expect(owned(result, 0, 'UNASSOCIATED')).toEqual([marker, 'Corpo']);
    assertCoverage(result);
  });

  it('registra alvo repetido em termos sobrepostos sem criar dois vínculos', () => {
    const result = consolidatePdfSharedContexts(single(
      'Texto para as questões 10 a 11 e 011.', 'Corpo', 'Questão 10. Um', 'Questão 11. Dois',
    ));
    expect(result.contexts[0].targets.map(target => target.number)).toEqual([10, 11]);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'DUPLICATE_REFERENCE' }));
    assertCoverage(result);
  });

  it('mantém referência a questão anterior como incompatível e uma questão posterior como resolvida', () => {
    const result = consolidatePdfSharedContexts(single(
      'Questão 10. Anterior', 'Fim da prova.', 'Texto para as questões 10 e 11.', 'Corpo',
      'Questão 11. Posterior',
    ));
    expect(result.contexts[0].targets.map(target => target.status)).toEqual(['INCOMPATIBLE_POSITION', 'RESOLVED']);
    expect(result.contextsByQuestion.has(result.source.questions[0].anchor)).toBe(false);
    expect(result.contexts[0].association).toBe('PARTIAL');
    assertCoverage(result);
  });
});

describe('delimitação, conflitos e integridade estrutural', () => {
  it('preserva marcador sem corpo, contexto sem limite e texto ambíguo', () => {
    const bare = consolidatePdfSharedContexts(single('Texto para as questões 1 e 2.', 'Questão 1. Um'));
    expect(bare.contexts[0]).toMatchObject({ status: 'INCOMPLETE', hasBody: false, association: 'NOT_EVALUABLE' });
    const open = consolidatePdfSharedContexts(single('Texto para as questões 1 e 2.', 'Corpo sem limite'));
    expect(open.contexts[0]).toMatchObject({ status: 'AMBIGUOUS', delimiter: 'DOCUMENT_END', association: 'AMBIGUOUS' });
    expect(owned(open, 0, 'UNASSOCIATED')).toHaveLength(2);
    const blocked = consolidatePdfSharedContexts(single('Texto para as questões 1 e 2.', 'Corpo', '7. Marcador incerto'));
    expect(blocked.contexts[0].status).toBe('AMBIGUOUS');
    expect(owned(blocked, 0, 'AMBIGUOUS')).toEqual(['7. Marcador incerto']);
    assertCoverage(blocked);
  });

  it('mantém candidatos concorrentes ou encaixados sem propriedade arbitrária', () => {
    for (const lines of [
      ['Texto para as questões 1 e 2.', 'Texto para as questões 3 e 4.'],
      ['Texto para as questões 1 e 2.', 'Corpo externo',
        { text: 'Texto para as questões 3 e 4.', inset: 0.08 }],
    ]) {
      const result = consolidatePdfSharedContexts(single(...lines, 'Corpo disputado', 'Questão 1. Um'));
      expect(result.contexts.map(context => context.status)).toEqual(['CONFLICT', 'CONFLICT']);
      expect(result.diagnostics.filter(value => value.code === 'COMPETING_CONTEXTS')).toHaveLength(2);
      expect(owned(result, 0, 'CONTEXT_BODY')).toEqual([]);
      assertCoverage(result);
    }
  });

  it('preserva referências incidentais e mantém propriedade prévia diante de marcador explícito', () => {
    const result = consolidatePdfSharedContexts(single(
      'Observe as questões 1 e 2 neste quadro.',
      'Questão 1. O texto para as questões 1 e 2 foi citado incidentalmente.',
      'A) Uma opção', 'B) Outra opção', 'Texto para as questões 1 e 2.',
      'Questão 2. Um',
    ));
    expect(result.contexts).toHaveLength(1);
    expect(result.contexts[0].status).toBe('CONFLICT');
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'OWNERSHIP_CONFLICT' }));
    expect(owned(result, 0, 'ALTERNATIVE_BODY')).toContain('Texto para as questões 1 e 2.');
    expect(owned(result, 0, 'CONTEXT_MARKER')).toEqual([]);
    assertCoverage(result);
  });

  it('aceita corpo inline, encerra explicitamente e mantém conteúdo entre questões', () => {
    const result = consolidatePdfSharedContexts(single(
      'Questão 04. Um', 'Fim da prova.',
      'Texto para as questões 05 e 06: corpo 😀 em linha',
      'Fim do contexto compartilhado.', 'Instruções externas', 'Questão 05. Dois', 'Questão 06. Três',
    ));
    expect(result.contexts[0]).toMatchObject({ delimiter: 'EXPLICIT_END', association: 'CONFIRMED' });
    expect(owned(result, 0, 'CONTEXT_MARKER')).toEqual(['Texto para as questões 05 e 06:']);
    expect(owned(result, 0, 'CONTEXT_BODY')).toEqual([' corpo 😀 em linha']);
    expect(owned(result, 0, 'UNASSOCIATED')).toContain('Instruções externas');
    assertCoverage(result);
  });

  it('diagnostica ausência de texto, ausência de alternativas e preserva diagnósticos de opções', () => {
    const source = single('Questão 1.', 'Questão 2. Assinale a alternativa correta.', 'A) Um', 'A)', 'Questão 4. Quatro');
    const result = consolidatePdfSharedContexts(source);
    expect(result.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'QUESTION_WITHOUT_TEXT', number: 1 }),
      expect.objectContaining({ code: 'QUESTION_WITHOUT_ALTERNATIVES', number: 1 }),
      expect.objectContaining({ code: 'QUESTION_PARTIALLY_DELIMITED', number: 4 }),
    ]));
    const alternatives = result.priorDiagnosticSources.find(value => value.origin === 'ALTERNATIVES');
    expect(alternatives).toMatchObject({ page: source.pages[0] });
    expect(source.pages[0].source.segments[1].diagnostics.map(value => value.code)).toEqual(expect.arrayContaining([
      'DUPLICATE_LABEL', 'EMPTY_BODY',
    ]));
    assertCoverage(result);
  });

  it('valida identidade esperada e detecta lacunas na partição', () => {
    const source = single('Questão 1. Um');
    expect(() => consolidatePdfSharedContexts(source, { expectedDocumentId: 'outro' }))
      .toThrow(expect.objectContaining({ constructor: SharedContextError, code: 'INVALID_DOCUMENT' }));
    const original = source.pages[0];
    const line = original.lines[0];
    expect(() => consolidatePdfSharedContexts({ ...source, pages: [
      { ...original, lines: [{ ...line, pieces: line.pieces.slice(1) }] },
    ] })).toThrow(expect.objectContaining({ code: 'INVALID_OWNERSHIP' }));
  });

  it('permite estratégia síncrona e registra retorno inválido sem transferir conteúdo', () => {
    const source = single('Prefácio 1 e 2', 'Corpo', 'Questão 1. Um', 'Questão 2. Dois');
    const recognize = vi.fn<SharedContextRecognizer>(context => context.text.startsWith('Prefácio')
      ? { kind: 'START', reference: { start: 9, end: 14 }, markerEnd: 14 }
      : { kind: 'NONE' });
    expect(consolidatePdfSharedContexts(source, { recognize }).contexts[0].association).toBe('CONFIRMED');
    expect(Object.isFrozen(recognize.mock.calls[0][0].owners)).toBe(true);
    for (const invalid of [
      (() => Promise.reject('inválido')) as unknown as SharedContextRecognizer,
      (() => ({ kind: 'START', reference: { start: 9, end: 100 }, markerEnd: 104 })) as SharedContextRecognizer,
    ]) {
      const result = consolidatePdfSharedContexts(source, { recognize: invalid });
      expect(result.contexts).toEqual([]);
      expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'INVALID_RECOGNIZER' }));
      assertCoverage(result);
    }
  });
});

describe('continuidade, periferia e limites', () => {
  const first = () => page(1, [block(1, 'p1', ['Texto para as questões 10 e 11.', 'Primeiro trecho'], { y: 0.74 })]);
  const middle = () => page(2, [block(2, 'p2', [
    'Continuação do contexto compartilhado: conteúdo intermediário',
    ...Array.from({ length: 31 }, (_, index) => 'Continuação textual ' + index),
  ], { height: 0.68 })]);
  const final = (number: number) => page(number, [block(number, 'final', [
    'Continuação do contexto compartilhado: trecho final 😀', 'Questão 10. Um', 'Questão 11. Dois',
  ])]);

  it('continua um contexto por três páginas usando evidência explícita em cada fronteira', () => {
    const source = upstream(first(), middle(), final(3));
    const result = consolidatePdfSharedContexts(source);
    expect(result.contextBoundaries.map(value => [value.decision, value.reason])).toEqual([
      ['CONTINUED', 'EXPLICIT_CONTEXT_CONTINUATION'],
      ['CONTINUED', 'EXPLICIT_CONTEXT_CONTINUATION'],
    ]);
    expect(result.contextBoundaries[0].source).toBe(source.boundaries[0]);
    expect(source.boundaries[0].evidence).toContain('NO_OPEN_QUESTION');
    expect(result.contexts[0].association).toBe('CONFIRMED');
    expect(owned(result, 1, 'CONTEXT_MARKER')).toEqual(['Continuação do contexto compartilhado:']);
    expect(owned(result, 2, 'CONTEXT_BODY')).toEqual([' trecho final 😀']);
    assertCoverage(result);
  });

  it('continua com mudança local de uma para duas colunas quando há evidência própria', () => {
    const changed = page(2, [
      block(2, 'right', ['Questão 10. Um', 'Questão 11. Dois'], { x: 0.60, width: 0.31, height: 0.10 }),
      block(2, 'left', ['Continuação do contexto compartilhado: novos dados', 'Última linha'],
        { x: 0.09, width: 0.35, height: 0.10 }),
    ]);
    expect(changed.source.source.kind).toBe('MULTIPLE_COLUMNS');
    const result = consolidatePdfSharedContexts(upstream(first(), changed));
    expect(result.contextBoundaries[0].decision).toBe('CONTINUED');
    expect(result.contexts[0].association).toBe('CONFIRMED');
    expect(owned(result, 1, 'CONTEXT_BODY')).toEqual([' novos dados', 'Última linha']);
    assertCoverage(result);
  });

  it('exige evidência de contexto mesmo quando a decisão herdada é CONTINUED', () => {
    const previous = page(1, [
      block(1, 'ended', ['Questão 01. Outra', 'Fim da prova.']),
      block(1, 'heading', ['Texto para as questões 10 e 11.', 'Primeiro trecho'], { y: 0.74 }),
    ]);
    const value = upstream(previous, page(2, [block(2, 'none', ['Texto comum', 'Questão 10. Um'])]));
    const inherited = { ...value, boundaries: [{
      ...value.boundaries[0], decision: 'CONTINUED' as const, question: value.questions[0].anchor,
    }] };
    const result = consolidatePdfSharedContexts(inherited);
    expect(result.contextBoundaries[0]).toMatchObject({ decision: 'AMBIGUOUS', reason: 'INSUFFICIENT_CONTEXT_EVIDENCE' });
    expect(result.contexts[0].association).toBe('AMBIGUOUS');
    expect(owned(result, 0, 'UNASSOCIATED')).toEqual([
      'Fim da prova.', 'Texto para as questões 10 e 11.', 'Primeiro trecho',
    ]);
    assertCoverage(result);
  });

  it('respeita lacuna, suspensão e geometria incompatível', () => {
    const missing = consolidatePdfSharedContexts(upstream(first(), final(3)));
    expect(missing.contextBoundaries[0]).toMatchObject({ decision: 'NOT_EVALUABLE', reason: 'UPSTREAM_INTERRUPTION' });
    const value = upstream(first(), final(2));
    const suspended = consolidatePdfSharedContexts({ ...value, boundaries: [
      { ...value.boundaries[0], suspension: 'SPATIAL_INTERRUPTION', evidence: ['SUSPENDED'] },
    ] });
    expect(suspended.contextBoundaries[0]).toMatchObject({ reason: 'UPSTREAM_INTERRUPTION' });
    const wide = page(2, [block(2, 'wide', ['Continuação do contexto compartilhado: novos dados'])], { width: 1200, height: 500 });
    expect(consolidatePdfSharedContexts(upstream(first(), wide)).contextBoundaries[0])
      .toMatchObject({ reason: 'INCOMPATIBLE_LAYOUT' });
  });

  it('mantém blocos sem ordem fora de um contexto e preserva a origem do diagnóstico', () => {
    const overlap = page(2, [
      block(2, 'a', ['Continuação do contexto compartilhado: dados'], { y: 0.12 }),
      block(2, 'b', ['Sobreposição independente'], { y: 0.12 }),
    ]);
    const result = consolidatePdfSharedContexts(upstream(first(), overlap));
    expect(result.contextBoundaries[0]).toMatchObject({ decision: 'NOT_EVALUABLE', reason: 'UPSTREAM_INTERRUPTION' });
    expect(result.pages[1].unresolved).toHaveLength(2);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'UNRESOLVED_READING_ORDER', count: 2 }));
    assertCoverage(result);
  });

  it('preserva candidatos e contabiliza diagnósticos omitidos em volume elevado', () => {
    const result = consolidatePdfSharedContexts(single(
      ...Array.from({ length: 530 }, () => 'Texto para as questões 40 a 10.'),
    ));
    expect(result.contexts).toHaveLength(530);
    expect(result.diagnostics).toHaveLength(500);
    expect(result.omittedDiagnosticCount).toBeGreaterThan(530);
    expect(owned(result, 0, 'UNASSOCIATED')).toHaveLength(530);
    assertCoverage(result);
  });

  it('indexa muitas associações por âncora sem copiar seus conteúdos', () => {
    const contexts = Array.from({ length: 70 }, (_, index) =>
      ['Texto para as questões 10 a 19.', 'Corpo compartilhado ' + index]).flat();
    const questions = Array.from({ length: 10 }, (_, index) => 'Questão ' + (index + 10) + '. Item');
    const result = consolidatePdfSharedContexts(single(...contexts, ...questions));
    expect(result.contexts.every(value => value.association === 'CONFIRMED')).toBe(true);
    expect([...result.contextsByQuestion.values()].reduce((count, value) => count + value.length, 0)).toBe(700);
    expect(owned(result, 0, 'CONTEXT_BODY')).toHaveLength(70);
    assertCoverage(result);
  });

  it('recusa volume agregado de páginas acima do limite', () => {
    const source = single('Questão 1. Um');
    expect(() => consolidatePdfSharedContexts({
      ...source, pages: new Array(1001), boundaries: new Array(1000),
    })).toThrow(expect.objectContaining({ code: 'LIMIT_EXCEEDED' }));
  });
});

describe('fluxo integral com PDFs sintéticos reais', () => {
  function line(x: number, y: number, value: string) {
    return `1 0 0 1 ${x} ${y} Tm (${value.replace(/[()\\]/g, '\\$&')}) Tj `;
  }
  function rows(values: string[], top = 710) {
    return values.map((value, index) => line(50, top - index * 18, value)).join('');
  }
  async function pdf(streams: string[], options?: SharedContextOptions) {
    const binary = buildPdfFromTextStreams(streams.map(stream => `BT /F1 12 Tf ${stream}ET`));
    const captured = await new PdfSpatialCapture().capture(binary);
    const source = upstream(...normalizePdfSpatialDocument(captured).pages.map(value =>
      reconstructPdfAlternatives(segmentPdfQuestions(reconstructPdfReadingOrder(reconstructPdfSpatialTextPage(value))))));
    return consolidatePdfSharedContexts(source, options);
  }

  it('relaciona um contexto a três questões com enunciados e opções independentes', async () => {
    const result = await pdf([rows([
      'Texto para as questoes 10 a 12.', 'Dados do experimento controlado.',
      'Questao 10. Qual a causa?', 'A) Calor', 'B) Luz',
      'Questao 11. Qual o valor?', 'A) Um', 'B) Dois',
      'Questao 12. Qual a forma?', 'A) Reta', 'B) Curva',
    ])]);
    expect(result.contexts[0].association).toBe('CONFIRMED');
    expect(result.contexts[0].targets.map(value => value.number)).toEqual([10, 11, 12]);
    expect(owned(result, 0, 'CONTEXT_BODY')).toEqual(['Dados do experimento controlado.']);
    expect(owned(result, 0, 'ALTERNATIVE_MARKER')).toEqual(['A)', 'B)', 'A)', 'B)', 'A)', 'B)']);
    assertCoverage(result);
  });

  it('continua contexto em outra página com elementos periféricos recorrentes', async () => {
    const header = line(50, 762, 'Caderno experimental');
    const footer = (number: number) => line(50, 22, 'Pagina ' + number);
    const result = await pdf([
      header + rows(['Texto para as questoes 10 e 11.', 'Medidas iniciais e suas condicoes.'], 145) + footer(1),
      header + rows([
        'Continuacao do contexto compartilhado: novas medidas.',
        'Resultados comparativos do ensaio.', 'Questao 10. Qual a causa?', 'Questao 11. Qual o efeito?', 'Fim da prova.',
      ]) + footer(2),
    ]);
    expect(result.contextBoundaries[0]).toMatchObject({ decision: 'CONTINUED', reason: 'EXPLICIT_CONTEXT_CONTINUATION' });
    expect(result.contexts[0].association).toBe('CONFIRMED');
    expect(owned(result, 0, 'PERIPHERAL')).toEqual(['Caderno experimental', 'Pagina 1']);
    expect(owned(result, 1, 'CONTEXT_BODY')).toEqual([' novas medidas.', 'Resultados comparativos do ensaio.']);
    assertCoverage(result);
  });

  it('preserva associações parciais entre múltiplos contextos, lacunas e numeração repetida', async () => {
    const result = await pdf([rows([
      'Texto para as questoes 10 e 12.', 'Corpo do primeiro contexto.',
      'Texto para as questoes 12 e 99.', 'Corpo do segundo contexto.',
      'Questao 10. Primeira ocorrencia', 'Questao 12. Segunda ocorrencia', 'Questao 10. Numero repetido',
    ])]);
    expect(result.contexts.map(value => [value.association, value.targets.map(target => target.status)])).toEqual([
      ['PARTIAL', ['AMBIGUOUS', 'RESOLVED']], ['PARTIAL', ['RESOLVED', 'NOT_FOUND']],
    ]);
    expect(result.contextsByQuestion.get(result.source.questions[1].anchor)).toHaveLength(2);
    expect(result.diagnostics.map(value => value.code)).toEqual(expect.arrayContaining([
      'QUESTION_NUMBER_GAP', 'QUESTION_NUMBER_OUT_OF_ORDER', 'QUESTION_NUMBER_REPEATED',
    ]));
    assertCoverage(result);
  });

  it('preserva referências incidentais e marcadores concorrentes sem atribuição indevida', async () => {
    const result = await pdf([rows([
      'Compare a redacao das questoes 10 e 11.',
      'Texto para as questoes 10 e 11.', 'Texto para as questoes 12 e 13.',
      'Material com propriedade incerta.', 'Questao 10. Leia a referencia as questoes 10 e 11.',
    ])]);
    expect(result.contexts.map(value => value.status)).toEqual(['CONFLICT', 'CONFLICT']);
    expect(owned(result, 0, 'UNASSOCIATED')).toContain('Compare a redacao das questoes 10 e 11.');
    expect(owned(result, 0, 'CONTEXT_BODY')).toEqual([]);
    assertCoverage(result);
  });
});
