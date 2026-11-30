// @vitest-environment node

import { describe, expect, it } from 'vitest';

import {
  normalizePdfSpatialDocument,
  normalizePdfSpatialPage,
  PdfSpatialCapture,
  PdfTextReconstructionError,
  reconstructPdfSpatialTextPage,
  type NormalizedPdfSpatialPage,
  type PdfSpatialPage,
  type PdfSpatialTextItem,
} from '../src/document-engine/spatial/index.ts';
import { buildPdfFromTextStreams, buildRotatedCroppedPdf } from './helpers/pdf-test.helper.ts';

interface Fragment {
  readonly x: number;
  readonly y: number;
  readonly text: string;
  readonly width?: number;
  readonly height?: number;
  readonly angle?: number;
  readonly shear?: number;
  readonly direction?: 'ltr' | 'rtl' | 'ttb';
  readonly hasEOL?: boolean;
  readonly sourceIndex?: number;
  readonly missingFont?: boolean;
  readonly singular?: boolean;
}

function makePage(
  fragments: readonly Fragment[],
  { width = 300, height = 700, pageNumber = 1, userUnit = 1 } = {},
): NormalizedPdfSpatialPage {
  const textItems = fragments.map<PdfSpatialTextItem>((fragment, index) => {
    const angle = fragment.angle ?? 0;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    const rawHeight = (fragment.height ?? 12) / userUnit;
    // Espaços com altura reportada zero ainda podem ter matriz de texto não nula.
    const matrixHeight = rawHeight || 12 / userUnit;
    const x = fragment.x / userUnit;
    const y = (height - fragment.y) / userUnit;
    const shear = fragment.shear ?? 0;
    return {
      pageNumber,
      sourceIndex: fragment.sourceIndex ?? index,
      text: fragment.text,
      width: (fragment.width ?? 20) / userUnit,
      height: rawHeight,
      direction: fragment.direction ?? 'ltr',
      hasEOL: fragment.hasEOL ?? false,
      fontName: fragment.missingFont ? 'missing' : rawHeight > 15 ? 'f2' : 'f1',
      origin: [x, y],
      transform: [
        matrixHeight * cos, -matrixHeight * sin,
        fragment.singular ? matrixHeight * cos : matrixHeight * (sin + shear * cos),
        fragment.singular ? -matrixHeight * sin : matrixHeight * (cos - shear * sin),
        x, y,
      ],
    };
  }).sort((a, b) => a.sourceIndex - b.sourceIndex);
  const source: PdfSpatialPage = {
    pageNumber, rotation: 0,
    userSpace: {
      unit: 'PDF_USER_UNIT', userUnit, bounds: [0, 0, width / userUnit, height / userUnit],
      width: width / userUnit, height: height / userUnit,
    },
    physicalDimensions: { unit: 'PDF_POINT', width, height },
    viewport: {
      unit: 'PDFJS_VIEWPORT_UNIT', scale: 1, width, height,
      transform: [userUnit, 0, 0, -userUnit, 0, height],
    },
    textItems,
    fontStyles: [
      { fontName: 'f1', fontFamily: 'serif', vertical: false, ascent: 0.75, descent: -0.25 },
      { fontName: 'f2', fontFamily: 'sans-serif', vertical: false, ascent: 0.75, descent: -0.25 },
    ],
  };
  return normalizePdfSpatialPage(source);
}

const reconstruct = (fragments: readonly Fragment[]) => reconstructPdfSpatialTextPage(makePage(fragments));

describe('reconstrução de linhas PDF', () => {
  it('ordena localmente fragmentos, preserva caracteres e usa altura e linha de base', () => {
    const page = makePage([
      { x: 63, y: 40, text: 'ação' },
      { x: 20, y: 41, text: 'Recon', width: 25 },
      { x: 45, y: 40.5, text: 'strói', width: 14 },
    ]);
    const result = reconstructPdfSpatialTextPage(page);
    expect(result.lines).toHaveLength(1);
    const [line] = result.lines;
    expect(line.id).toBe('p1-l0');
    expect(line.text).toBe('Reconstrói ação');
    expect(line.items).toEqual([page.textItems[1], page.textItems[2], page.textItems[0]]);
    expect(line.items[0]).toBe(page.textItems[1]);
    expect(line.separators).toEqual([
      { beforeSourceIndex: 2, kind: 'CONTIGUOUS', text: '' },
      { beforeSourceIndex: 0, kind: 'INFERRED_SPACE', text: ' ' },
    ]);
  });

  it('preserva espaços explícitos, pontuação e hífens sem inseri-los novamente', () => {
    const result = reconstruct([
      { x: 20, y: 40, text: 'pré-', width: 19 },
      { x: 39, y: 40, text: 'texto', width: 20 },
      { x: 59, y: 40, text: ',', width: 4 },
      { x: 63, y: 40, text: ' ', width: 4 },
      { x: 67, y: 40, text: ' €!', width: 9 },
    ]);
    expect(result.lines.map(line => line.text)).toEqual(['pré-texto,  €!']);
    expect(result.lines[0].separators.map(join => join.kind)).toEqual([
      'CONTIGUOUS', 'CONTIGUOUS', 'EXPLICIT_WHITESPACE', 'EXPLICIT_WHITESPACE',
    ]);
  });

  it('expõe ambiguidade de espaçamento e preserva a composição sem separador incerto', () => {
    const result = reconstruct([
      { x: 20, y: 40, text: 'a' },
      { x: 42, y: 40, text: 'b' },
      { x: 66, y: 40, text: '.' },
    ]);
    expect(result.lines[0].text).toBe('ab.');
    expect(result.lines[0].separators.map(join => join.kind)).toEqual(['AMBIGUOUS', 'AMBIGUOUS']);
    expect(result.diagnostics).toEqual([
      { code: 'AMBIGUOUS_SPACING', sourceIndex: 1, lineId: 'p1-l0' },
      { code: 'AMBIGUOUS_SPACING', sourceIndex: 2, lineId: 'p1-l0' },
    ]);
  });

  it('incorpora espaço com avanço e altura zero quando a geometria confirma o vão', () => {
    const page = makePage([
      { x: 20, y: 40, text: 'a' },
      { x: 40, y: 40, text: ' ', width: 3, height: 0 },
      { x: 43, y: 40, text: 'b' },
    ]);
    const result = reconstructPdfSpatialTextPage(page);
    const [line] = result.lines;
    expect(line.text).toBe('a b');
    expect(line.items[1]).toBe(page.textItems[1]);
    expect(line.items[1].bounds.kind).toBe('DEGENERATE');
    expect(line.separators.map(join => join.kind)).toEqual(['EXPLICIT_WHITESPACE', 'EXPLICIT_WHITESPACE']);
    expect(line.geometry.availability).toBe('PARTIAL');
    expect(result.unassigned).toEqual([]);
  });

  it('mantém espaço sem associação única quando duas linhas podem reivindicá-lo', () => {
    const result = reconstruct([
      { x: 20, y: 50, text: 'A' },
      { x: 20, y: 53.2, text: 'B' },
      { x: 40, y: 51.6, text: ' ', width: 4, height: 0 },
      { x: 44, y: 50, text: 'a' },
      { x: 44, y: 53.2, text: 'b' },
    ]);
    expect(result.lines.map(line => line.text)).toEqual(['Aa', 'Bb']);
    expect(result.lines.every(line => line.separators[0].kind === 'AMBIGUOUS')).toBe(true);
    expect(result.unassigned[0]).toMatchObject({
      reason: 'UNATTACHED_WHITESPACE', item: { source: { sourceIndex: 2 } },
    });
  });

  it('mantém distintas linhas próximas e aceita alturas e fontes compatíveis', () => {
    const result = reconstruct([
      { x: 20, y: 50, text: 'Primeira' },
      { x: 20, y: 54, text: 'Outra' },
      { x: 40, y: 50, text: 'linha', height: 16 },
    ]);
    expect(result.lines.map(line => line.text)).toEqual(['Primeiralinha', 'Outra']);
    expect(result.lines[0].items.map(item => item.source.fontName)).toEqual(['f1', 'f2']);
  });

  it('mantém a âncora fixa diante de diferenças sucessivas de linha de base', () => {
    const result = reconstruct([
      { x: 20, y: 50, text: 'a' },
      { x: 40, y: 52, text: 'b' },
      { x: 60, y: 54, text: 'c' },
    ]);
    expect(result.lines.map(line => line.text)).toEqual(['ab', 'c']);
    expect(result.diagnostics).toContainEqual({ code: 'BASELINE_DRIFT', sourceIndex: 2 });
  });

  it('isola fragmento com duas linhas geometricamente possíveis', () => {
    const result = reconstruct([
      { x: 20, y: 50, text: 'A' },
      { x: 22, y: 54, text: 'B' },
      { x: 45, y: 52, text: 'C' },
    ]);
    expect(result.lines.map(line => line.text)).toEqual(['A', 'B', 'C']);
    expect(result.diagnostics).toContainEqual({ code: 'AMBIGUOUS_LINE', sourceIndex: 2 });
  });

  it('respeita o fim de linha e preserva o marcador sem geometria separadamente', () => {
    const result = reconstruct([
      { x: 20, y: 50, text: 'fim', hasEOL: true },
      { x: 44, y: 50, text: 'outro' },
      { x: 65, y: 50, text: '', height: 0, width: 0, hasEOL: true },
    ]);
    expect(result.lines.map(line => line.text)).toEqual(['fim', 'outro']);
    expect(result.diagnostics).toContainEqual({ code: 'EOL_CONFLICT', sourceIndex: 1 });
    expect(result.unassigned[0]).toMatchObject({ reason: 'UNATTACHED_EOL', item: { source: { sourceIndex: 2 } } });
  });

  it('compõe fragmentos RTL na direção local e isola direções mistas', () => {
    const rtl = reconstruct([
      { x: 20, y: 50, text: 'عالم', direction: 'rtl', hasEOL: true },
      { x: 44, y: 50, text: 'مرحبا', direction: 'rtl' },
    ]);
    expect(rtl.lines.map(line => line.text)).toEqual(['مرحبا عالم']);
    expect(rtl.lines[0].items.map(item => item.source.sourceIndex)).toEqual([1, 0]);
    const mixed = reconstruct([
      { x: 20, y: 50, text: 'abc' },
      { x: 44, y: 50, text: 'عالم', direction: 'rtl' },
    ]);
    expect(mixed.lines.map(line => line.text)).toEqual(['abc', 'عالم']);
    expect(mixed.diagnostics).toContainEqual({ code: 'MIXED_DIRECTION', sourceIndex: 1 });
  });

  it('respeita o fim lógico de uma linha RTL', () => {
    const result = reconstruct([
      { x: 20, y: 50, text: 'A', direction: 'rtl' },
      { x: 44, y: 50, text: 'B', direction: 'rtl', hasEOL: true },
    ]);
    expect(result.lines.map(line => line.text)).toEqual(['A', 'B']);
    expect(result.diagnostics).toContainEqual({ code: 'EOL_CONFLICT', sourceIndex: 1 });
  });

  it.each([
    [160, 600, 1],
    [600, 180, 2],
  ])('restaura a métrica física em páginas %sx%s com UserUnit %s', (width, height, userUnit) => {
    const angle = Math.PI / 6;
    const page = makePage([
      { x: 60 + 24 * Math.cos(angle), y: 60 + 24 * Math.sin(angle), text: 'dois', angle, shear: 0.18 },
      { x: 60, y: 60, text: 'um', angle, shear: 0.18 },
      { x: 60, y: 60, text: 'outro eixo', angle: Math.PI / 2 },
    ], { width, height, userUnit });
    const result = reconstructPdfSpatialTextPage(page);
    expect(result.lines.map(line => line.text)).toEqual(['um dois', 'outro eixo']);
    expect(result.lines[0].viewportAngle).toBeCloseTo(angle, 12);
    expect(result.blocks).toHaveLength(2);
  });

  it('mantém texto vertical e geometrias insuficientes sem inventar linha de base', () => {
    const result = reconstruct([
      { x: 20, y: 45, text: 'v', direction: 'ttb' },
      { x: 40, y: 45, text: 'singular', singular: true },
      { x: 60, y: 45, text: '', width: 0, height: 0 },
      { x: 80, y: 45, text: ' ', width: 0 },
      { x: 20, y: 80, text: 'a', missingFont: true },
      { x: 40, y: 80, text: 'b' },
    ]);
    expect(result.lines[0].text).toBe('ab');
    expect(result.lines[0].geometry.availability).toBe('PARTIAL');
    expect(result.diagnostics).toContainEqual({ code: 'BASELINE_ONLY', sourceIndex: 4 });
    expect(result.unassigned.map(entry => entry.reason)).toEqual([
      'VERTICAL_GEOMETRY', 'DEGENERATE_GEOMETRY', 'EMPTY_WITHOUT_GEOMETRY', 'WHITESPACE_WITHOUT_GEOMETRY',
    ]);
    expect(result.unassigned[0].item.baseline).toBeNull();
  });
});

describe('reconstrução de blocos PDF', () => {
  it('forma um parágrafo com recuo razoável e separa o cabeçalho e as regiões distantes', () => {
    const result = reconstruct([
      { x: 20, y: 12, text: 'Cabeçalho', width: 80, height: 20 },
      { x: 30, y: 50, text: 'Primeira', width: 60 },
      { x: 20, y: 64, text: 'Segunda', width: 65 },
      { x: 20, y: 78, text: 'Terceira', width: 45 },
      { x: 180, y: 50, text: 'Direita', width: 40 },
      { x: 180, y: 64, text: 'Continuação', width: 50 },
      { x: 20, y: 120, text: 'Novo parágrafo', width: 60 },
    ]);
    expect(result.blocks.map(block => block.text)).toEqual([
      'Cabeçalho', 'Primeira\nSegunda\nTerceira', 'Direita\nContinuação', 'Novo parágrafo',
    ]);
    expect(result.blocks[1].lines[0]).toBe(result.lines[1]);
    expect(result.blocks[1].geometry.availability).toBe('COMPLETE');
  });

  it('não escolhe entre dois vizinhos concorrentes', () => {
    const result = reconstruct([
      { x: 20, y: 30, text: 'A', width: 60 },
      { x: 20, y: 42, text: 'B', width: 60 },
      { x: 22, y: 48, text: 'C', width: 55 },
    ]);
    expect(result.blocks.map(block => block.text)).toEqual(['A', 'B', 'C']);
    expect(result.diagnostics).toContainEqual({ code: 'AMBIGUOUS_BLOCK', sourceIndex: 0, lineId: 'p1-l0' });
  });

  it('impede que recuos sucessivos desloquem indefinidamente o bloco', () => {
    const result = reconstruct([
      { x: 20, y: 35, text: 'A', width: 60 },
      { x: 30, y: 49, text: 'B', width: 60 },
      { x: 40, y: 63, text: 'C', width: 60 },
    ]);
    expect(result.blocks.map(block => block.text)).toEqual(['A\nB', 'C']);
    expect(result.diagnostics).toContainEqual({ code: 'AMBIGUOUS_BLOCK', sourceIndex: 2, lineId: 'p1-l2' });
  });
});

describe('integridade e limites', () => {
  it('preserva as caixas original e visível e rastreia itens externos e tangentes', () => {
    const page = makePage([
      { x: 90, y: 50, text: 'parcial' },
      { x: 110, y: 50, text: 'externo' },
      { x: -20, y: 50, text: 'tangente' },
    ], { width: 100, height: 100 });
    const result = reconstructPdfSpatialTextPage(page);
    expect(result.lines[0].geometry.originalBounds?.maxX).toBeCloseTo(1.1, 12);
    expect(result.blocks[0].geometry.visibleBounds?.width).toBeCloseTo(0.1, 12);
    expect(result.diagnostics).toContainEqual({ code: 'PARTIALLY_VISIBLE', sourceIndex: 0 });
    expect(result.unassigned.map(entry => entry.reason)).toEqual(['OUTSIDE_PAGE', 'TOUCHING_PAGE']);
    expect(result.unassigned[0].item).toBe(page.textItems[1]);
  });

  it('mantém elementos sobrepostos e aplica o limite de candidatos em uma área densa', () => {
    const fragments = Array.from({ length: 1000 }, (_, index) => ({ x: 20, y: 40, text: String(index) }));
    const page = makePage(fragments);
    const result = reconstructPdfSpatialTextPage(page);
    expect(result.lines).toHaveLength(1000);
    expect(result.blocks).toHaveLength(1000);
    expect(result.diagnostics).toContainEqual({ code: 'OVERLAPPING_ITEMS', sourceIndex: 1 });
    expect(result.diagnostics.some(entry => entry.code === 'LINE_CANDIDATE_LIMIT')).toBe(true);
    expect(result.diagnostics).toHaveLength(500);
    expect(result.omittedDiagnosticCount).toBe(499);
    expect(result.lines.map(line => line.items[0])).toEqual(page.textItems);
  });

  it('é determinístico sob permutação, preserva referências e não altera a entrada', () => {
    const page = makePage([
      { x: 44, y: 50, text: 'palavra' },
      { x: 20, y: 50, text: 'Outra' },
      { x: 20, y: 64, text: 'Nova linha', hasEOL: true },
    ], { pageNumber: 2 });
    const before = structuredClone(page);
    const result = reconstructPdfSpatialTextPage(page);
    const reordered = reconstructPdfSpatialTextPage({ ...page, textItems: [...page.textItems].reverse() });
    expect(result.source).toBe(page);
    expect(result.lines).toEqual(reordered.lines);
    expect(result.blocks).toEqual(reordered.blocks);
    expect(result.diagnostics).toEqual(reordered.diagnostics);
    expect(result.lines[0].items[0]).toBe(page.textItems[1]);
    expect(result.blocks[0].id).toBe('p2-b0');
    expect(page).toEqual(before);
  });

  it('aceita página vazia e rejeita duplicidades e excedentes defensivos', () => {
    expect(reconstruct([])).toMatchObject({ lines: [], blocks: [], unassigned: [], diagnostics: [], omittedDiagnosticCount: 0 });
    const page = makePage([{ x: 20, y: 40, text: 'A' }]);
    const [item] = page.textItems;
    expect(() => reconstructPdfSpatialTextPage({ ...page, textItems: [item, item] }))
      .toThrow(expect.objectContaining({ constructor: PdfTextReconstructionError, code: 'INVALID_ITEM' }));
    expect(() => reconstructPdfSpatialTextPage({ ...page, textItems: new Array(250_001) }))
      .toThrow(expect.objectContaining({ code: 'LIMIT_EXCEEDED' }));
    expect(() => reconstructPdfSpatialTextPage({ ...page, textItems: [{
      ...item, source: { ...item.source, text: 'a'.repeat(10_000_001) },
    }] })).toThrow(expect.objectContaining({ code: 'LIMIT_EXCEEDED' }));
  });
});

describe('fluxo com PDFs reais', () => {
  it('reconstrói fragmentos e parágrafos de páginas independentes', async () => {
    const pdf = buildPdfFromTextStreams([
      'BT /F1 12 Tf 1 0 0 1 50 700 Tm /Span BMC (Ola) Tj EMC /Span BMC ( mundo) Tj EMC ' +
        '1 0 0 1 50 686 Tm (Segunda linha) Tj 1 0 0 1 50 645 Tm (Novo paragrafo) Tj ET',
      'BT /F1 12 Tf 1 0 0 1 50 700 Tm (Outra pagina) Tj ET',
    ]);
    const captured = await new PdfSpatialCapture().capture(pdf);
    const normalized = normalizePdfSpatialDocument(captured);
    const [first, second] = normalized.pages.map(reconstructPdfSpatialTextPage);
    expect(first.lines.map(line => line.text)).toEqual(['Ola mundo', 'Segunda linha', 'Novo paragrafo']);
    expect(first.lines[0].items.length).toBeGreaterThan(1);
    expect(first.lines[0].items.some(item => item.source.text === ' ' && item.source.height === 0)).toBe(true);
    expect(first.lines[0].separators.every(join => join.text === '')).toBe(true);
    expect(first.blocks.map(block => block.text)).toEqual(['Ola mundo\nSegunda linha', 'Novo paragrafo']);
    expect(second.blocks.map(block => block.text)).toEqual(['Outra pagina']);
    expect(second.blocks.every(block => block.pageNumber === 2)).toBe(true);
    for (const [index, result] of [first, second].entries()) {
      const items = [...result.lines.flatMap(line => line.items), ...result.unassigned.map(entry => entry.item)];
      expect(new Set(items)).toEqual(new Set(normalized.pages[index].textItems));
      expect(items).toHaveLength(normalized.pages[index].textItems.length);
    }
  });

  it('mantém a orientação do PDF rotacionado com UserUnit 2 e origem deslocada', async () => {
    const captured = await new PdfSpatialCapture().capture(buildRotatedCroppedPdf());
    const [page] = normalizePdfSpatialDocument(captured).pages;
    const result = reconstructPdfSpatialTextPage(page);
    expect(result.lines.map(line => line.text)).toEqual(['Texto digital']);
    expect(result.lines[0].viewportAngle).toBeCloseTo(Math.PI / 2, 12);
    expect(result.blocks[0].lines[0].items[0].source).toBe(captured.pages[0].textItems[0]);
  });
});
