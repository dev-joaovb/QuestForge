// @vitest-environment node

import { describe, expect, it } from 'vitest';

import type { DocumentAffineTransform } from '../src/document-engine/contracts/index.ts';
import {
  normalizePdfSpatialDocument,
  normalizePdfSpatialPage,
  PdfSpatialCapture,
  PdfSpatialNormalizationError,
  type PdfSpatialFontStyle,
  type PdfSpatialNormalizationErrorCode,
  type PdfSpatialPage,
  type PdfSpatialTextItem,
  type SpatialPoint,
} from '../src/document-engine/spatial/index.ts';
import { composeAffine, transformPoint } from '../src/document-engine/spatial/spatial-affine.ts';
import { getTextVisibility } from '../src/document-engine/spatial/spatial-visibility.ts';
import { boundingBoxSchema, documentPageGeometrySchema } from '../src/document-engine/validators/document-geometry.schema.ts';
import { buildRealPdfBuffer, buildRotatedCroppedPdf } from './helpers/pdf-test.helper.ts';

const font = {
  fontName: 'f1', fontFamily: 'serif', ascent: 0.75, descent: -0.25, vertical: false,
} satisfies PdfSpatialFontStyle;

function textItem(
  transform: DocumentAffineTransform = [20, 0, 0, 20, 20, 50],
  options: Partial<PdfSpatialTextItem> = {},
): PdfSpatialTextItem {
  return {
    pageNumber: 1, sourceIndex: 0, text: '  ação €  ', direction: 'ltr',
    fontName: 'f1', hasEOL: true, width: 30, height: 20,
    origin: [transform[4], transform[5]], transform, ...options,
  };
}

function page(options: Partial<PdfSpatialPage> = {}): PdfSpatialPage {
  return {
    pageNumber: 1, rotation: 0,
    userSpace: { unit: 'PDF_USER_UNIT', bounds: [0, 0, 100, 100], width: 100, height: 100, userUnit: 1 },
    physicalDimensions: { unit: 'PDF_POINT', width: 100, height: 100 },
    viewport: { unit: 'PDFJS_VIEWPORT_UNIT', scale: 1, width: 100, height: 100, transform: [1, 0, 0, -1, 0, 100] },
    textItems: [], fontStyles: [font], ...options,
  };
}

function normalizedItem(item = textItem(), fontStyles: readonly PdfSpatialFontStyle[] = [font]) {
  return normalizePdfSpatialPage(page({ textItems: [item], fontStyles })).textItems[0];
}

function expectPoint(point: SpatialPoint, x: number, y: number) {
  expect(point.x).toBeCloseTo(x, 12);
  expect(point.y).toBeCloseTo(y, 12);
}

function expectError(action: () => unknown, code: PdfSpatialNormalizationErrorCode) {
  expect(action).toThrow(expect.objectContaining({ constructor: PdfSpatialNormalizationError, code }));
}

describe('operações afins', () => {
  it.each([
    [[1, 0, 0, 1, 0, 0], { x: 3, y: 4 }],
    [[1, 0, 0, 1, -8, 5], { x: -5, y: 9 }],
    [[2, 0, 0, 2, 0, 0], { x: 6, y: 8 }],
    [[2, 0, 0, 3, 0, 0], { x: 6, y: 12 }],
    [[0, 1, -1, 0, 0, 0], { x: -4, y: 3 }],
    [[1, 2, 3, 1, 0, 0], { x: 15, y: 10 }],
  ] as const)('aplica a matriz %j a um ponto', (matrix, expected) => {
    expect(transformPoint(matrix, { x: 3, y: 4 })).toEqual(expected);
  });

  it('aplica a matriz interna primeiro e preserva a ordem não comutativa', () => {
    const scale = [2, 0, 0, 3, 0, 0] as const;
    const move = [1, 0, 0, 1, 5, -7] as const;
    const point = { x: 4, y: 6 };
    expect(composeAffine(move, scale)).toEqual([2, 0, 0, 3, 5, -7]);
    expect(transformPoint(composeAffine(move, scale), point)).toEqual({ x: 13, y: 11 });
    expect(transformPoint(composeAffine(scale, move), point)).toEqual({ x: 18, y: -3 });
    expect(composeAffine([0, 1, -1, 0, 0, 0], [1, 2, 3, 1, 2, 3])).toEqual([-2, 1, -1, 3, -3, 2]);
  });

  it('rejeita valores não finitos e overflow nas operações afins', () => {
    expectError(() => transformPoint([1, 0, 0, 1, NaN, 0], { x: 1, y: 1 }), 'NUMERIC_GEOMETRY_ERROR');
    expectError(() => transformPoint([1, 0, 0, 1, Infinity, 0], { x: 1, y: 1 }), 'NUMERIC_GEOMETRY_ERROR');
    expectError(() => composeAffine([1e308, 0, 0, 1, 0, 0], [10, 0, 0, 1, 0, 0]), 'NUMERIC_GEOMETRY_ERROR');
  });
});

describe('normalização da página', () => {
  it.each([
    [0, 640, 300, [2, 0, 0, -2, 20, 330], [[0, 1], [1, 1], [1, 0], [0, 0]]],
    [90, 300, 640, [0, 2, 2, 0, -30, 20], [[0, 0], [0, 1], [1, 1], [1, 0]]],
    [180, 640, 300, [-2, 0, 0, 2, 620, -30], [[1, 0], [0, 0], [0, 1], [1, 1]]],
    [270, 300, 640, [0, -2, -2, 0, 330, 620], [[1, 1], [1, 0], [0, 0], [0, 1]]],
  ] as const)('normaliza os quatro vértices e o centro para rotação %s', (rotation, width, height, transform, targets) => {
    const original = page({
      rotation,
      userSpace: { unit: 'PDF_USER_UNIT', bounds: [-10, 15, 310, 165], width: 320, height: 150, userUnit: 2 },
      physicalDimensions: { unit: 'PDF_POINT', width: 640, height: 300 },
      viewport: { unit: 'PDFJS_VIEWPORT_UNIT', scale: 1, width, height, transform },
    });
    const result = normalizePdfSpatialPage(original);
    const { pdfUserToNormalizedTransform, geometry } = result;
    const corners = [{ x: -10, y: 15 }, { x: 310, y: 15 }, { x: 310, y: 165 }, { x: -10, y: 165 }];
    for (let index = 0; index < corners.length; index++) {
      const corner = corners[index];
      const [x, y] = targets[index];
      expectPoint(transformPoint(pdfUserToNormalizedTransform, corner), x, y);
      expectPoint(transformPoint(geometry.sourceToNormalizedTransform, { x: 2 * corner.x, y: 2 * corner.y }), x, y);
    }
    expectPoint(transformPoint(pdfUserToNormalizedTransform, { x: 150, y: 90 }), 0.5, 0.5);
    expect(geometry.originalDimensions).toEqual({ unit: 'PDF_POINT', width: 640, height: 300 });
    expect(geometry.orientedDimensions).toEqual({ unit: 'PDF_POINT', width, height });
    expect(geometry.rotation).toBe(rotation);
    expect(documentPageGeometrySchema.safeParse(geometry).success).toBe(true);
    expect(result.source).toBe(original);
  });

  it('aceita dimensões finitas muito pequenas sem tolerância absoluta no determinante', () => {
    const size = 1e-180;
    const normalized = normalizePdfSpatialPage(page({
      userSpace: { unit: 'PDF_USER_UNIT', bounds: [0, 0, size, size], width: size, height: size, userUnit: 1 },
      physicalDimensions: { unit: 'PDF_POINT', width: size, height: size },
      viewport: { unit: 'PDFJS_VIEWPORT_UNIT', scale: 1, width: size, height: size, transform: [1, 0, 0, -1, 0, size] },
    }));
    expectPoint(transformPoint(normalized.geometry.sourceToNormalizedTransform, { x: size, y: size }), 1, 0);
  });

  it.each([
    { ...page(), physicalDimensions: { unit: 'PDF_POINT', width: 0, height: 100 } },
    { ...page(), userSpace: { ...page().userSpace, bounds: [0, NaN, 100, 100] } },
    { ...page(), userSpace: { ...page().userSpace, userUnit: 2 } },
    { ...page(), rotation: 90 },
    { ...page(), viewport: { ...page().viewport, transform: [0, 0, 0, 0, 0, 0] } },
    { ...page(), viewport: { ...page().viewport, transform: [1, 0, 0, 1, 0, 0] } },
    { ...page(), viewport: { ...page().viewport, transform: [1, 0, 0, -1, 1, 100] } },
    { ...page(), viewport: { ...page().viewport, transform: [1, 0, 0, -1, 0, Infinity] } },
  ] satisfies PdfSpatialPage[])('rejeita geometria inválida ou incompatível com os vértices esperados', (input) => {
    expectError(() => normalizePdfSpatialPage(input), 'INVALID_PAGE_GEOMETRY');
  });
});

describe('geometria de texto', () => {
  it('usa o avanço e a altura já escalados e preserva as referências de origem', () => {
    const item = textItem(undefined, { sourceIndex: 5 });
    const result = normalizedItem(item);
    expect(result.source).toBe(item);
    expect(result.fontStyle).toBe(font);
    expect(result.position).toEqual({ x: 0.2, y: 0.5 });
    expect(result.orientation?.viewportAngle).toBe(0);
    expect(result.baseline?.start).toBe(result.position);
    expectPoint(result.baseline!.end, 0.5, 0.5);
    const { bounds } = result;
    expect(bounds.kind).toBe('APPROXIMATE');
    if (bounds.kind !== 'APPROXIMATE') return;
    expect(bounds.visibility).toBe('INSIDE');
    expectPoint(bounds.vertices[0], 0.2, 0.55);
    expectPoint(bounds.vertices[1], 0.5, 0.55);
    expectPoint(bounds.vertices[2], 0.5, 0.35);
    expectPoint(bounds.vertices[3], 0.2, 0.35);
    expect(bounds.visibleBounds!.width).toBeCloseTo(0.3, 12);
    expect(bounds.visibleBounds!.height).toBeCloseTo(0.2, 12);
    expect(boundingBoxSchema.safeParse(bounds.visibleBounds).success).toBe(true);
  });

  it('mantém rotação e inclinação do texto e usa os quatro vértices no envelope', () => {
    const item = textItem([12, 16, -12, 16, 40, 60], { width: 20, height: 20 });
    const result = normalizedItem(item);
    expect(result.orientation?.viewportAngle).toBeCloseTo(-Math.atan2(4, 3), 12);
    expectPoint(result.baseline!.end, 0.52, 0.24);
    const { bounds } = result;
    expect(bounds.kind).toBe('APPROXIMATE');
    if (bounds.kind !== 'APPROXIMATE') return;
    const expected = [[0.43, 0.44], [0.55, 0.28], [0.43, 0.12], [0.31, 0.28]];
    bounds.vertices.forEach((vertex, index) => expectPoint(vertex, expected[index][0], expected[index][1]));
    expectPoint({ x: bounds.unclippedBounds.minX, y: bounds.unclippedBounds.minY }, 0.31, 0.12);
    expectPoint({ x: bounds.unclippedBounds.maxX, y: bounds.unclippedBounds.maxY }, 0.55, 0.44);
  });

  it('mantém a orientação geométrica de texto RTL independente da direção linguística', () => {
    const left = normalizedItem();
    const right = normalizedItem(textItem(undefined, { direction: 'rtl', text: 'مرحبا' }));
    expect(right.source.direction).toBe('rtl');
    expect(right.orientation).toEqual(left.orientation);
    expect(right.baseline).toEqual(left.baseline);
    expect(right.bounds).toEqual(left.bounds);
  });

  it.each([['ttb', false], ['ltr', true]] as const)(
    'preserva âncora e orientação vertical sem inferir deslocamentos de glifos (%s, %s)',
    (direction, vertical) => {
      const result = normalizedItem(textItem(undefined, { direction }), [{ ...font, vertical }]);
      expectPoint(result.position, 0.2, 0.5);
      expect(result.orientation?.viewportAngle).toBeCloseTo(Math.PI / 2, 12);
      expect(result.baseline).toBeNull();
      expect(result.bounds).toEqual({ kind: 'UNAVAILABLE', reason: 'VERTICAL_METRICS' });
    },
  );

  it.each([
    { styles: [] }, { styles: [{ ...font, ascent: null }] }, { styles: [{ ...font, descent: null }] },
  ])(
    'preserva linha de base quando as métricas da fonte são insuficientes',
    ({ styles }) => {
      const result = normalizedItem(textItem(), styles);
      expectPoint(result.baseline!.end, 0.5, 0.5);
      expect(result.bounds).toEqual({ kind: 'UNAVAILABLE', reason: 'FONT_METRICS' });
    },
  );

  it('preserva espaços, itens vazios e matrizes singulares com estado explícito', () => {
    const items = [
      textItem(undefined, { sourceIndex: 2, text: ' ', width: 0 }),
      textItem(undefined, { sourceIndex: 4, text: '', height: 0 }),
      textItem([20, 20, 10, 10, 20, 50], { sourceIndex: 8 }),
      textItem([0, 0, 0, 0, 20, 50], { sourceIndex: 9 }),
    ];
    const result = normalizePdfSpatialPage(page({ textItems: items }));
    expect(result.textItems.map(item => item.source)).toEqual(items);
    expect(result.textItems.map(item => item.bounds.kind)).toEqual(Array(4).fill('DEGENERATE'));
    expect(result.textItems[0].baseline).toBeNull();
    expect(result.textItems[1].baseline).not.toBeNull();
    expect(result.textItems[3].orientation).toBeNull();
  });

  it('preserva uma área estreita sem aplicar o epsilon ao determinante ou à altura', () => {
    const result = normalizedItem(textItem([1, 0, 1, 1e-9, 20, 50], { width: 10, height: 1 }));
    expect(result.bounds.kind).toBe('APPROXIMATE');
    if (result.bounds.kind !== 'APPROXIMATE') return;
    expect(result.bounds.visibleBounds!.height).toBeGreaterThan(0);
    expect(result.bounds.visibleBounds!.height).toBeLessThan(1e-6);
  });

  it.each([
    textItem([1, 0, 0, 1, NaN, 0]),
    textItem(undefined, { width: -1 }),
    textItem(undefined, { height: Infinity }),
    textItem(undefined, { origin: [0, 0] }),
    textItem(undefined, { pageNumber: 2 }),
  ])('rejeita dados textuais inválidos sem modificar a captura', (input) => {
    expectError(() => normalizedItem(input), 'INVALID_TEXT_GEOMETRY');
  });

  it('sinaliza overflow na aplicação das métricas de fonte', () => {
    expectError(() => normalizedItem(
      textItem(undefined, { height: Number.MAX_VALUE }),
      [{ ...font, ascent: 2 }],
    ), 'NUMERIC_GEOMETRY_ERROR');
  });
});

describe('interseção com a página', () => {
  it.each([
    [80, 'INSIDE', false, 0.2],
    [90, 'PARTIAL', false, 0.1],
    [110, 'OUTSIDE', false, null],
    [-20, 'TOUCHING', false, null],
    [-0.00005, 'INSIDE', true, 0.1999995],
  ] as const)('preserva o envelope original e classifica o texto em x=%s', (x, visibility, tolerated, width) => {
    const item = textItem([20, 0, 0, 20, x, 50], { width: 20 });
    const { bounds } = normalizedItem(item);
    expect(bounds.kind).toBe('APPROXIMATE');
    if (bounds.kind !== 'APPROXIMATE') return;
    expect(bounds.unclippedBounds.minX).toBeCloseTo(x / 100, 12);
    expect(bounds.unclippedBounds.maxX).toBeCloseTo((x + 20) / 100, 12);
    expect(bounds.visibility).toBe(visibility);
    expect(bounds.withinBoundaryTolerance).toBe(tolerated);
    if (width === null) {
      expect(bounds.visibleBounds).toBeNull();
    } else {
      expect(bounds.visibleBounds!.width).toBeCloseTo(width, 12);
      expect(boundingBoxSchema.safeParse(bounds.visibleBounds).success).toBe(true);
    }
  });

  it('recorta pelo polígono e mantém externa uma diagonal próxima que só sobrepõe pelo envelope', () => {
    const bounds = getTextVisibility([
      { x: 0.00000025, y: -0.00000075 }, { x: -0.00000075, y: 0.00000025 },
      { x: -0.000001, y: 0 }, { x: 0, y: -0.000001 },
    ]);
    expect(bounds).toMatchObject({ kind: 'APPROXIMATE', visibility: 'OUTSIDE', visibleBounds: null });
  });

  it('calcula a porção visível de um quadrilátero diagonal em dois lados', () => {
    const bounds = getTextVisibility([
      { x: -0.2, y: 0.1 }, { x: 0.1, y: -0.2 },
      { x: 0.3, y: 0 }, { x: 0, y: 0.3 },
    ]);
    expect(bounds).toMatchObject({
      kind: 'APPROXIMATE', visibility: 'PARTIAL',
      visibleBounds: { x: 0, y: 0, width: 0.3, height: 0.3 },
    });
  });
});

describe('limites e integração espacial', () => {
  it('rejeita limites agregados de páginas, de registros e de texto', () => {
    const excessivePages = new Array<PdfSpatialPage>(1001);
    expectError(() => normalizePdfSpatialDocument({ pageCount: 1001, pages: excessivePages }), 'LIMIT_EXCEEDED');
    const excessiveItems = new Array<PdfSpatialTextItem>(250001);
    expectError(() => normalizePdfSpatialPage(page({ textItems: excessiveItems })), 'LIMIT_EXCEEDED');
    const pages = [
      page({ textItems: [textItem(undefined, { sourceIndex: 124999 })] }),
      page({ pageNumber: 2, textItems: [textItem(undefined, { pageNumber: 2, sourceIndex: 124999 })] }),
    ];
    expectError(() => normalizePdfSpatialDocument({ pageCount: 2, pages }), 'LIMIT_EXCEEDED');
    const longText = 'x'.repeat(10_000_000);
    expectError(() => normalizedItem(textItem(undefined, { text: longText })), 'LIMIT_EXCEEDED');
  });

  it('rejeita numeração e índices inconsistentes', () => {
    expectError(() => normalizePdfSpatialDocument({ pageCount: 1, pages: [] }), 'INVALID_DOCUMENT');
    expectError(() => normalizePdfSpatialDocument({ pageCount: 1, pages: [page({ pageNumber: 2 })] }), 'INVALID_DOCUMENT');
    expectError(() => normalizePdfSpatialPage(page({ textItems: [textItem(), textItem()] })), 'INVALID_TEXT_GEOMETRY');
  });

  it.each([
    [0, 20 / 355, 130 / 145, 0],
    [90, 15 / 145, 20 / 355, Math.PI / 2],
    [180, 335 / 355, 15 / 145, Math.PI],
    [270, 130 / 145, 335 / 355, -Math.PI / 2],
  ] as const)('captura e normaliza PDF real deslocado com UserUnit 2 e rotação %s', async (rotation, x, y, angle) => {
    const bytes = buildRotatedCroppedPdf(rotation);
    const original = await new PdfSpatialCapture().capture(bytes);
    const [result] = normalizePdfSpatialDocument(original).pages;
    const [item] = result.textItems;
    expect(result.source).toBe(original.pages[0]);
    expect(result.source.userSpace.bounds).toEqual([30, 45, 385, 190]);
    expect(result.source.userSpace.userUnit).toBe(2);
    expect(result.geometry.rotation).toBe(rotation);
    expect(result.geometry.originalDimensions).toEqual({ width: 710, height: 290, unit: 'PDF_POINT' });
    expect(item.source).toBe(original.pages[0].textItems[0]);
    expect(item.source.text).toBe('Texto digital');
    expectPoint(item.position, x, y);
    expect(item.orientation!.viewportAngle).toBeCloseTo(angle, 12);
    // Soma dos avanços dos glifos Helvetica para "Texto digital", à escala de 12 pontos.
    const advance = 64.692 / 355;
    expectPoint(
      item.baseline!.end,
      x + (rotation === 0 ? advance : rotation === 180 ? -advance : 0),
      y + (rotation === 90 ? advance : rotation === 270 ? -advance : 0),
    );
    expect(item.bounds.kind).toBe('APPROXIMATE');
    if (item.bounds.kind === 'APPROXIMATE') {
      expect(item.bounds.visibility).toBe('INSIDE');
      expect(boundingBoxSchema.safeParse(item.bounds.visibleBounds).success).toBe(true);
    }
    expect(documentPageGeometrySchema.safeParse(result.geometry).success).toBe(true);
  });

  it('normaliza duas páginas em ordem com determinismo e sem mutações', async () => {
    const pdf = buildRealPdfBuffer({ pageTexts: ['Primeira página', 'Segunda página'] });
    const original = await new PdfSpatialCapture().capture(pdf);
    const before = structuredClone(original);
    const first = normalizePdfSpatialDocument(original);
    expect(first.pageCount).toBe(2);
    expect(first.pages.map(page => page.source.pageNumber)).toEqual([1, 2]);
    expect(first.pages[1]).toEqual(normalizePdfSpatialPage(original.pages[1]));
    expect(first.pages[1].textItems[0].source.sourceIndex).toBe(0);
    expect(first.pages[1].textItems[0].source).toBe(original.pages[1].textItems[0]);
    expectPoint(first.pages[1].textItems[0].position, 50 / 612, 92 / 792);
    expect(normalizePdfSpatialDocument(original)).toEqual(first);
    expect(original).toEqual(before);
  });
});
