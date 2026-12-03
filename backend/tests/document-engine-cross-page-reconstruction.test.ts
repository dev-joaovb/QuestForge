// @vitest-environment node

import { describe, expect, it, vi } from 'vitest';
import {
  consolidatePdfSharedContexts, CrossPageReconstructionError, reconstructPdfAlternatives, reconstructPdfCrossPageQuestions, segmentPdfQuestions,
  type AlternativeReconstructionPage, type CrossPageContinuityStrategy, type CrossPageInput, type CrossPageProvenance,
  type CrossPageReconstruction, type CrossPageTextPiece,
} from '../src/document-engine/segmentation/index.ts';
import {
  normalizePdfSpatialDocument, normalizePdfSpatialPage, PdfSpatialCapture, reconstructPdfReadingOrder,
  reconstructPdfSpatialTextPage, type NormalizedPdfSpatialPage, type NormalizedPdfTextItem, type ReconstructedPdfTextBlock,
  type ReconstructedPdfTextLine, type ReconstructedPdfTextPage, type RepresentedPdfTextItem,
  type PdfSpatialTextItem,
} from '../src/document-engine/spatial/index.ts';
import { MAX_PDF_SPATIAL_RECORDS } from '../src/document-engine/spatial/pdf-spatial-limits.ts';
import * as spatialStages from '../src/document-engine/spatial/index.ts';
import { verifyObjectiveSource } from '../src/document-engine/extractors/enem/enem-objective-source.ts';
import { observeDocument } from '../src/document-engine/validation/enem/pipeline.ts';
import { sha256, type CorpusDocument } from '../src/document-engine/validation/enem/reference.ts';
import { buildPdfFromTextStreams, buildRotatedCroppedPdf } from './helpers/pdf-test.helper.ts';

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

describe('proveniência da materialização de linhas na continuidade', () => {
  type Fragment = readonly [text: string, x: number, y: number, width: number, height?: number];
  const label: Fragment = ['A)', 50, 675, 15];
  const body = 'correto 𐐀 e\u0301 ﬁ ∑ H₂ x²';
  const question: Fragment = ['Questao 02. Outra.', 50, 620, 115];

  function spatialPage(fragments: readonly Fragment[], pageNumber = 1): ReconstructedPdfTextPage {
    const textItems = fragments.map<PdfSpatialTextItem>(([text, x, y, width, height = 10], sourceIndex) => ({
      text, sourceIndex, pageNumber, direction: 'ltr', hasEOL: false, fontName: 'F',
      width, height, transform: [10, 0, 0, 10, x, y], origin: [x, y],
    }));
    return reconstructPdfSpatialTextPage(normalizePdfSpatialPage({
      pageNumber, rotation: 0,
      userSpace: { unit: 'PDF_USER_UNIT', bounds: [0, 0, 600, 800], width: 600, height: 800, userUnit: 1 },
      viewport: { unit: 'PDFJS_VIEWPORT_UNIT', scale: 1, width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] },
      physicalDimensions: { unit: 'PDF_POINT', width: 600, height: 800 }, textItems,
      fontStyles: [{ fontName: 'F', fontFamily: 'Fixture', ascent: 0.8, descent: -0.2, vertical: false }],
    }));
  }

  function fixture(explicit: boolean, duplicates = 1, peripheral = false) {
    return spatialPage([
      ['Questao 01. Escolha.', 50, 700, 110],
      ...Array.from({ length: duplicates }, () => label),
      ...(explicit ? [[' ', 66, 675, 5, 0] as const] : []),
      [body, 72, 675, 140],
      ['B) Outra', 50, 650, 80],
      question,
      ...(peripheral ? [[' ', 490, 780, 5, 0] as const] : []),
    ]);
  }

  function alternatives(page: ReconstructedPdfTextPage): AlternativeReconstructionPage {
    return reconstructPdfAlternatives(segmentPdfQuestions(reconstructPdfReadingOrder(page)));
  }

  function replaceLine(
    page: ReconstructedPdfTextPage, line: ReconstructedPdfTextLine, replacement: ReconstructedPdfTextLine,
  ): ReconstructedPdfTextPage {
    return { ...page,
      lines: page.lines.map(value => value === line ? replacement : value),
      blocks: page.blocks.map(block => {
        if (!block.lines.includes(line)) return block;
        const lines = block.lines.map(value => value === line ? replacement : value);
        return { ...block, lines, text: lines.map(value => value.text).join('\n') };
      }),
    };
  }

  function checkOwnership(page: ReconstructedPdfTextPage) {
    const result = reconstructPdfCrossPageQuestions(input(alternatives(page)), undefined, undefined,
      new Map([[page.pageNumber, page.source.source]]));
    expect(owned(result, 0, 'ALTERNATIVE_MARKER')).toEqual(['A)', 'B)']);
    expect(owned(result, 0, 'ALTERNATIVE_BODY')).toContain(' ' + body);
    expect(result.questions.map(question => question.original.source.marker.originalNumber)).toEqual(['01', '02']);
    assertCoverage(result);
  }

  function reject(page: ReconstructedPdfTextPage, ...otherPages: AlternativeReconstructionPage[]) {
    expect(() => run(alternatives(page), ...otherPages)).toThrow(expect.objectContaining({ code: 'INVALID_PAGE' }));
  }

  it.each([1, 2, 3])('rejeita supressão de espaço inferido com %i operações na origem', duplicates => {
    const page = fixture(false, duplicates);
    expect(page.represented?.length ?? 0).toBe(duplicates - 1);
    checkOwnership(page);
    const line = page.lines.find(line => line.text === 'A) ' + body)!;
    expect(line.separators.map(separator => separator.kind)).toEqual(['INFERRED_SPACE']);
    for (const kind of ['INFERRED_SPACE', 'CONTIGUOUS'] as const) {
      const modified = replaceLine(page, line, {
        ...line, text: 'A)' + body, separators: [{ ...line.separators[0], kind, text: '' }],
      });
      reject(modified, alternatives(spatialPage([question], 2)));
      if (duplicates === 1) reject({ ...modified, represented: [] });
    }
    reject(replaceLine(page, line, {
      ...line, separators: [{ ...line.separators[0], kind: 'CONTIGUOUS' }],
    }));
  });

  it.each([1, 2])('rejeita reclassificação e perda de espaço explícito com %i operações na origem', duplicates => {
    const page = fixture(true, duplicates, true);
    const line = page.lines.find(line => line.text === 'A) ' + body)!;
    const [start, space, end] = line.items;
    expect(space.source.text).toBe(' ');
    expect(page.unassigned.map(entry => entry.reason)).toEqual(['UNATTACHED_WHITESPACE']);
    expect(page.unassigned.some(entry => entry.item === space)).toBe(false);
    checkOwnership(page);
    if (duplicates === 1) checkOwnership({ ...page, represented: [] });
    const adjacent = replaceLine(page, line, {
      ...line, text: 'A)' + body, items: [start, end],
      separators: [{ ...line.separators[1], kind: 'CONTIGUOUS' }],
    });
    reject(adjacent);
    reject({ ...adjacent, unassigned: [...adjacent.unassigned, { item: space, reason: 'UNATTACHED_WHITESPACE' }] });
    reject(replaceLine(page, line, { ...line, items: [start, { ...space }, end] }));
    reject(replaceLine(page, line, { ...line, items: [start, space, space, end] }));
    const foreign = spatialPage([[' ', 66, 675, 5, 0]], 2).unassigned[0].item;
    reject(replaceLine(page, line, { ...line, items: [start, foreign, end] }));
    reject(replaceLine(page, line, {
      ...line, items: [start, end, space], text: 'A)' + body + ' ',
      separators: [
        { beforeSourceIndex: end.source.sourceIndex, kind: 'CONTIGUOUS', text: '' },
        { beforeSourceIndex: space.source.sourceIndex, kind: 'EXPLICIT_WHITESPACE', text: '' },
      ],
    }));
  });

  it('preserva fragmentos contíguos e rejeita inserção coordenada de espaço', () => {
    const page = spatialPage([
      ['Questao 01. Escolha.', 50, 700, 110],
      ['con', 50, 675, 15], ['tiguo', 65, 675, 25],
    ]);
    const line = page.lines.find(line => line.text === 'contiguo')!;
    expect(line.separators[0]).toMatchObject({ kind: 'CONTIGUOUS', text: '' });
    expect(owned(run(alternatives(page)), 0, 'STEM')).toContain('contiguo');
    reject(replaceLine(page, line, {
      ...line, text: 'con tiguo', separators: [{ ...line.separators[0], kind: 'INFERRED_SPACE', text: ' ' }],
    }));
  });

  it('rejeita as duas adulterações da proveniência mesmo com outra página válida', () => {
    const first = spatialPage([
      ['Questao 01. Escolha.', 50, 700, 110], label, label, [' ', 65.5, 675, 1, 0],
      ['correto', 67, 675, 45], ['B) Outra', 50, 650, 80], question,
    ]);
    const second = spatialPage([question], 2);
    const provenance = new Map([[1, first.source.source], [2, second.source.source]]);
    const runModern = (value: ReconstructedPdfTextPage) => reconstructPdfCrossPageQuestions(
      input(alternatives(value), alternatives(second)), undefined, undefined, provenance,
    );
    expect(owned(runModern(first), 0, 'ALTERNATIVE_MARKER')).toEqual(['A)', 'B)']);
    expect(first.source.source.textItems).toHaveLength(7);
    const line = first.lines.find(line => line.text === 'A) correto')!;
    const [start, space, end] = line.items;
    const forged = replaceLine(first, line, {
      ...line, text: 'A)correto', items: [start, end],
      separators: [{ beforeSourceIndex: end.source.sourceIndex, kind: 'AMBIGUOUS', text: '' }],
    });
    const partial = { ...forged, source: {
      ...first.source, textItems: first.source.textItems.filter(item => item !== space),
    } };
    expect(partial.source.textItems).toHaveLength(6);
    expect(partial.represented).toBe(first.represented);
    expect(() => runModern(partial)).toThrow(expect.objectContaining({ code: 'INVALID_PAGE' }));

    const replacements = new Map(forged.lines.map(line => [line, { ...line, items: [], separators: [] }]));
    const empty = {
      ...forged, represented: [], unassigned: [],
      source: { ...first.source, textItems: [], source: { ...first.source.source, textItems: [] } },
      lines: [...replacements.values()],
      blocks: forged.blocks.map(block => ({ ...block, lines: block.lines.map(line => replacements.get(line)!) })),
    };
    expect(() => runModern(empty)).toThrow(expect.objectContaining({ code: 'INVALID_PAGE' }));
    expect(() => runModern({ ...first, source: { ...first.source, textItems: [] } }))
      .toThrow(expect.objectContaining({ code: 'INVALID_PAGE' }));
    expect(() => runModern({ ...first, source: { ...first.source, source: empty.source.source } }))
      .toThrow(expect.objectContaining({ code: 'INVALID_PAGE' }));
  });

  it('confere cobertura e identidade da captura independentemente da quantidade declarada', () => {
    const first = fixture(true, 2, true);
    const foreign = spatialPage([question], 2).source.textItems[0];
    const items = first.source.textItems;
    const page = first.source.source;
    const runModern = (value: ReconstructedPdfTextPage) => reconstructPdfCrossPageQuestions(
      input(alternatives(value)), undefined, undefined, new Map([[1, page]]),
    );
    expect(owned(runModern({ ...first, source: { ...first.source, textItems: [...items].reverse() } }),
      0, 'ALTERNATIVE_MARKER')).toEqual(['A)', 'B)']);
    const [space] = items.filter(item => item.source.text === ' ');
    const [alias] = first.represented!;
    const [peripheral] = first.unassigned;
    const word = first.lines.find(line => line.items.includes(space))!.items.at(-1)!;
    for (const removed of [space, alias.item, peripheral.item, word]) {
      const candidate = { ...first, source: { ...first.source, textItems: items.filter(item => item !== removed) } };
      expect(() => runModern(candidate)).toThrow(expect.objectContaining({ code: 'INVALID_PAGE' }));
    }
    expect(() => runModern({ ...first,
      source: { ...first.source, textItems: items.filter(item => item !== space && item !== word) },
    })).toThrow(expect.objectContaining({ code: 'INVALID_PAGE' }));
    const representative = alias.representative;
    for (const substitute of [alias.item, foreign, { ...representative, source: { ...representative.source } },
      { ...representative, source: { ...representative.source, sourceIndex: 30 } },
      { ...representative, fontStyle: { ...representative.fontStyle! } },
    ]) {
      const owner = first.lines.find(line => line.items.includes(representative))!;
      const modified = replaceLine(first, owner, {
        ...owner, items: owner.items.map(item => item === representative ? substitute : item),
      });
      expect(() => runModern({ ...modified, represented: [{ ...alias, representative: substitute }],
        source: { ...first.source, textItems: items.map(item => item === representative ? substitute : item) },
      })).toThrow(expect.objectContaining({ code: 'INVALID_PAGE' }));
    }
  });

  it('distingue captura vazia e página legada por política explícita em documento misto', () => {
    const empty = spatialPage([]);
    const legacy = next(1, 'Material avulso.');
    const nextPage = spatialPage([question], 2);
    const provenance: CrossPageProvenance = new Map([[1, empty.source.source], [2, nextPage.source.source]]);
    const make = (first: AlternativeReconstructionPage, expected: CrossPageProvenance) => reconstructPdfCrossPageQuestions(
      input(first, alternatives(nextPage)), undefined, undefined, expected,
    );
    expect(make(alternatives(empty), provenance).pages[0].lines).toEqual([]);
    expect(make(legacy, new Map([[1, null], [2, nextPage.source.source]])).pages[0].lines).toHaveLength(1);
    const lineage = legacy.source.source.source;
    const falseEmpty = { ...lineage, source: empty.source };
    expect(() => make(alternatives(falseEmpty), provenance)).toThrow(expect.objectContaining({ code: 'INVALID_PAGE' }));
    expect(() => make(alternatives(empty), new Map([[1, null], [3, nextPage.source.source]])))
      .toThrow(expect.objectContaining({ code: 'INVALID_PAGE' }));
    expect(() => make(alternatives(spatialPage([question])), new Map([[1, null], [2, nextPage.source.source]])))
      .toThrow(expect.objectContaining({ code: 'INVALID_PAGE' }));
  });

  it('mantém a captura confiável durante a revalidação do extrator', () => {
    const page = fixture(true, 2);
    const provenance = new Map([[1, page.source.source]]);
    const cross = reconstructPdfCrossPageQuestions(input(alternatives(page)), undefined, undefined, provenance);
    const consolidated = consolidatePdfSharedContexts(cross);
    expect(() => verifyObjectiveSource(consolidated, {})).not.toThrow();
    // A política foi copiada no ingresso. Alterar o mapa do chamador e a página
    // declarada não pode trocar a origem usada na revalidação.
    const replacement = { ...page.source.source };
    provenance.set(1, replacement);
    Object.assign(page.source, { source: replacement });
    expect(() => verifyObjectiveSource(consolidated, {})).toThrow(expect.objectContaining({ code: 'INVALID_PAGE' }));
  });

  it('rejeita deslocamento coordenado do espaço antes da reconstrução, inclusive na revalidação ENEM', () => {
    const first = spatialPage([
      ['Questao 01. Escolha.', 50, 700, 110], label, label, [' ', 65.5, 675, 1, 0],
      ['correto', 67, 675, 45], ['B) Outra', 50, 650, 80], question,
    ]);
    const nextPage = spatialPage([question], 2);
    const capture = first.source.source;
    const provenance = new Map([[1, capture], [2, nextPage.source.source]]);
    const strict = (page: ReconstructedPdfTextPage) => reconstructPdfCrossPageQuestions(
      input(alternatives(page), alternatives(nextPage)), undefined, undefined, provenance,
    );
    const valid = strict(first);
    expect(owned(valid, 0, 'ALTERNATIVE_MARKER')).toEqual(['A)', 'B)']);
    const [space] = first.source.textItems.filter(item => item.source.text === ' ');
    expect(space.source.sourceIndex).toBe(3);
    expect(space.position.x).toBeCloseTo(65.5 / 600);
    const shift = ({ x, y }: typeof space.position) => ({ x: x + 0.6, y });
    const changed = { ...space, position: shift(space.position),
      baseline: { start: shift(space.baseline!.start), end: shift(space.baseline!.end) } };
    const altered = reconstructPdfSpatialTextPage({ ...first.source,
      textItems: first.source.textItems.map(item => item === space ? changed : item),
    });
    expect(altered.lines.some(line => line.text === 'A)correto')).toBe(true);
    expect(altered.unassigned).toEqual([{ item: changed, reason: 'UNATTACHED_WHITESPACE' }]);
    expect(altered.represented).toEqual(first.represented);
    expect(altered.source.source).toBe(capture);
    expect(() => strict(altered)).toThrow(expect.objectContaining({ code: 'INVALID_PAGE' }));

    const consolidated = consolidatePdfSharedContexts(valid);
    expect(() => verifyObjectiveSource(consolidated, {})).not.toThrow();
    // Simula uma projeção recebida inconsistente, conservando a identidade capturada.
    Object.assign(space, { position: changed.position, baseline: changed.baseline });
    expect(() => verifyObjectiveSource(consolidated, {})).toThrow(expect.objectContaining({ code: 'INVALID_PAGE' }));
  });

  function checkProjection(page: ReconstructedPdfTextPage, alterations: Partial<NormalizedPdfSpatialPage>[]) {
    const captured = page.source.source;
    const original = alternatives(page);
    const segmentation = original.source;
    const reading = segmentation.source;
    const provenance = new Map([[page.pageNumber, captured]]);
    const assess = (source: NormalizedPdfSpatialPage) => reconstructPdfCrossPageQuestions(input({
      ...original, source: { ...segmentation, source: { ...reading, source: { ...page, source } } },
    }), undefined, undefined, provenance);
    expect(() => assess(page.source)).not.toThrow();
    for (const replacement of alterations) {
      expect(() => assess({ ...page.source, ...replacement })).toThrow(expect.objectContaining({ code: 'INVALID_PAGE' }));
    }
  }

  it('confere ambas as matrizes, as dimensões e a rotação derivadas da página', () => {
    const page = fixture(true, 2);
    const { geometry, pdfUserToNormalizedTransform: user } = page.source;
    const physical = geometry.sourceToNormalizedTransform;
    checkProjection(page, [
      { geometry: { ...geometry, rotation: 90 } },
      { geometry: { ...geometry, originalDimensions: { ...geometry.originalDimensions, width: 601 } } },
      { geometry: { ...geometry, orientedDimensions: { ...geometry.orientedDimensions, height: 801 } } },
      { geometry: { ...geometry, orientedDimensions: { ...geometry.orientedDimensions, unit: 'PIXEL' } } },
      { geometry: { ...geometry, sourceToNormalizedTransform: [physical[0], physical[1], physical[2], physical[3], 0.1, physical[5]] } },
      { pdfUserToNormalizedTransform: [user[0], user[1], user[2], user[3], 0.1, user[5]] },
    ]);
  });

  it('confere geometria, orientação e caixas de representantes, ocorrências representadas e itens não atribuídos', () => {
    const page = fixture(true, 2, true);
    const [relation] = page.represented!;
    const representative = relation.representative;
    const bounds = representative.bounds;
    if (bounds.kind !== 'APPROXIMATE') throw new Error('A fixture exige geometria aproximada.');
    const visible = bounds.visibleBounds!;
    const [outside] = page.unassigned;
    const alterations: readonly [NormalizedPdfTextItem, Partial<NormalizedPdfTextItem>][] = [
      [representative, { position: { ...representative.position, y: representative.position.y + 0.1 } }],
      [representative, { baseline: null }],
      [representative, { orientation: { viewportAngle: 0.001 } }],
      [representative, { orientation: null }],
      [representative, { bounds: { ...bounds, visibleBounds: null } }],
      [representative, { bounds: { ...bounds, visibleBounds: { ...visible, width: visible.width + 0.001 } } }],
      [representative, { bounds: { ...bounds, unclippedBounds: { ...bounds.unclippedBounds, minX: 0 } } }],
      [representative, { bounds: { ...bounds, vertices: [bounds.vertices[1], bounds.vertices[1], bounds.vertices[2], bounds.vertices[3]] } }],
      [representative, { bounds: { ...bounds, visibility: 'PARTIAL' } }],
      [representative, { bounds: { ...bounds, withinBoundaryTolerance: true } }],
      [representative, { bounds: { kind: 'DEGENERATE' } }],
      [relation.item, { baseline: { ...relation.item.baseline!, end: { x: 0.5, y: 0.5 } } }],
      [outside.item, { bounds }],
    ];
    // Mantém os mesmos objetos nos blocos e nas populações, para que a rejeição
    // venha da projeção divergente e não da substituição de referências.
    for (const [item, projection] of alterations) {
      const before = { ...item };
      try {
        Object.assign(item, projection);
        const provenance = new Map([[1, page.source.source]]);
        expect(() => reconstructPdfCrossPageQuestions(input(alternatives(page)), undefined, undefined, provenance))
          .toThrow(expect.objectContaining({ code: 'INVALID_PAGE' }));
      } finally {
        Object.assign(item, before);
      }
    }
    checkOwnership(page);
  });

  it('preserva ausência legítima de geometria e confere seu motivo', () => {
    const ordinary = spatialPage([question]);
    const capture = { ...ordinary.source.source, fontStyles: [] };
    const source = normalizePdfSpatialPage(capture);
    const actual = reconstructPdfSpatialTextPage(source);
    const item = source.textItems[0];
    expect(item.bounds).toEqual({ kind: 'UNAVAILABLE', reason: 'FONT_METRICS' });
    const provenance = new Map([[1, capture]]);
    const assess = () => reconstructPdfCrossPageQuestions(input(alternatives(actual)), undefined, undefined, provenance);
    expect(assess().pages).toHaveLength(1);
    Object.assign(item, { bounds: { kind: 'UNAVAILABLE', reason: 'VERTICAL_METRICS' } });
    expect(assess).toThrow(expect.objectContaining({ code: 'INVALID_PAGE' }));

    const [raw] = capture.textItems;
    const unpositioned = { ...capture, textItems: [{
      ...raw, width: 0, height: 0, transform: [0, 0, 0, 0, ...raw.origin] as const,
    }] };
    const degenerate = normalizePdfSpatialPage(unpositioned);
    const result = reconstructPdfSpatialTextPage(degenerate);
    const [original] = degenerate.textItems;
    const unpositionedIngress = () => reconstructPdfCrossPageQuestions(
      input(alternatives(result)), undefined, undefined, new Map([[1, unpositioned]]),
    );
    expect(original).toMatchObject({ baseline: null, orientation: null, bounds: { kind: 'DEGENERATE' } });
    expect(unpositionedIngress().pages[0].unassigned[0].item).toBe(original);
    for (const invented of [
      { baseline: { start: original.position, end: { ...original.position, x: original.position.x + 0.1 } } },
      { orientation: { viewportAngle: 0 } },
    ]) {
      try {
        Object.assign(original, invented);
        expect(unpositionedIngress).toThrow(expect.objectContaining({ code: 'INVALID_PAGE' }));
      } finally {
        Object.assign(original, { baseline: null, orientation: null });
      }
    }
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
  async function capturedInput(pages: string[]) {
    const buffer = buildPdfFromTextStreams(pages.map(stream => `BT /F1 12 Tf ${stream}ET`));
    const capture = await new PdfSpatialCapture().capture(buffer);
    const provenance = new Map(capture.pages.map(page => [page.pageNumber, page]));
    const alternatives = normalizePdfSpatialDocument(capture).pages.map(page =>
      reconstructPdfAlternatives(segmentPdfQuestions(reconstructPdfReadingOrder(reconstructPdfSpatialTextPage(page)))));
    return { alternatives, provenance };
  }
  async function pdfPages(pages: string[]) {
    return (await capturedInput(pages)).alternatives;
  }
  async function pdf(pages: string[]) {
    const { alternatives, provenance } = await capturedInput(pages);
    return reconstructPdfCrossPageQuestions(input(...alternatives), undefined, undefined, provenance);
  }

  function withSpatial(alternatives: AlternativeReconstructionPage, spatial: ReconstructedPdfTextPage): AlternativeReconstructionPage {
    const segmentation = alternatives.source;
    return { ...alternatives, source: {
      ...segmentation, source: { ...segmentation.source, source: spatial }, upstreamUnassigned: spatial.unassigned,
    } };
  }

  it('conserva lacunas do conteúdo marcado e aceita captura genuinamente vazia pelo ingresso estrito', async () => {
    const marker = line(50, 700, 'Questao 01. Assinale.');
    const a = line(50, 680, 'A) Correto');
    const { alternatives, provenance } = await capturedInput(['/Span BMC ' + marker + 'EMC /Span BMC ' + a + 'EMC', '']);
    const captured = provenance.get(1)!.textItems;
    const indices = captured.filter(item => item.text.trim()).map(item => item.sourceIndex);
    expect(indices).toHaveLength(2);
    expect(indices[1] - indices[0]).toBeGreaterThan(1);
    const result = reconstructPdfCrossPageQuestions(input(...alternatives), undefined, undefined, provenance);
    expect(result.pages[0].source.source.source.source.source.textItems.map(item => item.source)).toEqual(captured);
    expect(result.pages[0].source.source.source.source.lines.map(value => value.text)).toContain('A) Correto');
    expect(result.pages[1].lines).toEqual([]);
  });

  it('aceita a projeção real com rotação, recorte e UserUnit e rejeita uma divergência geométrica', async () => {
    const capture = await new PdfSpatialCapture().capture(buildRotatedCroppedPdf());
    const provenance = new Map(capture.pages.map(page => [page.pageNumber, page]));
    const [normalized] = normalizePdfSpatialDocument(capture).pages;
    const reconstructed = reconstructPdfSpatialTextPage(normalized);
    const alternatives = reconstructPdfAlternatives(segmentPdfQuestions(reconstructPdfReadingOrder(reconstructed)));
    const strict = () => reconstructPdfCrossPageQuestions(input(alternatives), undefined, undefined, provenance);
    expect(normalized.geometry.rotation).toBe(90);
    expect(capture.pages[0].userSpace.userUnit).toBe(2);
    expect(reconstructed.lines[0].text).toBe('Texto digital');
    expect(strict().pages).toHaveLength(1);
    const [item] = normalized.textItems;
    Object.assign(item, { position: { x: item.position.x, y: item.position.y + 0.01 } });
    expect(strict).toThrow(expect.objectContaining({ code: 'INVALID_PAGE' }));
  });

  it('o executor que abriu a captura rejeita uma saída espacial que se declara legada', async () => {
    const bytes = buildPdfFromTextStreams(['BT /F1 12 Tf ' +
      line(50, 700, 'Questao 01. Assinale.') + line(50, 686, 'A) Correto') + 'ET']);
    const doc: CorpusDocument = {
      id: 'fixture-ingresso', group: 'fixture', year: 2020, acquired: '2020-01-01', partition: 'development',
      source: 'https://example.invalid/fixture', url: 'https://example.invalid/fixture',
      day: null, booklet: null, color: null, modality: null,
      pages: 1, bytes: bytes.length, sha256: sha256(bytes), features: [], limitations: [],
    };
    await expect(observeDocument(doc, bytes)).resolves.toBeDefined();
    const build = spatialStages.reconstructPdfSpatialTextPage;
    const spy = vi.spyOn(spatialStages, 'reconstructPdfSpatialTextPage').mockImplementationOnce(source => {
      const reconstructed = build(source);
      const lines = new Map(reconstructed.lines.map(line => [line, { ...line, items: [], separators: [] }]));
      return { ...reconstructed, source: { ...source, textItems: [], source: { ...source.source, textItems: [] } },
        represented: [], unassigned: [], lines: [...lines.values()],
        blocks: reconstructed.blocks.map(block => ({ ...block, lines: block.lines.map(line => lines.get(line)!) })),
      };
    });
    try {
      await expect(observeDocument(doc, bytes)).rejects.toMatchObject({ stage: 'continuity', code: 'INVALID_PAGE' });
      expect(spy).toHaveBeenCalledOnce();
    } finally {
      spy.mockRestore();
    }
  });

  it('aceita a extensão ausente ou vazia e reconcilia várias ocorrências na fronteira com alternativas', async () => {
    const marker = line(50, 130, 'Questao 01. Compare o efeito de');
    const nextPage = line(50, 700, 'um reagente no experimento.') + line(50, 681, 'A) Aumenta') + line(50, 662, 'B) Diminui');
    const [first] = await pdfPages([marker]);
    const plain = first.source.source.source;
    expect(plain).not.toHaveProperty('represented');
    expect(run(withSpatial(first, { ...plain, represented: [] })).questions.map(q => q.anchor))
      .toEqual(run(first).questions.map(q => q.anchor));

    const [repeated, next] = await pdfPages([marker.repeat(3), nextPage]);
    const spatial = repeated.source.source.source;
    const originals = spatial.source.textItems;
    const [representative, ...copies] = originals;
    expect(originals).toHaveLength(3);
    expect(spatial.lines[0].items).toEqual([representative]);
    expect(spatial.represented).toEqual(copies.map(item => ({ item, representative })));
    expect(spatial.unassigned).toEqual([]);
    const permuted = { ...spatial, represented: [...spatial.represented!].reverse(),
      source: { ...spatial.source, textItems: [...originals].reverse() } };
    const result = run(withSpatial(repeated, permuted), next);
    expect(result.boundaries[0].decision).toBe('CONTINUED');
    expect(result.questions[0].anchor).toEqual(run(first).questions[0].anchor);
    expect(owned(result, 1, 'ALTERNATIVE_MARKER')).toEqual(['A)', 'B)']);
    assertCoverage(result);
  });

  it('rejeita omissão, autorreferência, duplicidade, cadeia, ciclo e identidades incompatíveis', async () => {
    const marker = line(50, 130, 'Questao 01. Compare o efeito de');
    const [first, second] = await pdfPages([marker.repeat(3), marker]);
    const spatial = first.source.source.source;
    const relations = spatial.represented!;
    const [a, b] = relations;
    const representative = a.representative;
    const fromAnotherPage = second.source.source.source.source.textItems[0];
    const ghost = { ...representative, source: { ...representative.source, sourceIndex: 90 } };
    const alternatives: (readonly RepresentedPdfTextItem[] | undefined)[] = [
      undefined, [], [a], [a, a], [a, { ...a, representative: b.item }],
      [{ ...a, representative: a.item }, b], [{ ...a, representative: b.item }, b],
      [{ ...a, representative: b.item }, { ...b, representative: a.item }],
      [{ ...a, representative: { ...representative } }, b],
      [{ ...a, representative: ghost }, b], [{ ...a, representative: fromAnotherPage }, b],
      [{ ...a, item: { ...a.item } }, b], [{ ...a, item: representative }, b],
    ];
    for (const represented of alternatives) {
      expect(() => run(withSpatial(first, { ...spatial, represented }), second))
        .toThrow(expect.objectContaining({ code: 'INVALID_PAGE' }));
    }
    expect(() => run(withSpatial(first, { ...spatial, unassigned: [{ item: a.item, reason: 'DEGENERATE_GEOMETRY' }] })))
      .toThrow(expect.objectContaining({ code: 'INVALID_PAGE' }));
    expect(() => run(withSpatial(first, {
      ...spatial, unassigned: [{ item: a.item, reason: 'DEGENERATE_GEOMETRY' }],
      represented: [{ ...b, representative: a.item }],
    }))).toThrow(expect.objectContaining({ code: 'INVALID_PAGE' }));
    expect(() => run(withSpatial(first, { ...spatial, represented: new Array(MAX_PDF_SPATIAL_RECORDS + 1).fill(a) })))
      .toThrow(expect.objectContaining({ code: 'LIMIT_EXCEEDED' }));
  });

  it('rejeita relações forjadas mesmo com identidade de objeto na origem e partição reconciliada', async () => {
    const marker = line(50, 130, 'Questao 01. Compare o efeito de');
    const [first] = await pdfPages([marker.repeat(2)]);
    const spatial = first.source.source.source;
    const [relation] = spatial.represented!;
    const item = relation.item;
    const source = item.source;
    const invalid: NormalizedPdfTextItem[] = [
      { ...item, source: { ...source, text: 'Conteudo legitimo diferente' } },
      { ...item, source: { ...source, text: ' ', height: 0 } },
      { ...item, source: { ...source, hasEOL: true } },
      { ...item, source: { ...source, direction: 'rtl' } },
      { ...item, source: { ...source, fontName: 'outra' } },
      { ...item, source: { ...source, transform: [12, 0, 0, 12, 51, 130] } },
      { ...item, source: { ...source, sourceIndex: relation.representative.source.sourceIndex } },
      { ...item, position: { ...item.position, x: item.position.x + 0.001 } },
      { ...item, position: { x: Infinity, y: 0 } },
    ];
    for (const replacement of invalid) {
      const original = spatial.source;
      const altered = {
        ...spatial, represented: [{ ...relation, item: replacement }], source: {
          ...original, textItems: [relation.representative, replacement],
          source: { ...original.source, textItems: [relation.representative.source, replacement.source] },
        },
      };
      expect(() => run(withSpatial(first, altered))).toThrow(expect.objectContaining({ code: 'INVALID_PAGE' }));
    }
    const swappedRaw = { ...spatial.source, source: { ...spatial.source.source,
      textItems: [...spatial.source.source.textItems].reverse() } };
    expect(() => run(withSpatial(first, { ...spatial, source: swappedRaw })))
      .toThrow(expect.objectContaining({ code: 'INVALID_PAGE' }));
    const missingCapturedFont = { ...spatial.source, source: { ...spatial.source.source, fontStyles: [] } };
    expect(() => run(withSpatial(first, { ...spatial, source: missingCapturedFont })))
      .toThrow(expect.objectContaining({ code: 'INVALID_PAGE' }));
  });

  it('exige que o texto lógico da linha materialize o conteúdo do representante', async () => {
    const marker = line(50, 130, 'Questao 01. Compare o efeito de');
    const [first] = await pdfPages([marker.repeat(2)]);
    const spatial = first.source.source.source;
    const changed = { ...spatial.lines[0], text: 'Questao 01. Texto diferente.' };
    const forged = { ...spatial, lines: [changed], blocks: [{ ...spatial.blocks[0], lines: [changed], text: changed.text }] };
    const alternatives = reconstructPdfAlternatives(segmentPdfQuestions(reconstructPdfReadingOrder(forged)));
    expect(() => run(alternatives)).toThrow(expect.objectContaining({ code: 'INVALID_PAGE' }));
  });

  it('preserva a suspensão diante de um conflito legítimo próximo a uma coincidência', async () => {
    const marker = line(50, 130, 'Questao 01. Compare o efeito de');
    const text = line(50, 700, 'um reagente no experimento.');
    const result = await pdf([marker.repeat(2), text + line(50, 700, 'Um conteudo incompatível') +
      line(50, 680, 'Questao 02. Independente')]);
    expect(result.pages[0].source.source.source.source.represented).toHaveLength(1);
    expect(result.boundaries[0].decision).toBe('NOT_EVALUABLE');
    expect(result.questions[0].extensions).toEqual([]);
    expect(result.pages[1].unresolved.length).toBeGreaterThan(0);
    assertCoverage(result);
  });

  it('conserva o contexto compartilhado e seus alvos no documento com consolidação', async () => {
    const context = line(50, 700, 'Texto para as questoes 01 e 02.') +
      line(50, 682, 'Corpo explicito do texto compartilhado.');
    const marker = line(50, 130, 'Questao 03. Outra pergunta.');
    const result = await pdf([
      context + line(50, 664, 'Questao 01. Primeira.') + line(50, 646, 'Questao 02. Segunda.'),
      marker.repeat(2),
    ]);
    const consolidation = consolidatePdfSharedContexts(result);
    expect(consolidation.contexts).toHaveLength(1);
    expect(consolidation.contexts[0].targets.map(target => target.status)).toEqual(['RESOLVED', 'RESOLVED']);
    expect(result.pages[1].source.source.source.source.represented).toHaveLength(1);
    assertCoverage(result);
  });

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
