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
import {
  consolidatePdfSharedContexts, recognizeMinimalQuestionMarker, reconstructPdfAlternatives,
  reconstructPdfCrossPageQuestions, segmentPdfQuestions,
} from '../src/document-engine/segmentation/index.ts';
import {
  recognizeEnemAlternativeMarker, recognizeEnemQuestionMarker,
} from '../src/document-engine/extractors/enem/index.ts';
import { verifyObjectiveSource } from '../src/document-engine/extractors/enem/enem-objective-source.ts';
import { replayPdfTextMaterialization } from '../src/document-engine/spatial/pdf-text-reconstruction.ts';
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

describe('incerteza de corredor na ordem de leitura', () => {
  const gloss = (index: number, missingFont = true): Fragment => ({
    x: 460, y: 105 + index * 0.49, width: 0.9, height: 0.36, text: 'Glosa ' + index, missingFont,
  });
  const fixture = (glosses: number, quoted = 'Questao 002. Uma citação.') => makePage([
    { x: 50, y: 100, width: 100, height: 10, text: 'Questao 001. Leia o exemplo' },
    { x: 163, y: 100, width: 105, height: 10, text: quoted },
    ...['A) Primeira resposta.', 'B) Segunda resposta.', 'C) Terceira resposta.']
      .map((text, index) => ({ x: 50, y: 115 + index * 15, width: 100, height: 10, text })),
    ...['texto alinhado à direita', 'A) Citação de alternativa.', 'B) Citação da outra.']
      .map((text, index) => ({ x: 163, y: 111 + index * 13, width: 100, height: 10, text })),
    ...Array.from({ length: glosses }, (_, index) => gloss(index)),
  ], { width: 600, height: 800 });
  const downstream = (reading: ReturnType<typeof reconstructPdfReadingOrder>) =>
    reconstructPdfAlternatives(segmentPdfQuestions(reading, recognizeEnemQuestionMarker), recognizeEnemAlternativeMarker);
  function cross(readings: ReturnType<typeof reconstructPdfReadingOrder>[], pages: NormalizedPdfSpatialPage[]) {
    return reconstructPdfCrossPageQuestions({
      documentId: 'incerteza', pages: readings.map(reading => ({ documentId: 'incerteza', source: downstream(reading) })),
    }, undefined, recognizeEnemAlternativeMarker, new Map(pages.map(page => [page.source.pageNumber, page.source])));
  }

  it.each([60, 74])('preserva a dependência de uma citação dividida em três fragmentos com %s glosas', count => {
    const page = makePage([
      { x: 50, y: 100, width: 100, height: 10, text: 'Questao 001. Leia a citação' },
      { x: 163, y: 100, width: 100, height: 10, text: 'Questao 002. Citação começa aqui' },
      { x: 263, y: 100, width: 80, height: 10, text: 'Questao 005. Citação continua aqui' },
      ...[120, 140, 160].map(y => ({ x: 50, y, width: 100, height: 10, text: 'Contexto à esquerda' })),
      ...[120, 140, 160].map(y => ({ x: 263, y, width: 80, height: 10, text: 'Corpo à direita' })),
      ...Array.from({ length: count }, (_, i) => gloss(i)),
    ], { width: 600, height: 800 });
    const result = reconstructPdfSpatialTextPage(page);
    const reading = reconstructPdfReadingOrder(result);
    const document = cross([reading], [page]);
    expect(document.questions.map(q => q.original.source.marker.originalNumber)).toEqual(['001']);
    expect(() => verifyObjectiveSource(consolidatePdfSharedContexts(document), {})).not.toThrow();
    const dependent = result.lines.filter(line => line.association);
    expect(dependent.flatMap(line => line.items.map(item => item.source.sourceIndex))).toEqual(count === 74 ? [1, 2] : []);
    expect(dependent.every(line => reading.unresolved.some(entry => entry.block.lines.includes(line)))).toBe(true);
    expect(result.lines.flatMap(line => line.items)).toHaveLength(9 + count);
    expect(reconstructPdfSpatialTextPage({ ...page, textItems: [...page.textItems].reverse() }).lines).toEqual(result.lines);
  });

  const independent = (count: number, extra: readonly Fragment[] = []) => makePage([
    { x: 50, y: 100, width: 100, height: 10, text: 'Citação longa segue' },
    { x: 163, y: 100, width: 120, height: 10, text: 'Questao 002. Excerto incidental.' },
    { x: 50, y: 420, width: 190, height: 10, text: 'Questao 008. Qual é a resposta?' },
    { x: 50, y: 450, width: 190, height: 10, text: 'A) Alternativa legítima.' },
    { x: 50, y: 464, width: 190, height: 10, text: 'B) Outra alternativa legítima.' },
    ...Array.from({ length: count }, (_, i) => gloss(i, false)),
    ...extra,
  ], { width: 600, height: 800 });

  it.each([64, 65])('preserva as alternativas da região distante com %s glosas', count => {
    const page = independent(count);
    const result = reconstructPdfSpatialTextPage(page);
    const reader = reconstructPdfReadingOrder(result);
    expect(reader.unresolved.some(entry => entry.reason === 'ANALYSIS_LIMIT')).toBe(count === 65);
    const document = cross([reader], [page]);
    expect(document.questions.map(q => q.original.source.marker.originalNumber)).toEqual(['008']);
    expect(document.questions[0].original.alternatives.map(option => option.marker.originalLabel)).toEqual(['A', 'B']);
    expect(() => verifyObjectiveSource(consolidatePdfSharedContexts(document), {})).not.toThrow();
  });

  it('preserva a suspensão global quando também há conteúdo genuinamente não posicionado', () => {
    const page = independent(65, [{ x: 50, y: 610, width: 80, height: 10, singular: true, text: 'Texto sem caixa' }]);
    const result = reconstructPdfSpatialTextPage(page);
    const reading = reconstructPdfReadingOrder(result);
    expect(reading.unresolved.some(entry => entry.reason === 'ANALYSIS_LIMIT')).toBe(true);
    expect(result.unassigned.some(entry => entry.item.source.text === 'Texto sem caixa')).toBe(true);
    const document = cross([reading], [page]);
    expect(document.questions[0].original.alternatives).toHaveLength(0);
    expect(document.questions[0].end).toBe('INTERRUPTED');
  });

  it.each([64, 65])('preserva o contexto compartilhado em região independente com %s glosas', count => {
    const page = makePage([
      { x: 50, y: 100, width: 100, height: 10, text: 'Citação longa segue' },
      { x: 163, y: 100, width: 120, height: 10, text: 'Questao 002. Excerto incidental.' },
      ...([
        [420, 'Texto para as questões 008 e 009'], [435, 'Texto compartilhado pelas duas questões.'],
        [450, 'Questao 008. Oitava pergunta.'], [465, 'A) Alternativa legítima.'], [479, 'B) Outra alternativa legítima.'],
        [505, 'Questao 009. Nona pergunta.'], [520, 'A) Primeira opção.'], [534, 'B) Segunda opção.'],
      ] as const).map(([y, text]) => ({ x: 50, y, width: 190, height: 10, text })),
      ...Array.from({ length: count }, (_, i) => ({ ...gloss(i, false), x: 50 })),
    ], { width: 600, height: 800 });
    const reading = reconstructPdfReadingOrder(reconstructPdfSpatialTextPage(page));
    expect(reading.unresolved.some(entry => entry.reason === 'ANALYSIS_LIMIT')).toBe(count === 65);
    const document = consolidatePdfSharedContexts(cross([reading], [page]));
    expect(document.contexts.map(context => [context.status, context.association])).toEqual([['DELIMITED', 'CONFIRMED']]);
    expect(() => verifyObjectiveSource(document, {})).not.toThrow();
  });

  it('rejeita neutralização coordenada da barreira e adulteração de sua geometria', () => {
    const page = independent(65);
    const reading = reconstructPdfReadingOrder(reconstructPdfSpatialTextPage(page));
    const { block } = reading.unresolved.find(entry => entry.reason === 'ANALYSIS_LIMIT')!;
    const [line] = block.lines;
    const trusted = new Map([[1, page.source]]);
    const fail = expect.objectContaining({ code: 'INVALID_PAGE' });
    const consolidated = consolidatePdfSharedContexts(cross([reading], [page]));
    const originalText = line.text;
    Object.assign(block, { text: '' });
    Object.assign(line, { text: '' });
    const source = downstream(reading);
    Object.assign(line, { text: originalText });
    expect(() => reconstructPdfCrossPageQuestions({ documentId: 'incerteza', pages: [{ documentId: 'incerteza', source }] },
      undefined, recognizeEnemAlternativeMarker, trusted)).toThrow(fail);
    expect(() => verifyObjectiveSource(consolidated, {})).toThrow(fail);
    Object.assign(block, { text: originalText });
    const visible = line.geometry.visibleBounds!;
    Object.assign(line, { geometry: { ...line.geometry, visibleBounds: { ...visible, y: 0.8 } } });
    expect(() => verifyObjectiveSource(consolidated, {})).toThrow(fail);
  });

  it.each([60, 61, 74])('conserva a citação sem promover o marcador com %s glosas', glosses => {
    const page = fixture(glosses);
    const result = reconstructPdfSpatialTextPage(page);
    const excerpt = result.lines.find(line => line.items.includes(page.textItems[1]))!;
    const reading = reconstructPdfReadingOrder(result);
    const materialized = result.lines.flatMap(line => line.items);
    expect(materialized).toHaveLength(8 + glosses);
    expect(new Set(materialized)).toEqual(new Set(page.textItems));
    expect(excerpt.text).toContain('Questao 002. Uma citação.');
    expect(replayPdfTextMaterialization(page, new Set()).lines).toEqual(result.lines);
    expect(reconstructPdfSpatialTextPage({ ...page, textItems: [...page.textItems].reverse() }).lines).toEqual(result.lines);
    const document = cross([reading], [page]);
    expect(document.questions.some(q => q.original.source.marker.originalNumber === '002')).toBe(false);
    expect(() => verifyObjectiveSource(consolidatePdfSharedContexts(document), {})).not.toThrow();
    if (glosses === 60) {
      expect(excerpt.association).toBeUndefined();
      expect(excerpt.items.map(item => item.source.sourceIndex)).toEqual([0, 1]);
    } else {
      expect(excerpt.association).toBe('INCONCLUSIVE_CORRIDOR');
      expect(reading.unresolved).toContainEqual({
        block: result.blocks.find(block => block.lines.includes(excerpt)), bandIndex: null, reason: 'ANALYSIS_LIMIT',
      });
      expect(document.questions.map(q => q.original.source.marker.originalNumber)).toEqual(['001']);
      expect(document.questions[0].original.alternatives.map(option => option.marker.originalLabel)).toEqual(['A', 'B', 'C']);
      const withoutDiagnostics = reconstructPdfReadingOrder({ ...result, diagnostics: [], omittedDiagnosticCount: 1 });
      expect(cross([withoutDiagnostics], [page]).questions.map(q => q.original.source.marker.originalNumber)).toEqual(['001']);
    }
  });

  it.each(['D) Resposta incidental', 'Texto para as questões 001 e 002'])(
    'mantém o fragmento %s fora de alternativas, contextos e extensão da página seguinte', quoted => {
      const page = fixture(61, quoted);
      const next = makePage([{ x: 50, y: 100, text: 'Questao 003. Enunciado independente.', width: 200 }],
        { pageNumber: 2, width: 600, height: 800 });
      const readings = [page, next].map(p => reconstructPdfReadingOrder(reconstructPdfSpatialTextPage(p)));
      const document = cross(readings, [page, next]);
      const contexts = consolidatePdfSharedContexts(document);
      expect(document.questions.map(q => q.original.source.marker.originalNumber)).toEqual(['001', '003']);
      expect(document.questions[0].original.alternatives.map(option => option.marker.originalLabel)).toEqual(['A', 'B', 'C']);
      expect(document.questions[0].extensions).toHaveLength(0);
      expect(contexts.contexts).toHaveLength(0);
      expect(() => verifyObjectiveSource(contexts, {})).not.toThrow();
    },
  );

  it('rejeita remoção, troca de classificação e transferência da marca após materializar', () => {
    const page = fixture(61);
    const result = reconstructPdfSpatialTextPage(page);
    const affected = result.lines.find(line => line.association)!;
    const other = result.lines.find(line => line.items.includes(page.textItems[0]))!;
    const change = (mode: 'remove' | 'classify' | 'transfer' | 'duplicate') => {
      const lines = result.lines.map(line => {
        if (line === affected) return { ...line, association: mode === 'classify' ? 'OTHER' as never :
          mode === 'duplicate' ? line.association : undefined };
        return line === other && (mode === 'transfer' || mode === 'duplicate')
          ? { ...line, association: affected.association } : line;
      });
      const byId = new Map(lines.map(line => [line.id, line]));
      return reconstructPdfReadingOrder({
        ...result, diagnostics: [], lines,
        blocks: result.blocks.map(block => ({ ...block, lines: block.lines.map(line => byId.get(line.id)!) })),
      });
    };
    for (const mode of ['remove', 'classify', 'transfer', 'duplicate'] as const) {
      expect(() => cross([change(mode)], [page])).toThrow(expect.objectContaining({ code: 'INVALID_PAGE' }));
    }
    const oldShape = { ...result.source.source, textItems: [] };
    const legacy = reconstructPdfReadingOrder({ ...result, source: { ...page, textItems: [], source: oldShape } });
    expect(() => cross([legacy], [page])).toThrow(expect.objectContaining({ code: 'INVALID_PAGE' }));
  });

  it('rejeita a promoção do bloco marcado e a remoção posterior à continuidade', () => {
    const page = fixture(61);
    const result = reconstructPdfSpatialTextPage(page);
    const reading = reconstructPdfReadingOrder(result);
    const affected = result.lines.find(line => line.association)!;
    const block = result.blocks.find(block => block.lines.includes(affected))!;
    const first = reading.readingOrder[0];
    expect(() => cross([{ ...reading, unresolved: reading.unresolved.filter(entry => entry.block !== block),
      readingOrder: [{ ...first, block }, ...reading.readingOrder] }], [page]))
      .toThrow(expect.objectContaining({ code: 'INVALID_PAGE' }));
    const alteredReason = reading.unresolved.map(entry => entry.block === block
      ? { ...entry, reason: 'OUTSIDE_PAGE' as const } : entry);
    expect(() => cross([{ ...reading, unresolved: alteredReason }], [page]))
      .toThrow(expect.objectContaining({ code: 'INVALID_PAGE' }));
    const document = consolidatePdfSharedContexts(cross([reading], [page]));
    Object.assign(affected, { association: undefined });
    expect(() => verifyObjectiveSource(document, {})).toThrow(expect.objectContaining({ code: 'INVALID_PAGE' }));
  });

  it('marca o sufixo lógico em uma junção RTL inconclusiva', () => {
    const page = makePage([
      { x: 50, y: 100, width: 100, text: 'Sufixo RTL', direction: 'rtl', height: 10 },
      { x: 163, y: 100, width: 100, text: 'Prefixo RTL', direction: 'rtl', height: 10 },
      ...Array.from({ length: 65 }, (_, index) => ({
        x: 460, y: 104 + index * 0.44, width: 0.9, height: 0.36, text: 'Glosa ' + index, missingFont: true,
      })),
    ], { width: 600, height: 800 });
    const result = reconstructPdfSpatialTextPage(page);
    expect(result.lines[0]).toMatchObject({ text: 'Sufixo RTL', association: 'INCONCLUSIVE_CORRIDOR' });
    expect(result.lines[1].association).toBeUndefined();
    expect(reconstructPdfReadingOrder(result).unresolved.some(entry => entry.block.lines.includes(result.lines[0]))).toBe(true);
  });
});

describe('separação conservadora de fluxos na reconstrução de linhas', () => {
  const row = (x: number, y: number, label: string, width = 60): Fragment =>
    ({ x, y, text: label, width, height: 10 });
  const columns = (rightX = 93): Fragment[] => [
    row(20, 40, 'Esquerda um'), row(20, 52, 'Esquerda dois'),
    row(rightX, 40, 'Direita um', 110), row(94, 52, 'Direita dois', 105),
  ];
  const texts = (fragments: readonly Fragment[]) => reconstruct(fragments).lines.map(line => line.text);

  it.each([92.9, 93, 93.1])('separa colunas assimétricas com lacuna recorrente (%s)', rightX => {
    const output = reconstruct(columns(rightX));
    expect(output.lines.map(line => line.text)).toEqual(['Esquerda um', 'Esquerda dois', 'Direita um', 'Direita dois']);
    expect(output.blocks.map(block => block.lines.map(line => line.text))).toEqual([
      ['Esquerda um', 'Esquerda dois'], ['Direita um', 'Direita dois'],
    ]);
  });

  it('separa três fluxos, admite preenchimento parcial e preserva transversais e mudanças locais', () => {
    expect(texts([
      row(10, 16, 'Cabeçalho transversal', 250),
      ...columns().map((fragment, index) => index >= 2 ? { ...fragment, width: 52 } : fragment),
      row(157, 40, 'Terceira um', 65), row(157, 52, 'Terceira dois', 65), row(157, 64, 'Terceira três', 65),
      row(20, 98, 'Mudança de estrutura', 200),
      row(52, 112, 'Trecho', 60), row(125, 112, 'de uma coluna', 75),
      row(10, 140, 'Rodapé transversal', 250),
    ])).toEqual([
      'Cabeçalho transversal', 'Esquerda um', 'Esquerda dois', 'Direita um', 'Direita dois',
      'Terceira um', 'Terceira dois', 'Terceira três', 'Mudança de estrutura',
      'Trecho de uma coluna', 'Rodapé transversal',
    ]);
  });

  it('preserva lacunas isoladas, tabelas em ordem por linha e recuos legítimos', () => {
    const [leftA, leftB, rightA, rightB] = columns();
    expect(texts([leftA, rightA])).toEqual(['Esquerda um Direita um']);
    expect(texts([leftA, rightA, leftB, { ...rightB, x: 93 }])).toEqual([
      'Esquerda um Direita um', 'Esquerda dois Direita dois',
    ]);
    expect(texts([
      row(20, 40, 'x +', 25), row(57, 40, 'y = 2', 28),
      row(20, 52, '1.', 7), row(37, 52, 'Verbete', 60),
      row(20, 64, 'A)', 9), row(38, 64, 'Resposta', 60),
    ])).toEqual(['x + y = 2', '1. Verbete', 'A) Resposta']);
  });

  it('preserva espaço explícito mesmo quando o corredor está comprovado em outras faixas', () => {
    const [leftA, leftB, rightA, rightB] = columns();
    const page = reconstruct([
      leftA, leftB, row(20, 64, 'Lado esquerdo'),
      { x: 80, y: 64, text: ' ', width: 13, height: 0 },
      rightA, rightB, row(93, 64, 'continuação', 65),
    ]);
    const line = page.lines.find(line => line.text === 'Lado esquerdo continuação');
    expect(line?.items.map(item => item.source.text)).toEqual(['Lado esquerdo', ' ', 'continuação']);
    expect(line?.separators.map(separator => separator.kind)).toEqual(['EXPLICIT_WHITESPACE', 'EXPLICIT_WHITESPACE']);
    expect(page.unassigned).toEqual([]);
  });

  it('conserva M, R e U por identidade e reproduz as linhas na validação', () => {
    const fragments = columns();
    const page = makePage([
      ...fragments.slice(0, 2), fragments[1], ...fragments.slice(2),
      { x: 270, y: 79, text: ' ', height: 0, width: 3 },
    ]);
    const result = reconstructPdfSpatialTextPage(page);
    const materialized = result.lines.flatMap(line => line.items);
    expect(result.represented).toEqual([{ item: page.textItems[2], representative: page.textItems[1] }]);
    expect(result.unassigned.map(entry => entry.item)).toEqual([page.textItems[5]]);
    expect(materialized.concat(result.represented!.map(link => link.item), result.unassigned.map(entry => entry.item))
      .sort((a, b) => a.source.sourceIndex - b.source.sourceIndex)).toEqual(page.textItems);
    expect(materialized.every(item => page.textItems.includes(item))).toBe(true);
    expect(new Set(materialized).size).toBe(materialized.length);
    const replay = replayPdfTextMaterialization(page, new Set([page.textItems[2]]));
    expect(replay.lines).toEqual(result.lines);
    expect(replay.unassigned).toEqual(result.unassigned);
    expect(reconstructPdfSpatialTextPage({ ...page, textItems: [...page.textItems].reverse() })).toMatchObject({
      lines: result.lines, represented: result.represented, unassigned: result.unassigned,
    });
  });

  it('mantém a propriedade documental após captura real e ingresso com proveniência', async () => {
    const escape = (text: string) => text.replace(/[()\\]/gu, '\\$&');
    const operation = (x: number, y: number, text: string) => '1 0 0 1 ' + x + ' ' + y + ' Tm (' + escape(text) + ') Tj';
    const pdf = buildPdfFromTextStreams([[
      'BT /F1 10 Tf',
      operation(45, 710, 'Questao 001. Primeira.'), operation(45, 696, 'A) Resposta inicial.'),
      operation(45, 682, 'B) Segunda resposta.'),
      operation(270, 710, 'Questao 002. Segunda.'), operation(270, 696, 'A) Outra resposta.'),
      operation(270, 682, 'B) Resposta distinta.'),
      'ET',
    ].join(' ')]);
    const captured = await new PdfSpatialCapture().capture(pdf);
    const [page] = normalizePdfSpatialDocument(captured).pages;
    const reading = reconstructPdfReadingOrder(reconstructPdfSpatialTextPage(page));
    const segments = segmentPdfQuestions(reading, recognizeMinimalQuestionMarker);
    const source = reconstructPdfAlternatives(segments);
    const result = reconstructPdfCrossPageQuestions({ documentId: 'colunas', pages: [{ documentId: 'colunas', source }] },
      undefined, undefined, new Map([[1, captured.pages[0]]]));
    expect(result.questions.map(question => question.original.source.marker.originalNumber)).toEqual(['001', '002']);
    expect(result.questions.map(question => question.original.alternatives.map(option => option.marker.originalLabel)))
      .toEqual([['A', 'B'], ['A', 'B']]);
  });

  const pair = (y: number, xRight = 163, xLeft = 50, width = 100): Fragment[] => [
    row(xLeft, y, 'Texto esquerdo', width), row(xRight, y, 'Texto direito', 100),
  ];
  const orderedByFlow = (pairs: readonly Fragment[][]) => [
    ...pairs.map(([left]) => left), ...pairs.map(([, right]) => right),
  ];
  const lineAt = (page: ReturnType<typeof reconstruct>, index: number) =>
    page.lines.find(line => line.items.some(item => item.source.sourceIndex === index));
  const noise = (count: number, { y = 62, step = 1.26, height = 5, x = 50, direction = 'rtl' }:
    { y?: number; step?: number; height?: number; x?: number; direction?: 'rtl' | 'ltr' } = {}): Fragment[] =>
    Array.from({ length: count }, (_, i) => pair(y + i * step, x + 113, x).map((fragment, side) => ({
      ...fragment, text: 'Glosa ' + i + ':' + side, height, direction,
    }))).flat();

  it.each([21, 22, 23, 25])('preserva o apoio válido com %s pares incompatíveis', count => {
    const target = [row(50, 100, 'Questao 001. Enunciado.', 100), row(163, 100, 'Questao 002. Enunciado.', 100)];
    const supporting = pair(112);
    const fragments = [...orderedByFlow([target, supporting]), ...noise(count)];
    const page = reconstruct(fragments);
    expect(lineAt(page, 0)?.text).toBe('Questao 001. Enunciado.');
    expect(lineAt(page, 2)?.text).toBe('Questao 002. Enunciado.');
    const replay = replayPdfTextMaterialization(page.source, new Set());
    expect(replay.lines).toEqual(page.lines);
  });

  it('isola a junção inconclusiva sem perder ocorrências e conserva prova já estabelecida', () => {
    const target = pair(100);
    const dense = Array.from({ length: 74 }, (_, i) => ({
      x: 260, y: 104 + i * 0.42, text: 'Marca ' + i, width: 4, height: 1.5,
    }));
    const pending = reconstruct([...orderedByFlow([target, pair(138)]), ...dense]);
    expect(lineAt(pending, 2)?.items).toHaveLength(1);
    expect(pending.diagnostics).toContainEqual({ code: 'LINE_CANDIDATE_LIMIT', sourceIndex: 2 });
    expect(pending.lines.flatMap(line => line.items)).toHaveLength(78);
    const proven = reconstruct([...orderedByFlow([target, pair(88)]), ...dense]);
    expect(lineAt(proven, 2)?.items).toHaveLength(1);
    expect(proven.diagnostics).not.toContainEqual({ code: 'LINE_CANDIDATE_LIMIT', sourceIndex: 2 });
  });

  it.each([88, 112])('preserva um título diante de divisor transversal na faixa %s', y => {
    const [supportLeft, supportRight] = pair(y < 100 ? 75 : 125);
    const title = [row(50, 100, 'Título transversal', 100), row(163, 100, 'composto', 100)];
    const divider = row(45, y, 'Início de outra região', 240);
    const page = reconstruct([supportLeft, divider, ...title, supportRight, ...noise(23, { x: 280 })]);
    expect(lineAt(page, 2)?.text).toBe('Título transversal composto');
    expect(lineAt(page, 2)?.separators[0].kind).toBe('INFERRED_SPACE');
    const noDivider = reconstruct([supportLeft, ...title, supportRight]);
    expect(lineAt(noDivider, 1)?.text).toBe('Título transversal');
  });

  it('desconta ocupação parcial do corredor e ignora espaço intermediário sem área textual', () => {
    const base = orderedByFlow([pair(100), pair(125)]);
    const partial = (width: number): Fragment => row(150, 112, 'I', width);
    expect(lineAt(reconstruct([...base, partial(3)]), 0)?.items).toHaveLength(1);
    expect(lineAt(reconstruct([...base, partial(6)]), 0)?.items).toHaveLength(2);
    const whitespace = { ...partial(13), text: ' ', height: 0 };
    const output = reconstruct([...base, whitespace]);
    expect(lineAt(output, 0)?.items).toHaveLength(1);
    expect(output.unassigned.map(entry => entry.item.source.sourceIndex)).toContain(4);
  });

  it('exige apoios independentes mesmo com fragmentação e uma ocorrência representada', () => {
    const target = pair(100, 163, 111, 39);
    const upper = pair(114);
    const evidence = (other: Fragment[]) => orderedByFlow([target, upper, other]);
    expect(lineAt(reconstruct(orderedByFlow([target, upper])), 0)?.items).toHaveLength(2);
    const overlap = evidence(pair(116.7));
    const repeated = reconstruct([...overlap.slice(0, 2), overlap[1], ...overlap.slice(2)]);
    expect(repeated.represented).toHaveLength(1);
    expect(lineAt(repeated, 0)?.items).toHaveLength(2);
    expect(lineAt(reconstruct(evidence(pair(126))), 0)?.items).toHaveLength(1);
  });

  it.each([[154, 2], [150.4, 1], [150.6, 2]])(
    'avalia a interseção coletiva dos apoios deslocados com limite esquerdo %s', (leftEdge, count) => {
      const target = pair(100, 163, 111, 39);
      const first = pair(87, 159, 45);
      const second = pair(113, 170, leftEdge - 100);
      expect(lineAt(reconstruct(orderedByFlow([target, first, second])), 0)?.items).toHaveLength(count);
    },
  );

  it('mantém a decisão coerente com densidade, apoios heterogêneos e uma barreira em apenas um lado', () => {
    const short = pair(100, 163, 111, 39);
    const supports = [pair(86), pair(126, 164).map(item => ({ ...item, height: 8 }))];
    const distractors = noise(23, { y: 109, step: 1.26, direction: 'ltr' })
      .filter(item => item.y < 120 || item.y > 130);
    const base = [...orderedByFlow([short, ...supports]), ...distractors];
    expect(lineAt(reconstruct(base), 0)?.items).toHaveLength(1);
    const barrier = row(45, 117, 'Faixa transversal', 240);
    expect(lineAt(reconstruct([...base, barrier]), 0)?.items).toHaveLength(2);
  });

  it.each([[123, 128, true], [77, 105, true], [123, 97, true], [123, 140, false], [77, 125, false]])(
    'considera a caixa do divisor entre alvo e apoio na faixa %s com linha de base %s', (supportY, dividerY, blocks) => {
      const [left, right] = pair(supportY);
      const title = [row(50, 100, 'Título transversal legítimo', 100), row(163, 100, 'continuação do título', 100)];
      const divider = { x: 45, y: dividerY, width: 245, height: 21, text: 'Divisor geométrico' };
      const page = reconstruct([left, divider, ...title, right]);
      expect(lineAt(page, 2)?.items.map(item => item.source.sourceIndex)).toEqual(blocks ? [2, 3] : [2]);
      expect(page.lines.flatMap(line => line.items)).toHaveLength(5);
      expect(replayPdfTextMaterialization(page.source, new Set()).lines).toEqual(page.lines);
    },
  );

  it.each([[156, 2, false], [151.5, 2, true], [152.999, 2, true], [153, 2, true], [153.001, 2, false],
    [155, 6, false], [151, 8, false]])(
    'exige passagem contínua diante de uma inscrição vertical (%s, %s)',
    (x, height, separates) => {
      const frames = orderedByFlow([pair(100), pair(123)]);
      const page = reconstruct([...frames, {
        x, y: 45, width: 140, height, angle: Math.PI / 2, text: 'inscrição vertical',
      }]);
      expect(lineAt(page, 0)?.items.map(item => item.source.sourceIndex)).toEqual(separates ? [0] : [0, 2]);
      expect(page.lines.flatMap(line => line.items)).toHaveLength(5);
    },
  );

  it('mantém a incerteza quando o limite geométrico impede verificar as caixas', () => {
    const target = pair(100);
    const fixtures = (count: number) => [
      ...orderedByFlow([target, pair(123)]),
      ...Array.from({ length: count }, (_, index) => ({
        x: 150.05, y: 128, width: 0.1, height: 21, text: 'Glosa estreita ' + index,
      })),
    ];
    const verified = reconstruct(fixtures(8));
    expect(lineAt(verified, 2)?.items).toHaveLength(1);
    expect(lineAt(verified, 2)?.association).toBeUndefined();
    const limited = reconstruct(fixtures(300));
    const suffix = lineAt(limited, 2)!;
    expect(suffix.association).toBe('INCONCLUSIVE_CORRIDOR');
    expect(limited.diagnostics).toContainEqual({ code: 'LINE_CANDIDATE_LIMIT', sourceIndex: 2 });
    expect(limited.lines.flatMap(line => line.items)).toHaveLength(304);
    const reading = reconstructPdfReadingOrder(limited);
    expect(reading.readingOrder.some(entry => entry.block.lines.includes(suffix))).toBe(false);
    expect(reading.unresolved.some(entry => entry.reason === 'ANALYSIS_LIMIT' && entry.block.lines.includes(suffix))).toBe(true);
  });
});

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
