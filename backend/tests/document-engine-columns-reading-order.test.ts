// @vitest-environment node

import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import {
  adaptPdfReadingLayout,
  normalizePdfSpatialDocument,
  normalizePdfSpatialPage,
  PdfReadingLayoutError,
  PdfSpatialCapture,
  reconstructPdfReadingOrder,
  reconstructPdfSpatialTextPage,
  type NormalizedPdfTextItem,
  type PdfReadingLayoutInput,
  type PdfReadingPage,
  type ReconstructedPdfTextBlock,
  type ReconstructedPdfTextGeometry,
  type ReconstructedPdfTextPage,
} from '../src/document-engine/spatial/index.ts';
import { validateDocumentLayout } from '../src/document-engine/validators/index.ts';
import { inspectSegmentationOrder } from '../src/document-engine/segmentation/question-segmentation-input.ts';
import { buildPdfFromTextStreams } from './helpers/pdf-test.helper.ts';

function box(x: number, y: number, width: number, height: number): ReconstructedPdfTextGeometry {
  return {
    availability: 'COMPLETE',
    originalBounds: { minX: x, minY: y, maxX: x + width, maxY: y + height },
    visibleBounds: { x, y, width, height },
  };
}

function block(
  id: string, x: number, y: number, width: number, height: number,
  options: { lines?: number; pageNumber?: number; direction?: 'ltr' | 'rtl'; angle?: number; text?: string } = {},
): ReconstructedPdfTextBlock {
  const { lines = 2, pageNumber = 1, direction = 'ltr', angle = 0, text = id } = options;
  return {
    id, pageNumber, text, viewportAngle: angle, direction, geometry: box(x, y, width, height),
    lines: Array.from({ length: lines }, (_, index) => ({
      id: `${id}-${index}`, pageNumber, direction, viewportAngle: angle, text, items: [], separators: [],
      geometry: box(x, y + index * height / lines, width, height / lines),
    })),
  };
}

function page(
  blocks: readonly ReconstructedPdfTextBlock[],
  { width = 600, height = 800, pageNumber = 1 } = {},
  unassigned: ReconstructedPdfTextPage['unassigned'] = [],
): ReconstructedPdfTextPage {
  const source = normalizePdfSpatialPage({
    pageNumber, rotation: 0,
    userSpace: { unit: 'PDF_USER_UNIT', bounds: [0, 0, width, height], width, height, userUnit: 1 },
    viewport: { unit: 'PDFJS_VIEWPORT_UNIT', scale: 1, width, height, transform: [1, 0, 0, -1, 0, height] },
    physicalDimensions: { unit: 'PDF_POINT', width, height }, textItems: [], fontStyles: [],
  });
  return {
    source, pageNumber, lines: blocks.flatMap(value => value.lines), blocks, unassigned,
    diagnostics: unassigned.length > 0 ? [{ code: unassigned[0].reason, sourceIndex: 0 }] : [],
    omittedDiagnosticCount: 0,
  };
}

function ids(result: PdfReadingPage): string[] {
  return result.readingOrder.map(entry => entry.block.id);
}

function assertAccounting(result: PdfReadingPage) {
  const all = [...result.readingOrder, ...result.unresolved].map(entry => entry.block);
  expect(all).toHaveLength(result.source.blocks.length);
  expect(new Set(all)).toEqual(new Set(result.source.blocks));
}

function twoColumns() {
  return [
    block('right-bottom', 0.62, 0.34, 0.31, 0.08),
    block('left-bottom', 0.08, 0.31, 0.26, 0.09),
    block('right-top', 0.60, 0.14, 0.29, 0.10),
    block('left-top', 0.10, 0.11, 0.30, 0.12),
  ];
}

function adaptation(pages: PdfReadingPage[], overrides: Partial<PdfReadingLayoutInput> = {}) {
  return adaptPdfReadingLayout({
    sourceDocumentId: 'fixture-local',
    checksumSha256: createHash('sha256').update('fixture-local').digest('hex'),
    pages: pages.map(reading => ({ reading, requiresOcr: false })),
    ...overrides,
  });
}

describe('distribuição espacial e persistência das separações', () => {
  it('reconhece coluna única com recuos e espaçamento vertical interno', () => {
    const result = reconstructPdfReadingOrder(page([
      block('c', 0.12, 0.39, 0.56, 0.08),
      block('a', 0.10, 0.11, 0.67, 0.09),
      block('b', 0.27, 0.23, 0.49, 0.09),
    ]));
    expect(result.kind).toBe('SINGLE_COLUMN');
    expect(result.columnCount).toBe(1);
    expect(ids(result)).toEqual(['a', 'b', 'c']);
    expect(result.readingOrder.every(entry => entry.columnIndex === 0 && entry.evidence === 'GEOMETRIC')).toBe(true);
  });

  it('lê duas colunas inteiras com larguras, alturas e inícios desalinhados', () => {
    const result = reconstructPdfReadingOrder(page(twoColumns()));
    expect(result.kind).toBe('MULTIPLE_COLUMNS');
    expect(result.columnCount).toBe(2);
    expect(ids(result)).toEqual(['left-top', 'left-bottom', 'right-top', 'right-bottom']);
    expect(result.readingOrder.map(entry => entry.columnIndex)).toEqual([0, 0, 1, 1]);
    expect(result.readingOrder.every(entry => entry.evidence === 'HEURISTIC')).toBe(true);
    assertAccounting(result);
  });

  it.each([{ width: 320, height: 950 }, { width: 1000, height: 410 }])(
    'reconhece três colunas assimétricas em páginas com proporções distintas',
    (dimensions) => {
      const result = reconstructPdfReadingOrder(page([
        block('c', 0.81, 0.15, 0.14, 0.25),
        block('a', 0.08, 0.09, 0.22, 0.34),
        block('b', 0.42, 0.12, 0.24, 0.29),
      ], dimensions));
      expect(result.columnCount).toBe(3);
      expect(ids(result)).toEqual(['a', 'b', 'c']);
    },
  );

  it('reconhece uma separação repetida mesmo com uma única linha por pista em cada tira', () => {
    const result = reconstructPdfReadingOrder(page([
      block('R2', 0.55, 0.21, 0.3, 0.025, { lines: 1 }),
      block('L1', 0.07, 0.18, 0.33, 0.025, { lines: 1 }),
      block('R1', 0.54, 0.18, 0.32, 0.025, { lines: 1 }),
      block('L2', 0.08, 0.21, 0.3, 0.025, { lines: 1 }),
    ]));
    expect(ids(result)).toEqual(['L1', 'L2', 'R1', 'R2']);
    expect(result.bands).toHaveLength(1);
    expect(result.columnCount).toBe(2);
  });

  it('não confirma colunas por um vão isolado entre dois rótulos', () => {
    const result = reconstructPdfReadingOrder(page([
      block('b', 0.65, 0.20, 0.15, 0.04, { lines: 1 }),
      block('a', 0.11, 0.20, 0.24, 0.04, { lines: 1 }),
    ]));
    expect(result.kind).toBe('AMBIGUOUS');
    expect(result.readingOrder).toEqual([]);
    expect(result.unresolved.map(entry => [entry.block.id, entry.reason])).toEqual([
      ['a', 'INSUFFICIENT_COLUMN_EVIDENCE'], ['b', 'INSUFFICIENT_COLUMN_EVIDENCE'],
    ]);
    assertAccounting(result);
  });

  it('mantém incerto um espaço pequeno entre fragmentos lado a lado', () => {
    const result = reconstructPdfReadingOrder(page([
      block('a', 0.08, 0.1, 0.25, 0.06),
      block('b', 0.338, 0.1, 0.25, 0.06),
    ]));
    expect(result.columnCount).toBeNull();
    expect(result.unresolved.map(entry => entry.reason)).toEqual(['UNCLEAR_ALIGNMENT', 'UNCLEAR_ALIGNMENT']);
  });

  it('marca pistas escalonadas e próximas sem coexistência vertical como ambíguas', () => {
    const result = reconstructPdfReadingOrder(page([
      block('a', 0.08, 0.1, 0.25, 0.06),
      block('b', 0.58, 0.17, 0.25, 0.06),
    ]));
    expect(result.readingOrder).toEqual([]);
    expect(result.unresolved.map(entry => entry.reason)).toEqual(['UNCLEAR_ALIGNMENT', 'UNCLEAR_ALIGNMENT']);
  });
});

describe('faixas locais e ordem de leitura', () => {
  it('preserva faixas largas acima, entre e abaixo de regiões com quantidades distintas de colunas', () => {
    const result = reconstructPdfReadingOrder(page([
      block('bottom', 0.10, 0.90, 0.80, 0.025),
      block('right', 0.64, 0.18, 0.26, 0.17),
      block('top', 0.14, 0.07, 0.72, 0.03),
      block('bridge', 0.08, 0.46, 0.84, 0.04),
      block('left', 0.08, 0.2, 0.34, 0.19),
      block('c3', 0.73, 0.63, 0.19, 0.15),
      block('c1', 0.08, 0.62, 0.18, 0.15),
      block('c2', 0.39, 0.63, 0.21, 0.13),
    ]));
    expect(result.kind).toBe('MIXED');
    expect(result.columnCount).toBeNull();
    expect(result.bands.map(band => [band.kind, band.columns.length])).toEqual([
      ['SPANNING', 0], ['MULTIPLE_COLUMNS', 2], ['SPANNING', 0], ['MULTIPLE_COLUMNS', 3], ['SPANNING', 0],
    ]);
    expect(ids(result)).toEqual(['top', 'left', 'right', 'bridge', 'c1', 'c2', 'c3', 'bottom']);
    expect(result.readingOrder.map(entry => entry.columnIndex)).toEqual([null, 0, 1, null, 0, 1, 2, null]);
    assertAccounting(result);
  });

  it('preserva uma faixa inicial de coluna única antes de duas colunas', () => {
    const result = reconstructPdfReadingOrder(page([
      block('intro', 0.12, 0.03, 0.16, 0.04),
      ...twoColumns(),
    ]));
    expect(result.kind).toBe('MIXED');
    expect(result.bands.map(band => band.kind)).toEqual(['SINGLE_COLUMN', 'MULTIPLE_COLUMNS']);
    expect(ids(result)[0]).toBe('intro');
    expect(result.columnCount).toBeNull();
  });

  it.each([
    ['centralizado', 0.45, 0.1],
    ['cruzamento parcial', 0.33, 0.17],
  ])('sinaliza bloco %s próximo ao vão sem forçar associação', (name, x, width) => {
    const result = reconstructPdfReadingOrder(page([
      block(name, x, 0.04, width, 0.025),
      ...twoColumns(),
    ]));
    expect(result.unresolved[0]).toMatchObject({ block: { id: name }, reason: 'GUTTER_CROSSING' });
    expect(result.columnCount).toBeNull();
    expect(ids(result)).toEqual(['left-top', 'left-bottom', 'right-top', 'right-bottom']);
  });

  it('inverte a travessia das colunas RTL e mantém seus índices físicos', () => {
    const result = reconstructPdfReadingOrder(page(twoColumns().map(value => ({ ...value, direction: 'rtl' }))));
    expect(ids(result)).toEqual(['right-top', 'right-bottom', 'left-top', 'left-bottom']);
    expect(result.readingOrder.map(entry => entry.columnIndex)).toEqual([1, 1, 0, 0]);
    expect(result.bands[0].direction).toBe('rtl');
  });

  it('reserva o desempate técnico para sobreposições e empates, e sinaliza direções mistas', () => {
    const overlap = reconstructPdfReadingOrder(page([
      block('z', 0.1, 0.1, 0.5, 0.1),
      block('a', 0.1, 0.1, 0.5, 0.1),
      block('c', 0.2, 0.17, 0.4, 0.08),
    ]));
    expect(ids(overlap)).toEqual([]);
    expect(overlap.unresolved.map(entry => entry.block.id)).toEqual(['a', 'c', 'z']);
    expect(overlap.diagnostics).toContainEqual({ code: 'OVERLAPPING_BLOCKS', bandIndex: 0 });
    const mixed = reconstructPdfReadingOrder(page(twoColumns().map(value => ({
      ...value, direction: value.id.startsWith('right') ? 'rtl' : 'ltr',
    }))));
    expect(mixed.unresolved).toHaveLength(4);
    expect(mixed.bands[0].direction).toBe('MIXED');
    expect(mixed.diagnostics).toContainEqual({ code: 'MIXED_DIRECTION', bandIndex: 0 });
  });

  it.each(['ltr', 'rtl'] as const)('recupera ordem interna sem ligar pistas independentes em %s', direction => {
    const source = [
      block('left-top', 0.06, 0.18, 0.19, 0.07, { direction }),
      block('left-bottom', 0.07, 0.27, 0.18, 0.07, { direction }),
      block('middle-a', 0.35, 0.18, 0.21, 0.16, { direction }),
      block('middle-b', 0.37, 0.19, 0.19, 0.14, { direction }),
      block('right', 0.67, 0.18, 0.25, 0.16, { direction, lines: 3 }),
    ].map(entry => ({ ...entry, text: entry.lines.map(line => line.text).join('\n') }));
    const result = reconstructPdfReadingOrder(page(source));
    expect(result).toMatchObject({ kind: 'AMBIGUOUS', columnCount: null, bands: [{ localOnly: true }] });
    expect(ids(result)).toEqual(direction === 'ltr' ? ['left-top', 'left-bottom', 'right'] : ['right', 'left-top', 'left-bottom']);
    expect(result.unresolved.map(entry => [entry.block.id, entry.reason])).toEqual([
      ['middle-a', 'OVERLAPPING_BLOCKS'], ['middle-b', 'OVERLAPPING_BLOCKS'],
    ]);
    expect(reconstructPdfReadingOrder(page([...source].reverse())).readingOrder).toEqual(result.readingOrder);
    const byId = new Map(result.readingOrder.map(entry => [entry.block.id, entry]));
    const order = inspectSegmentationOrder(result);
    expect(order.canContinue(byId.get('left-top')!, byId.get('left-bottom')!)).toBe(true);
    expect(order.canContinue(byId.get('left-bottom')!, byId.get('right')!)).toBe(false);
    expect(order.hasAmbiguousTail(result.readingOrder.at(-1)!)).toBe(true);
    expect(adaptation([result])).toMatchObject({ status: 'UNREPRESENTABLE', reason: 'UNRESOLVED_CONTENT' });
    assertAccounting(result);
  });

  it('abstém-se quando a sobreposição invade o vão entre as pistas', () => {
    const result = reconstructPdfReadingOrder(page([
      block('left', 0.08, 0.20, 0.27, 0.14),
      block('right', 0.56, 0.20, 0.30, 0.14),
      block('transversal', 0.19, 0.22, 0.57, 0.08),
    ]));
    expect(result.bands).toMatchObject([{ kind: 'AMBIGUOUS' }]);
    expect(result.readingOrder).toEqual([]);
    expect(result.unresolved).toHaveLength(3);
    assertAccounting(result);
  });

  it('conserva e ordena deterministicamente uma pista entre centenas de blocos', () => {
    const source = Array.from({ length: 180 }, (_, index) => {
      const y = 0.01 + 0.005 * index;
      return [
        block(`left-${index}`, 0.08, y, 0.31, 0.002),
        block(`overlap-${index}`, 0.10, y, 0.27, 0.002),
        block(`right-${index}`, 0.61, y, 0.27, 0.002),
      ];
    }).flat();
    const result = reconstructPdfReadingOrder(page(source));
    expect(result.readingOrder.map(entry => entry.block.id)).toEqual(
      Array.from({ length: 180 }, (_, index) => `right-${index}`),
    );
    expect(ids(reconstructPdfReadingOrder(page([...source].reverse())))).toEqual(ids(result));
    expect(result.unresolved).toHaveLength(360);
    assertAccounting(result);
  });
});

describe('integridade, limites e adaptação contratual', () => {
  it('mantém geometria insuficiente, inclinação e visibilidade com estados explícitos', () => {
    const partial = block('partial', 0.86, 0.5, 0.14, 0.06);
    const result = reconstructPdfReadingOrder(page([
      { ...partial, geometry: { ...partial.geometry, availability: 'PARTIAL', originalBounds: {
        minX: 0.86, minY: 0.5, maxX: 1.15, maxY: 0.56,
      } } },
      block('rotated', 0.17, 0.1, 0.35, 0.08, { angle: Math.PI / 2 }),
      { ...block('missing', 0.2, 0.1, 0.3, 0.06), geometry: {
        availability: 'UNAVAILABLE', originalBounds: null, visibleBounds: null,
      } },
      { ...block('outside', 0.4, 0.1, 0.3, 0.06), geometry: {
        availability: 'COMPLETE', originalBounds: { minX: 1.1, minY: 0.1, maxX: 1.3, maxY: 0.2 }, visibleBounds: null,
      } },
      block('slight-skew', 0.85, 0.65, 0.12, 0.05, { angle: Math.PI / 100 }),
      block('zero', 0.25, 0.73, 0, 0.02),
    ]));
    expect(result.readingOrder.map(entry => [entry.block.id, entry.evidence])).toEqual([
      ['partial', 'HEURISTIC'], ['slight-skew', 'HEURISTIC'],
    ]);
    expect(result.unresolved.map(entry => [entry.block.id, entry.reason])).toEqual([
      ['missing', 'GEOMETRY_UNAVAILABLE'], ['outside', 'OUTSIDE_PAGE'],
      ['rotated', 'UNSUPPORTED_ORIENTATION'], ['zero', 'DEGENERATE_GEOMETRY'],
    ]);
    expect(result.diagnostics).toContainEqual({ code: 'PARTIALLY_VISIBLE', blockId: 'partial' });
    expect(result.diagnostics).toContainEqual({ code: 'PARTIAL_GEOMETRY', blockId: 'partial' });
    assertAccounting(result);
  });

  it('preserva registros sem associação e distingue diagnósticos anteriores', () => {
    const item: NormalizedPdfTextItem = {
      source: { text: 'vertical', direction: 'ttb', hasEOL: false, pageNumber: 1, sourceIndex: 0, fontName: 'f1',
        width: 8, height: 12, origin: [20, 30], transform: [1, 0, 0, 1, 20, 30] },
      fontStyle: null, position: { x: 0.1, y: 0.2 }, orientation: { viewportAngle: Math.PI / 2 },
      baseline: null, bounds: { kind: 'UNAVAILABLE', reason: 'VERTICAL_METRICS' },
    };
    const source = page([], {}, [{ item, reason: 'VERTICAL_GEOMETRY' }]);
    const result = reconstructPdfReadingOrder(source);
    expect(result.source).toBe(source);
    expect(result.source.unassigned[0].item).toBe(item);
    expect(result.source.diagnostics).toBe(source.diagnostics);
    expect(result.diagnostics).toEqual([{ code: 'UPSTREAM_UNASSIGNED' }]);
    expect(result.kind).toBe('AMBIGUOUS');
    expect(adaptation([result])).toMatchObject({ status: 'UNREPRESENTABLE', reason: 'UNRESOLVED_CONTENT' });
  });

  it('aceita página vazia e bloco único sem inventar classificação ou confiança', () => {
    const blank = reconstructPdfReadingOrder(page([]));
    expect(blank.kind).toBe('EMPTY');
    expect(blank.columnCount).toBeNull();
    const one = reconstructPdfReadingOrder(page([block('a', 0.2, 0.1, 0.6, 0.2, { pageNumber: 2 })], { pageNumber: 2 }));
    const inputPages = [{ reading: blank, requiresOcr: true }, { reading: one, requiresOcr: false }];
    const adapted = adaptation([blank, one], { pages: inputPages });
    expect(adapted.status).toBe('ADAPTED');
    if (adapted.status !== 'ADAPTED') return;
    expect(adapted.source.pages).toBe(inputPages);
    expect(adapted.layout.classification).toBe('UNKNOWN');
    expect(adapted.layout.pages[0]).toMatchObject({ columnCount: null, requiresOcr: true, textBlocks: [], regions: [] });
    expect(adapted.layout.pages[1]).toMatchObject({
      columnCount: 1, classification: 'UNKNOWN', requiresOcr: false, regions: [],
      textBlocks: [{ id: 'a', pageNumber: 2, source: 'PDF_TEXT', confidence: null, columnIndex: 0, readingOrder: 0 }],
    });
    expect(validateDocumentLayout(adapted.layout).success).toBe(true);
  });

  it('usa índices globais somente quando o mapa de colunas é uniforme', () => {
    const uniform = reconstructPdfReadingOrder(page(twoColumns()));
    const adapted = adaptation([uniform]);
    expect(adapted.status).toBe('ADAPTED');
    if (adapted.status === 'ADAPTED') {
      expect(adapted.layout.pages[0].textBlocks.map(value => [value.readingOrder, value.columnIndex])).toEqual(
        [[0, 0], [1, 0], [2, 1], [3, 1]],
      );
    }
    const mixed = reconstructPdfReadingOrder(page([block('wide', 0.08, 0.04, 0.84, 0.035), ...twoColumns()]));
    const mixedAdaptation = adaptation([mixed]);
    expect(mixedAdaptation.status).toBe('ADAPTED');
    if (mixedAdaptation.status === 'ADAPTED') {
      expect(mixedAdaptation.layout.pages[0].columnCount).toBeNull();
      expect(mixedAdaptation.layout.pages[0].textBlocks.map(value => value.columnIndex)).toEqual(Array(5).fill(null));
      expect(mixedAdaptation.source.pages[0].reading.readingOrder.map(entry => entry.columnIndex)).toEqual([null, 0, 0, 1, 1]);
    }
  });

  it('recusa identidade documental inválida e ausência ou duplicação de um bloco na sequência', () => {
    const reading = reconstructPdfReadingOrder(page(twoColumns()));
    expect(adaptation([reading], { sourceDocumentId: '', checksumSha256: '' })).toMatchObject({
      status: 'UNREPRESENTABLE', reason: 'INVALID_CONTRACT',
    });
    expect(adaptation([{ ...reading, readingOrder: reading.readingOrder.slice(1) }])).toMatchObject({
      status: 'UNREPRESENTABLE', reason: 'UNRESOLVED_CONTENT',
    });
    expect(adaptation([{ ...reading, readingOrder: [...reading.readingOrder, reading.readingOrder[0]] }])).toMatchObject({
      status: 'UNREPRESENTABLE', reason: 'UNRESOLVED_CONTENT',
    });
  });

  it('é determinístico sob permutação e preserva textos e referências sem mutar a entrada', () => {
    const source = page(twoColumns());
    const before = structuredClone(source);
    const result = reconstructPdfReadingOrder(source);
    const reversed = reconstructPdfReadingOrder({ ...source, blocks: [...source.blocks].reverse() });
    expect(result.readingOrder).toEqual(reversed.readingOrder);
    expect(result.bands).toEqual(reversed.bands);
    expect(result.diagnostics).toEqual(reversed.diagnostics);
    expect(result.readingOrder[0].block).toBe(source.blocks[3]);
    expect(result.readingOrder[0].block.lines).toBe(source.blocks[3].lines);
    expect(source).toEqual(before);
    assertAccounting(result);
  });

  it('preserva milhares de blocos coincidentes e recusa excedente contratual', () => {
    const template = block('coincident', 0.08, 0.1, 0.5, 0.09);
    const result = reconstructPdfReadingOrder(page(Array.from({ length: 5001 }, (_, index) => ({
      ...template, id: `b-${index}`,
    }))));
    expect(result.unresolved).toHaveLength(5001);
    expect(result.readingOrder).toHaveLength(0);
    expect(result.diagnostics).toContainEqual({ code: 'OVERLAPPING_BLOCKS', bandIndex: 0 });
    expect(adaptation([result])).toMatchObject({ status: 'UNREPRESENTABLE', reason: 'CONTRACT_LIMIT' });
    assertAccounting(result);
  });

  it('trata coincidências em caixas menores que a tolerância da página', () => {
    const result = reconstructPdfReadingOrder(page([
      block('a', 0.08, 0.1, 0.0000001, 0.0000001),
      block('b', 0.08, 0.1, 0.0000001, 0.0000001),
    ]));
    expect(result.readingOrder).toEqual([]);
    expect(result.unresolved.every(entry => entry.reason === 'OVERLAPPING_BLOCKS')).toBe(true);
  });

  it.each([
    { count: 13, separation: 0.072, width: 0.018 },
    { count: 25, separation: 0.018, width: 0.012 },
  ])('preserva todas as referências na saturação de colunas ou candidatos', ({ count, separation, width }) => {
    const result = reconstructPdfReadingOrder(page(Array.from({ length: count }, (_, index) =>
      block(`dense-${index}`, 0.025 + index * separation, 0.2, width, 0.07),
    )));
    expect(result.unresolved).toHaveLength(count);
    expect(result.unresolved.every(entry => entry.reason === 'ANALYSIS_LIMIT')).toBe(true);
    assertAccounting(result);
  });

  it('preserva a página inteira na saturação de tiras e limita diagnósticos separadamente', () => {
    const many = Array.from({ length: 513 }, (_, index) => ({
      ...block(`s-${index}`, 0.2, 0.0018 * index, 0.5, 0.001),
      viewportAngle: 0,
    }));
    const result = reconstructPdfReadingOrder(page(many));
    expect(result.unresolved).toHaveLength(513);
    expect(result.diagnostics).toEqual([{ code: 'ANALYSIS_LIMIT' }]);
    assertAccounting(result);

    const rotated = reconstructPdfReadingOrder(page(many.map(value => ({ ...value, viewportAngle: Math.PI / 2 }))));
    expect(rotated.unresolved).toHaveLength(513);
    expect(rotated.diagnostics).toHaveLength(500);
    expect(rotated.omittedDiagnosticCount).toBe(13);
  });

  it('rejeita IDs repetidos, misturas de páginas e excedentes defensivos', () => {
    const original = page([block('a', 0.1, 0.2, 0.5, 0.1)]);
    const [value] = original.blocks;
    expect(() => reconstructPdfReadingOrder({ ...original, blocks: [value, value] })).toThrow(
      expect.objectContaining({ constructor: PdfReadingLayoutError, code: 'INVALID_BLOCK' }),
    );
    expect(() => reconstructPdfReadingOrder({ ...original, blocks: [{ ...value, pageNumber: 2 }] })).toThrow(
      expect.objectContaining({ code: 'INVALID_BLOCK' }),
    );
    expect(() => reconstructPdfReadingOrder({ ...original, blocks: new Array(250_001) })).toThrow(
      expect.objectContaining({ code: 'LIMIT_EXCEEDED' }),
    );
  });
});

describe('fluxo integrado com PDFs reais', () => {
  const title = 'Instrucao geral para toda a largura util desta pagina de ensaio espacial com colunas';
  const bridge = 'Faixa intermediaria em toda a largura da pagina para separar os agrupamentos seguintes';
  function text(x: number, y: number, value: string): string {
    return `1 0 0 1 ${x} ${y} Tm (${value}) Tj `;
  }
  const two = text(350, 700, 'Direita texto inicial da primeira faixa') +
    text(350, 685, 'Direita texto final da primeira faixa') +
    text(50, 700, 'Esquerda texto inicial da primeira faixa') +
    text(50, 685, 'Esquerda texto final da primeira faixa');
  const three = [50, 235, 420].map((x, index) =>
    text(x, 601, `Faixa ${index + 1} primeira linha`) + text(x, 586, `Faixa ${index + 1} segunda linha`),
  ).join('');

  it('captura duas colunas com bloco de largura integral e adapta sem duplicar texto', async () => {
    const bytes = buildPdfFromTextStreams([
      `BT /F1 12 Tf ${text(50, 753, title)}${two}ET`,
      `BT /F1 12 Tf ${text(50, 700, 'Pagina independente')}ET`,
    ]);
    const capture = await new PdfSpatialCapture().capture(bytes);
    const normalized = normalizePdfSpatialDocument(capture);
    const reading = normalized.pages.map(reconstructPdfSpatialTextPage).map(reconstructPdfReadingOrder);
    expect(reading[0].bands.map(band => band.kind)).toEqual(['SPANNING', 'MULTIPLE_COLUMNS']);
    expect(reading[0].readingOrder.map(entry => entry.block.text)).toEqual([
      title,
      'Esquerda texto inicial da primeira faixa\nEsquerda texto final da primeira faixa',
      'Direita texto inicial da primeira faixa\nDireita texto final da primeira faixa',
    ]);
    expect(reading[1].readingOrder.map(entry => entry.block.text)).toEqual(['Pagina independente']);
    const checksumSha256 = createHash('sha256').update(bytes).digest('hex');
    const result = adaptation(reading, { checksumSha256, sourceDocumentId: 'fixture-local-duas-colunas' });
    expect(result.status).toBe('ADAPTED');
    if (result.status === 'ADAPTED') {
      expect(result.layout.sourceDocumentId).toBe('fixture-local-duas-colunas');
      expect(result.layout.checksumSha256).toBe(checksumSha256);
      expect(result.layout.pages[0].textBlocks.map(value => value.text)).toEqual(
        reading[0].readingOrder.map(entry => entry.block.text),
      );
    }
    reading.forEach(assertAccounting);
  });

  it('identifica mudança de duas para três colunas no fluxo real de uma página', async () => {
    const bytes = buildPdfFromTextStreams([`BT /F1 12 Tf ${two}${text(50, 645, bridge)}${three}ET`]);
    const captured = await new PdfSpatialCapture().capture(bytes);
    const [normalized] = normalizePdfSpatialDocument(captured).pages;
    const result = reconstructPdfReadingOrder(reconstructPdfSpatialTextPage(normalized));
    expect(result.bands.map(band => [band.kind, band.columns.length])).toEqual([
      ['MULTIPLE_COLUMNS', 2], ['SPANNING', 0], ['MULTIPLE_COLUMNS', 3],
    ]);
    expect(result.readingOrder.map(entry => entry.block.text.split('\n')[0])).toEqual([
      'Esquerda texto inicial da primeira faixa', 'Direita texto inicial da primeira faixa', bridge,
      'Faixa 1 primeira linha', 'Faixa 2 primeira linha', 'Faixa 3 primeira linha',
    ]);
    expect(result.columnCount).toBeNull();
    assertAccounting(result);
  });
});
