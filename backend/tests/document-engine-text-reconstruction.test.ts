// @vitest-environment node

import { describe, expect, it } from 'vitest';

import {
  normalizePdfSpatialDocument,
  normalizePdfSpatialPage,
  PdfSpatialCapture,
  PdfTextReconstructionError,
  reconstructPdfReadingOrder,
  reconstructPdfSpatialTextPage,
  type NormalizedPdfSpatialPage,
  type PdfSpatialPage,
  type PdfSpatialTextItem,
} from '../src/document-engine/spatial/index.ts';
import { recognizeMinimalQuestionMarker, segmentPdfQuestions } from '../src/document-engine/segmentation/index.ts';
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

describe('coincidências estritas na reconstrução espacial', () => {
  const marker = { x: 20, y: 40, text: 'QUESTÃO 01', width: 85 };

  function checkConservation(page: NormalizedPdfSpatialPage, expected: readonly (readonly [number, number])[]) {
    const result = reconstructPdfSpatialTextPage(page);
    const represented = result.represented ?? [];
    expect(represented.map(({ item, representative }) => [
      item.source.sourceIndex, representative.source.sourceIndex,
    ])).toEqual(expected);
    expect(result.source).toBe(page);
    const materialized = result.lines.flatMap(line => line.items);
    const indices = new Set(materialized.map(item => item.source.sourceIndex));
    for (const { item, representative } of represented) {
      expect(indices.has(item.source.sourceIndex)).toBe(false);
      expect(materialized).toContain(representative);
    }
    const reconciled = [...materialized, ...result.unassigned.map(entry => entry.item),
      ...represented.map(({ item }) => item)];
    expect(new Set(reconciled)).toEqual(new Set(page.textItems));
    expect(reconciled).toHaveLength(page.textItems.length);
    return result;
  }

  it('conserva três ocorrências e grupos independentes com representantes determinísticos', () => {
    const other = { ...marker, text: 'Outro grupo', y: 90 };
    const unaffected = { ...marker, text: 'Linha independente', y: 130 };
    const page = makePage([marker, marker, marker, other, other, unaffected]);
    const before = structuredClone(page);
    const expected = [[1, 0], [2, 0], [4, 3]] as const;
    const reconstructed = checkConservation(page, expected);
    const permuted = checkConservation({ ...page, textItems: [...page.textItems].reverse() }, expected);
    expect(reconstructed.lines.map(line => [line.id, line.text])).toEqual([
      ['p1-l0', marker.text], ['p1-l3', other.text], ['p1-l5', unaffected.text],
    ]);
    expect(permuted.lines).toEqual(reconstructed.lines);
    expect(permuted.blocks).toEqual(reconstructed.blocks);
    expect(page).toEqual(before);
    const large = makePage(Array.from({ length: 2000 }, () => marker));
    const largeResult = reconstructPdfSpatialTextPage(large);
    expect(largeResult.represented).toHaveLength(1999);
    expect(largeResult.lines.map(line => line.text)).toEqual([marker.text]);
  });

  it.each([
    ['deslocamento mínimo', [{ ...marker, x: marker.x + 0.000001 }, marker]],
    ['fonte ausente', [{ ...marker, missingFont: true }, { ...marker, missingFont: true }]],
    ['transformação', [{ ...marker, shear: 0.01 }, marker]],
    ['direção', [{ ...marker, direction: 'rtl' as const }, marker]],
    ['orientação', [{ ...marker, angle: Math.PI / 2 }, marker]],
    ['rotação coincidente', Array.from({ length: 2 }, () => ({ ...marker, angle: Math.PI / 2 }))],
    ['fim de linha distinto', [{ ...marker, hasEOL: true }, marker]],
    ['fim de linha repetido', Array.from({ length: 2 }, () => ({ ...marker, hasEOL: true }))],
    ['texto distinto', [{ ...marker, text: 'QUESTÃO 02' }, marker]],
    ['outra altura', [{ ...marker, y: 90 }, marker]],
    ['lacuna de índices', [marker, { ...marker, sourceIndex: 2 }]],
    ['item interveniente', [marker, { ...marker, text: 'Outra linha', y: 100 }, marker]],
    ['geometria degenerada', Array.from({ length: 2 }, () => ({ ...marker, width: 0 }))],
    ['acentos', [{ ...marker, text: 'é' }, { ...marker, text: 'e\u0301' }]],
    ['ligadura', [{ ...marker, text: 'ﬁ' }, { ...marker, text: 'fi' }]],
    ['símbolos', [{ ...marker, text: '−' }, { ...marker, text: '=' }]],
  ] satisfies [string, readonly Fragment[]][])('abstém-se em %s', (_name, fragments) => {
    checkConservation(makePage(fragments), []);
  });

  it('compara a identidade de fonte, exige proveniência e conserva geometria não finita como não atribuída', () => {
    const page = makePage([marker, marker]);
    const [first, second] = page.textItems;
    const secondSource = { ...second.source, fontName: 'f2' };
    const secondStyle = { ...page.source.fontStyles[0], fontName: 'f2' };
    const distinctFont = normalizePdfSpatialPage({
      ...page.source, textItems: [first.source, secondSource], fontStyles: [...page.source.fontStyles.slice(0, 1), secondStyle],
    });
    checkConservation(distinctFont, []);
    checkConservation({ ...page, textItems: [first, { ...second, source: { ...second.source } }] }, []);
    const unavailable = { ...second, baseline: { start: { x: Infinity, y: 0 }, end: { x: Infinity, y: 1 } } };
    expect(checkConservation({ ...page, textItems: [first, unavailable] }, []).unassigned[0].item).toBe(unavailable);
    expect(checkConservation(makePage([marker], { pageNumber: 2 }), []).lines[0].id).toBe('p2-l0');
  });

  it('mantém o separador explícito e os intervalos UTF-16 após um caractere suplementar', () => {
    const fragment = { x: 100, y: 40, text: '𐐀', width: 12 };
    const page = makePage([
      { ...marker, text: 'QUESTÃO 01.', width: 75 }, { x: 96, y: 40, text: ' ', width: 3, height: 0 },
      fragment, fragment, { ...fragment, text: 'e\u0301', x: 112 },
    ]);
    const result = checkConservation(page, [[3, 2]]);
    const [line] = result.lines;
    expect(line.text).toBe('QUESTÃO 01. 𐐀e\u0301');
    expect(line.items.map(item => item.source.sourceIndex)).toEqual([0, 1, 2, 4]);
    expect(line.separators.map(separator => separator.kind)).toEqual([
      'EXPLICIT_WHITESPACE', 'EXPLICIT_WHITESPACE', 'CONTIGUOUS',
    ]);
    const start = line.text.indexOf('𐐀');
    expect(line.text.slice(start, start + 2)).toBe('𐐀');
    const [question] = segmentPdfQuestions(reconstructPdfReadingOrder(result), recognizeMinimalQuestionMarker).segments;
    expect(question.marker.unit.line).toBe(line);
    expect(line.text.slice(question.marker.range.start, question.marker.range.end)).toBe('QUESTÃO 01.');
    const body = question.units[0].range;
    expect(line.text.slice(body.start, body.end)).toBe(line.text);
  });

  it('recupera o marcador quando a duplicidade está na coluna oposta e conserva um conflito distinto', () => {
    const right = { x: 170, y: 40, text: 'Texto direito', width: 100 };
    const fragments = [
      marker, { ...marker, y: 52, text: 'Continua esquerda' }, right, right,
      { ...right, y: 52, text: 'Continua direita' },
    ];
    const resolved = reconstructPdfReadingOrder(checkConservation(makePage(fragments), [[3, 2]]));
    expect(resolved.kind).toBe('MULTIPLE_COLUMNS');
    expect(segmentPdfQuestions(resolved, recognizeMinimalQuestionMarker).segments).toHaveLength(1);
    const conflicting = reconstructPdfReadingOrder(checkConservation(makePage([
      ...fragments, { ...right, text: 'Conteúdo divergente' },
    ]), [[3, 2]]));
    expect(conflicting.kind).toBe('AMBIGUOUS');
    expect(conflicting.unresolved.some(entry => entry.reason === 'OVERLAPPING_BLOCKS')).toBe(true);
    expect(segmentPdfQuestions(conflicting, recognizeMinimalQuestionMarker).segments).toHaveLength(0);
  });

  it('consolida duas operações de texto emitidas separadamente pelo PDF.js', async () => {
    const command = '1 0 0 1 65 710 Tm (Questao 001. Inicio.) Tj';
    const captured = await new PdfSpatialCapture().capture(buildPdfFromTextStreams([`BT /F1 12 Tf ${command} ${command} ET`]));
    const [page] = normalizePdfSpatialDocument(captured).pages;
    expect(captured.pages[0].textItems).toHaveLength(2);
    const result = checkConservation(page, [[1, 0]]);
    expect(result.lines.map(line => line.text)).toEqual(['Questao 001. Inicio.']);
    expect(reconstructPdfReadingOrder(result).kind).toBe('SINGLE_COLUMN');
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
