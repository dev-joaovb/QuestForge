// @vitest-environment node

import { describe, expect, expectTypeOf, it } from 'vitest';
import type { DocumentDetectionResult, DocumentLayout } from '../src/document-engine/contracts/index.ts';
import {
  detectEnemStructure, EnemDetectionError, ENEM_DETECTION_IDENTITY,
  recognizeEnemAlternativeMarker, recognizeEnemQuestionMarker,
} from '../src/document-engine/extractors/enem/index.ts';
import { DocumentExtractorRegistry, DocumentProfileRegistry } from '../src/document-engine/registry/index.ts';
import {
  consolidatePdfSharedContexts, reconstructPdfAlternatives, reconstructPdfCrossPageQuestions, segmentPdfQuestions,
  type AlternativeMarkerContext, type QuestionMarkerContext, type QuestionMarkerRecognizer, type SharedContextConsolidation,
} from '../src/document-engine/segmentation/index.ts';
import {
  adaptPdfReadingLayout, normalizePdfSpatialDocument, normalizePdfSpatialPage, PdfSpatialCapture, reconstructPdfReadingOrder,
  reconstructPdfSpatialTextPage, type PdfReadingPage, type ReconstructedPdfTextBlock,
} from '../src/document-engine/spatial/index.ts';
import { validateDocumentDetectionResult } from '../src/document-engine/validators/index.ts';
import { buildPdfFromTextStreams } from './helpers/pdf-test.helper.ts';

const documentId = 'enem-sintetico';
const languages = 'LINGUAGENS, CÓDIGOS E SUAS TECNOLOGIAS';
const humanities = 'CIÊNCIAS HUMANAS E SUAS TECNOLOGIAS';
const nature = 'CIÊNCIAS DA NATUREZA E SUAS TECNOLOGIAS';
const math = 'MATEMÁTICA E SUAS TECNOLOGIAS';

function consolidate(readings: readonly PdfReadingPage[], recognize: QuestionMarkerRecognizer = recognizeEnemQuestionMarker): SharedContextConsolidation {
  const pages = readings.map(reading => ({
    documentId,
    source: reconstructPdfAlternatives(segmentPdfQuestions(reading, recognize), recognizeEnemAlternativeMarker),
  }));
  return consolidatePdfSharedContexts(reconstructPdfCrossPageQuestions({ documentId, pages }, undefined, recognizeEnemAlternativeMarker));
}

function makeBlock(pageNumber: number, texts: readonly string[], id = 'b', x = 0.1, y = 0.12): ReconstructedPdfTextBlock {
  const width = 0.7;
  const height = Math.min(0.72, texts.length * 0.022);
  function geometry(top: number, size: number) {
    return { availability: 'COMPLETE' as const,
      visibleBounds: { x, y: top, width, height: size },
      originalBounds: { minX: x, minY: top, maxX: x + width, maxY: top + size } };
  }
  return {
    id, pageNumber, direction: 'ltr', viewportAngle: 0,
    geometry: geometry(y, height), text: texts.join('\n'),
    lines: texts.map((text, index) => ({
      id: id + '-' + index, pageNumber, direction: 'ltr', viewportAngle: 0, text,
      geometry: geometry(y + index * height / texts.length, 0.014),
      items: [], separators: [],
    })),
  };
}

function spatialPage(pageNumber: number, blocks: readonly ReconstructedPdfTextBlock[]): PdfReadingPage {
  const normalized = normalizePdfSpatialPage({
    pageNumber, rotation: 0,
    userSpace: { unit: 'PDF_USER_UNIT', bounds: [0, 0, 600, 800], width: 600, height: 800, userUnit: 1 },
    viewport: { unit: 'PDFJS_VIEWPORT_UNIT', scale: 1, width: 600, height: 800, transform: [1, 0, 0, -1, 0, 800] },
    physicalDimensions: { unit: 'PDF_POINT', width: 600, height: 800 }, textItems: [], fontStyles: [],
  });
  return reconstructPdfReadingOrder({ pageNumber, source: normalized, lines: blocks.flatMap(block => block.lines),
    unassigned: [], blocks, diagnostics: [], omittedDiagnosticCount: 0 });
}

function synthetic(...pages: string[][]): SharedContextConsolidation {
  return consolidate(pages.map((texts, index) => spatialPage(index + 1, texts.length ? [makeBlock(index + 1, texts)] : [])));
}

function detection(...texts: string[]) {
  return detectEnemStructure(synthetic(texts));
}

const questions = ['Questão 01. Qual a hipótese?', 'A) Um', 'B) Dois', 'C) Três', 'D) Quatro', 'E) Cinco',
  'Questão 02. Qual a evidência?', 'A) Seis', 'B) Sete', 'C) Oito', 'D) Nove', 'E) Dez'];

describe('política estrutural e contrato', () => {
  it('confirma estrutura com evidências independentes mesmo sem os metadados opcionais', () => {
    const source = synthetic(['ENEM', languages, ...questions]);
    const before = structuredClone(source);
    const value = detectEnemStructure(source);
    expect(value).toMatchObject({ day: 'FIRST', coverage: 'PARTIAL', provenance: 'UNVERIFIED',
      detection: { status: 'MATCH', confidence: null, sources: [] } });
    expect(value.metadata.year.status).toBe('ABSENT');
    expect(value.metadata.bookletColor.status).toBe('ABSENT');
    expect(value.metadata.bookletNumber.status).toBe('ABSENT');
    expect(value.source).toBe(source);
    expect(value.evidence.filter(item => item.kind === 'ALTERNATIVE_MARKER')).toHaveLength(10);
    expectTypeOf(value.detection).toEqualTypeOf<DocumentDetectionResult>();
    expect(validateDocumentDetectionResult(value.detection).success).toBe(true);
    expect(source).toEqual(before);
    expect(detectEnemStructure(source)).toEqual(value);
  });

  it('aceita recorte sem título institucional quando duas séries completas corroboram a área e as questões', () => {
    const result = detection(languages, ...questions);
    expect(result).toMatchObject({ detection: { status: 'MATCH' }, day: 'FIRST', coverage: 'PARTIAL' });
    expect(result.evidence.some(item => item.kind === 'EXAM_TITLE')).toBe(false);
  });

  it('mantém POSSIBLE_MATCH com evidências relevantes, sem completar números ausentes', () => {
    const result = detection('Exame Nacional do Ensino Médio', '1º DIA', languages, 'Questão 05. Texto');
    expect(result).toMatchObject({ detection: { status: 'POSSIBLE_MATCH' }, day: 'FIRST' });
    expect(result.evidence.filter(item => item.kind === 'QUESTION_MARKER').map(item => item.value)).toEqual(['05']);
  });

  it('distingue múltiplos dias coerentes em páginas diferentes de contradições na mesma página', () => {
    const result = detectEnemStructure(synthetic(
      ['ENEM', 'DIA 1', languages, 'Questão 01. Texto', 'Questão 02. Texto'],
      ['DIA 2', nature, 'Questão 091. Texto', math, 'Questão 136. Texto'],
    ));
    expect(result).toMatchObject({ detection: { status: 'MATCH' }, day: 'MULTIPLE' });
    expect(result.metadata.applicationDay).toMatchObject({ status: 'OBSERVED_MULTIPLE', value: null });

    const conflicting = detection('ENEM', 'DIA 1', 'DIA 2', nature, 'Questão 091. Texto', 'Questão 092. Texto');
    expect(conflicting).toMatchObject({ detection: { status: 'POSSIBLE_MATCH' }, day: 'CONFLICTING' });
    expect(conflicting.diagnostics.some(item => item.code === 'CONTRADICTORY_EVIDENCE')).toBe(true);
  });

  it('preserva metadados conflitantes e mantém o dia sustentado por evidências próprias', () => {
    const result = detection('ENEM 2025', 'ANO 2023', 'CADERNO 02 - AZUL', 'CADERNO 03 - ROSA',
      'INEP', 'MEC', 'REAPLICAÇÃO', '1º DIA', languages, ...questions, 'ANO 2019');
    expect(result).toMatchObject({ day: 'FIRST', detection: { status: 'POSSIBLE_MATCH' } });
    expect(result.metadata.year).toMatchObject({ status: 'CONFLICTING', value: null,
      observations: [{ value: '2025' }, { value: '2023' }] });
    expect(result.metadata.bookletNumber.observations.map(item => item.value)).toEqual(['02', '03']);
    expect(result.metadata.bookletColor.status).toBe('CONFLICTING');
    expect(result.metadata.institution.status).toBe('OBSERVED_MULTIPLE');
    expect(result.metadata.variant.value).toBe('REAPLICACAO');
    const year = result.metadata.year.observations[0].location;
    expect(year.source.unit.line.text.slice(year.range.start, year.range.end)).toBe('ENEM 2025');
  });

  it('indica cobertura observada sem exigir uma edição ou declarar autenticidade', () => {
    const full = detection('ENEM', '1º DIA', languages,
      ...Array.from({ length: 45 }, (_, index) => 'Questão ' + (index + 1) + '. Texto'),
      humanities, ...Array.from({ length: 45 }, (_, index) => 'Questão ' + (index + 46) + '. Texto'));
    expect(full).toMatchObject({ coverage: 'REFERENCE_RANGE_OBSERVED', provenance: 'UNVERIFIED' });
    expect(full.evidence.filter(item => item.kind === 'QUESTION_MARKER')).toHaveLength(90);
  });

  it('não infere dia pela numeração isolada', () => {
    const result = detection('Questão 091. Texto', 'Questão 092. Texto');
    expect(result).toMatchObject({ detection: { status: 'NO_MATCH' }, day: 'UNDETERMINED' });
  });

  it('mantém observabilidade limitada em uma página sem texto', () => {
    const result = detectEnemStructure(synthetic([]));
    expect(result).toMatchObject({ detection: { status: 'NO_MATCH', confidence: null }, coverage: 'UNOBSERVABLE' });
    expect(result.diagnostics).toContainEqual({ code: 'LIMITED_OBSERVABILITY', pageNumber: 1 });
  });

  it('expõe referências de regiões existentes quando um layout correspondente é fornecido', () => {
    const reading = spatialPage(1, [makeBlock(1, ['ENEM', languages, ...questions])]);
    const adaptation = adaptPdfReadingLayout({ sourceDocumentId: documentId, checksumSha256: 'a'.repeat(64),
      pages: [{ reading, requiresOcr: false }] });
    if (adaptation.status !== 'ADAPTED') throw new Error('Fixture não adaptada');
    const original = adaptation.layout.pages[0];
    const block = original.textBlocks[0];
    const layout: DocumentLayout = { ...adaptation.layout, pages: [{
      ...original, regions: [{ id: 'regiao-existente', pageNumber: 1, type: 'UNKNOWN',
        boundingBox: block.boundingBox, readingOrder: 0, columnIndex: null, textBlockIds: [block.id], visualAssetIds: [] }],
    }] };
    const source = consolidate([reading]);
    const result = detectEnemStructure(source, { layout });
    expect(result.detection.sources).toEqual([{ sourceDocumentId: documentId, pageNumber: 1,
      regionId: 'regiao-existente', boundingBox: block.boundingBox }]);
    expect(validateDocumentDetectionResult(result.detection, layout).success).toBe(true);
    expect(() => detectEnemStructure(source, { layout: { ...layout, sourceDocumentId: 'outro' } }))
      .toThrow(expect.objectContaining({ code: 'INVALID_LAYOUT' }));
  });

  it('mantém apenas metadados de detecção, sem perfil ou extrator ativo', () => {
    expect(new DocumentExtractorRegistry().has(ENEM_DETECTION_IDENTITY.extractorId)).toBe(false);
    expect(new DocumentProfileRegistry().list()).toEqual([]);
    expect(ENEM_DETECTION_IDENTITY).not.toHaveProperty('extract');
  });
});

describe('natureza observada e proveniência', () => {
  it.each([
    ['APOSTILA PREPARATÓRIA ENEM', 'PREPARATORY'],
    ['GABARITO OFICIAL ENEM', 'ANSWER_KEY'],
    ['EDITAL DO ENEM', 'ADMINISTRATIVE'],
    ['MANUAL DO ENEM', 'ADMINISTRATIVE'],
    ['ARTIGO SOBRE O ENEM', 'EDITORIAL'],
    ['NOTÍCIA SOBRE O ENEM', 'EDITORIAL'],
    ['PROVA DA FUVEST', 'OTHER_EXAM'],
  ])('preserva indício negativo de %s sem reconhecer prova', (heading, category) => {
    const result = detection(heading, 'O ENEM é citado neste documento.', 'Questão 1. Exemplo');
    expect(result).toMatchObject({ nature: category, detection: { status: 'NO_MATCH' } });
    expect(result.diagnostics.some(item => item.code === 'NON_EXAM_NATURE')).toBe(true);
  });

  it('reconhece simulado estruturalmente compatível com procedência não verificada', () => {
    const result = detection('SIMULADO ENEM', 'CADERNO DE QUESTÕES', languages, ...questions);
    expect(result).toMatchObject({ nature: 'SIMULATION', detection: { status: 'MATCH' }, provenance: 'UNVERIFIED' });
  });

  it('reduz o resultado de caderno com estrutura positiva e título documental conflitante', () => {
    const result = detection('APOSTILA DE PREPARAÇÃO', 'ENEM', 'CADERNO DE QUESTÕES', languages, ...questions);
    expect(result).toMatchObject({ nature: 'CONFLICTING', detection: { status: 'POSSIBLE_MATCH' } });
  });

  it('não atribui a natureza do documento a um título de apoio em página interna', () => {
    const result = detectEnemStructure(synthetic([languages], ['MANUAL DE ORIENTAÇÃO', 'Texto de apoio.']));
    expect(result.detection.status).toBe('POSSIBLE_MATCH');
    expect(result.diagnostics.some(item => item.code === 'NON_EXAM_NATURE')).toBe(false);
  });
});

describe('estratégias, seções e integridade', () => {
  function marker(text: string, visible = true): QuestionMarkerContext {
    return { text, pageNumber: 1, blockId: 'b', lineId: 'l', lineIndex: 0, bandIndex: 0, columnIndex: 0,
      orderEvidence: 'GEOMETRIC', direction: 'ltr', viewportAngle: 0, hasVisibleGeometry: visible };
  }

  it.each(['QUESTÃO 01', 'QUESTÃO 1', 'QUESTÃO 091', 'Questão 135'])('preserva o marcador %s', text => {
    const result = recognizeEnemQuestionMarker(marker(text));
    expect(result).toMatchObject({ kind: 'START', range: { start: 0, end: text.length }, evidence: 'EXPLICIT_LABEL' });
    if (result.kind === 'NONE' || !result.numberRange) throw new Error('Marcador incompleto');
    expect(text.slice(result.numberRange.start, result.numberRange.end)).toBe(text.split(' ')[1]);
  });

  it('mantém referências incidentais, números de página e caderno fora de START', () => {
    for (const text of ['Veja a questão 01.', '01', '01. instrução', 'Página 01', 'Caderno 01']) {
      expect(recognizeEnemQuestionMarker(marker(text))).toEqual({ kind: 'NONE' });
    }
    expect(recognizeEnemQuestionMarker(marker('Questão 01 da prova'))).toMatchObject({ kind: 'UNCERTAIN' });
    expect(recognizeEnemQuestionMarker(marker('QUESTÃO 01', false))).toMatchObject({ kind: 'UNCERTAIN' });
  });

  it('filtra rótulos além de A–E e mantém letras isoladas como propostas', () => {
    const context = (text: string): AlternativeMarkerContext => ({
      text, range: { start: 3, end: text.length + 3 }, pageNumber: 1, unitIndex: 1,
      bandIndex: 0, columnIndex: 0, direction: 'ltr', viewportAngle: 0, left: 0.1, orderEvidence: 'GEOMETRIC',
    });
    expect(recognizeEnemAlternativeMarker(context('A) texto'))).toMatchObject({ kind: 'CANDIDATE' });
    expect(recognizeEnemAlternativeMarker(context(' E '))).toMatchObject({
      kind: 'CANDIDATE', markers: [{ range: { start: 4, end: 5 } }],
    });
    for (const text of ['F) texto', '10) texto', 'Letra A) de uma fórmula', 'A = 2']) {
      expect(recognizeEnemAlternativeMarker(context(text))).toEqual({ kind: 'NONE' });
    }
    expect(recognizeEnemAlternativeMarker(context('A) 1 B) 2 C) 3 D) 4 E) 5 F) 6'))).toEqual({ kind: 'AMBIGUOUS' });
  });

  it('aceita cabeçalho fragmentado em linhas compatíveis e preserva o texto acentuado', () => {
    const result = detection('Exame Nacional do Ensino Médio', 'Linguagens, Códigos', 'e suas Tecnologias', ...questions);
    const found = result.evidence.find(item => item.kind === 'AREA');
    expect(found?.locations.map(({ source }) => source.unit.line.text)).toEqual([
      'Linguagens, Códigos', 'e suas Tecnologias',
    ]);
    expect(result.detection.status).toBe('MATCH');
  });

  it('não converte uma área citada em enunciado nem textos motivadores em questões', () => {
    const result = detection('ENEM', languages, 'Questão 01. Texto contém Ciências da Natureza e suas Tecnologias.',
      'Questão 02. Texto', 'PROPOSTA DE REDAÇÃO', 'TEXTOS MOTIVADORES', 'TEXTO I',
      'Questão 03. Reprodução de marcador');
    expect(result.evidence.filter(item => item.kind === 'AREA').map(value => value.value)).toEqual(['LINGUAGENS']);
    expect(result.evidence.filter(item => item.kind === 'QUESTION_MARKER').map(value => value.value)).toEqual(['01', '02']);
    expect(result.evidence.filter(item => item.kind === 'MOTIVATING_TEXT')).toHaveLength(2);
    expect(result.source.source.questions).toHaveLength(3);
  });

  it('exige corroboração antes de observar cabeçalhos que a origem atribuiu a alternativas', () => {
    const result = detection('ENEM', languages, 'Questão 1. Pergunta', 'A) opção', 'B) opção', humanities,
      'Questão 2. Pergunta', 'A) opção', 'B) opção', 'PROPOSTA DE REDAÇÃO', 'TEXTOS MOTIVADORES', 'TEXTO I');
    expect(result.detection.status).toBe('MATCH');
    expect(result.evidence.filter(item => item.kind === 'AREA').map(item => item.value)).toEqual(['LINGUAGENS']);
    expect(result.evidence.find(item => item.kind === 'ESSAY')?.locations[0].source.pieces[0].owner.kind)
      .toBe('ALTERNATIVE_BODY');
    expect(result.evidence.filter(item => item.kind === 'MOTIVATING_TEXT')).toHaveLength(2);
  });

  it('mantém evidências de inglês e espanhol e repetição preliminar sem atribuir escopos', () => {
    const result = detection('ENEM', languages, 'LÍNGUA ESTRANGEIRA: INGLÊS', 'Questão 001. Texto',
      'ESPANHOL', 'Questão 01. Texto', 'Questão 02. Texto');
    expect(result.detection.status).toBe('MATCH');
    expect(result.evidence.filter(item => item.kind === 'FOREIGN_LANGUAGE').map(item => item.value))
      .toEqual(['INGLES', 'ESPANHOL']);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'POSSIBLE_FOREIGN_NUMBER_REPEAT', value: '01' }));
  });

  it('preserva contextos, ambiguidade, diagnósticos históricos e suspensão efetiva', () => {
    const source = synthetic(['ENEM', languages, 'Texto para as questões 01 e 02.', 'Corpo compartilhado 😀',
      'Questão 01. Texto', 'Questão 02. Texto', 'Questão 03 da prova'], ['Continuação genérica']);
    const result = detectEnemStructure(source);
    expect(result.source.contexts).toBe(source.contexts);
    expect(result.source.priorDiagnosticSources).toBe(source.priorDiagnosticSources);
    expect(result.source.source.boundaries).toBe(source.source.boundaries);
    expect(result.source.contexts[0].association).toBe('CONFIRMED');
    expect(result.evidence.filter(item => item.kind === 'POSSIBLE_QUESTION_MARKER').map(item => item.value)).toEqual(['03']);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'UPSTREAM_SUSPENSION' }));
    const marker = result.evidence.find(item => item.kind === 'QUESTION_MARKER')!.locations[0];
    expect(marker.source.unit.line.text.slice(marker.range.start, marker.range.end)).toBe('Questão 01.');
  });

  it('contabiliza diagnósticos e evidências omitidos preservando decisões observadas após o limite', () => {
    const source = synthetic(Array.from({ length: 5_100 }, (_, index) =>
      'Questão ' + (index + 181) + '. Referência'));
    const result = detectEnemStructure(source);
    expect(result.evidence).toHaveLength(5_000);
    expect(result.omittedEvidenceCount).toBe(100);
    expect(result.diagnostics).toHaveLength(500);
    expect(result.omittedDiagnosticCount).toBeGreaterThanOrEqual(4_600);
    expect(result.detection.status).toBe('NO_MATCH');
    expect(result.source.source.questions).toHaveLength(5_100);
  });

  it('recusa identidade, partição e volume incompatíveis com erros tipados', () => {
    const source = synthetic(['ENEM', languages, ...questions]);
    expect(() => detectEnemStructure({ ...source, documentId: 'incompatível' }))
      .toThrow(expect.objectContaining({ constructor: EnemDetectionError, code: 'INVALID_INPUT' }));
    const page = source.pages[0];
    const line = page.lines[0];
    expect(() => detectEnemStructure({ ...source, pages: [{ ...page, lines: [{ ...line, pieces: [] }, ...page.lines.slice(1)] }] }))
      .toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
    expect(() => detectEnemStructure({ ...source, pages: new Array(1001), source: {
      ...source.source, pages: new Array(1001), boundaries: new Array(1000),
    } })).toThrow(expect.objectContaining({ code: 'LIMIT_EXCEEDED' }));
  });
});

describe('PDFs sintéticos com PDF.js e fluxo documental homologado', () => {
  async function fromPdf(...pages: string[][]) {
    const stream = (lines: string[]) => 'BT /F1 12 Tf ' + lines.map((text, index) =>
      `1 0 0 1 50 ${740 - index * 17} Tm (${text.replace(/[()\\]/g, '\\$&')}) Tj `).join('') + 'ET';
    const pdf = buildPdfFromTextStreams(pages.map(stream));
    const document = normalizePdfSpatialDocument(await new PdfSpatialCapture().capture(pdf));
    return detectEnemStructure(consolidate(document.pages.map(value => reconstructPdfReadingOrder(reconstructPdfSpatialTextPage(value)))));
  }

  it('reconhece Linguagens, Humanas e indícios de redação no primeiro dia', async () => {
    const result = await fromPdf([
      'EXAME NACIONAL DO ENSINO MEDIO', 'DIA 1', 'LINGUAGENS, CODIGOS E SUAS TECNOLOGIAS',
      'Questao 01. Leia as coordenadas.', 'A) Uma escolha', 'B) Outra escolha',
      'CIENCIAS HUMANAS E SUAS TECNOLOGIAS', 'Questao 046. Avalie o contexto.',
      'PROPOSTA DE REDACAO', 'TEXTOS MOTIVADORES', 'TEXTO I', 'Uma fonte para reflexao.',
    ]);
    expect(result).toMatchObject({ day: 'FIRST', detection: { status: 'MATCH' } });
    expect(result.evidence.filter(item => item.kind === 'AREA').map(item => item.value)).toEqual(['LINGUAGENS', 'HUMANAS']);
    expect(result.evidence.some(item => item.kind === 'ESSAY')).toBe(true);
  });

  it('reconhece Natureza e Matemática no segundo dia', async () => {
    const result = await fromPdf([
      'ENEM', 'DIA 2', 'CIENCIAS DA NATUREZA E SUAS TECNOLOGIAS', 'Questao 091. Calcule o efeito.',
      'MATEMATICA E SUAS TECNOLOGIAS', 'Questao 136. Calcule o valor.',
    ]);
    expect(result).toMatchObject({ day: 'SECOND', detection: { status: 'MATCH' } });
    expect(result.evidence.filter(item => item.kind === 'AREA').map(item => item.value)).toEqual(['NATUREZA', 'MATEMATICA']);
  });

  it('reconhece recorte sem ano, cor ou identificação de caderno', async () => {
    const result = await fromPdf(['ENEM', 'LINGUAGENS, CODIGOS', 'E SUAS TECNOLOGIAS',
      'Questao 03. Leia o texto.', 'Questao 11. Avalie a afirmacao.']);
    expect(result).toMatchObject({ day: 'FIRST', coverage: 'PARTIAL', detection: { status: 'MATCH' } });
    expect(['year', 'bookletColor', 'bookletNumber'].map(key => result.metadata[key as keyof typeof result.metadata].status))
      .toEqual(['ABSENT', 'ABSENT', 'ABSENT']);
  });

  it('mantém uma menção incidental ao ENEM abaixo do limiar de reconhecimento', async () => {
    const result = await fromPdf(['Um estudo sobre o ENEM foi apresentado.', 'A analise examina politicas educacionais.']);
    expect(result.detection.status).toBe('NO_MATCH');
    expect(result.evidence.map(item => item.kind)).toEqual(['MENTION']);
  });

  it('preserva contradição do dia, opção de língua e marcador numerado fora da faixa da área', async () => {
    const result = await fromPdf(['ENEM', 'DIA 2', 'LINGUAGENS, CODIGOS E SUAS TECNOLOGIAS',
      'LINGUA ESTRANGEIRA: INGLES', 'Questao 01. Texto.', 'ESPANHOL', 'Questao 001. Outro texto.']);
    expect(result).toMatchObject({ day: 'CONFLICTING', detection: { status: 'POSSIBLE_MATCH' } });
    expect(result.evidence.filter(item => item.kind === 'FOREIGN_LANGUAGE').map(item => item.value)).toEqual(['INGLES', 'ESPANHOL']);
    expect(result.diagnostics.map(item => item.code)).toContain('INCOMPATIBLE_AREA');
  });

  it('preserva uma página vazia e a ordem não resolvida como limitações observáveis', () => {
    const overlapping = spatialPage(1, [makeBlock(1, ['ENEM'], 'a'), makeBlock(1, ['ENEM'], 'b')]);
    const result = detectEnemStructure(consolidate([overlapping, spatialPage(2, [])]));
    expect(result.source.pages[0].unresolved).toHaveLength(2);
    expect(result.coverage).toBe('UNOBSERVABLE');
    expect(result.diagnostics.filter(item => item.code === 'LIMITED_OBSERVABILITY')).toHaveLength(2);
    expect(result.diagnostics).toContainEqual({ code: 'UNRESOLVED_ORDER', pageNumber: 1 });
  });

  it('não combina opções anteriores à área com questões de Linguagens em PDF', async () => {
    const result = await fromPdf([
      'Questao 01. Qual a hipotese?', 'A) Um', 'B) Dois', 'C) Tres', 'D) Quatro', 'E) Cinco',
      'Questao 02. Qual a evidencia?', 'A) Seis', 'B) Sete', 'C) Oito', 'D) Nove', 'E) Dez',
      'LINGUAGENS, CODIGOS E SUAS TECNOLOGIAS', 'Questao 06. Qual o contexto?', 'Questao 07. Qual o efeito?',
    ]);
    expect(result.evidence.filter(item => item.kind === 'AREA').map(item => item.value)).toEqual(['LINGUAGENS']);
    expect(result.evidence.filter(item => item.kind === 'ALTERNATIVE_MARKER')).toHaveLength(10);
    expect(result.detection.status).toBe('POSSIBLE_MATCH');
  });
});

describe('regressões da auditoria estrutural', () => {
  const markers = (result: ReturnType<typeof detectEnemStructure>) =>
    result.evidence.filter(item => item.kind === 'QUESTION_MARKER');
  const gaps = (...pages: (readonly [number, string[]])[]) =>
    consolidate(pages.map(([number, texts]) => spatialPage(number, texts.length ? [makeBlock(number, texts)] : [])));

  it('não usa séries genéricas para corroborar candidatos alinhados sem alternativas', () => {
    const result = detection(...questions, languages, 'Questão 06. Enunciado', 'Questão 07. Enunciado');
    expect(markers(result).map(item => item.value)).toEqual(['01', '02', '06', '07']);
    expect(result.evidence.filter(item => item.kind === 'ALTERNATIVE_MARKER')).toHaveLength(10);
    expect(result.detection.status).toBe('POSSIBLE_MATCH');
  });

  it('não conta duas vezes séries completas de candidatos distintos com o mesmo número', () => {
    const result = detection(languages, ...questions.slice(0, 6), 'Questão 001. Outro candidato',
      ...questions.slice(7), 'Questão 02. Enunciado');
    const observed = markers(result);
    expect(observed.map(item => item.value)).toEqual(['01', '001', '02']);
    expect(observed[0].question).not.toBe(observed[1].question);
    expect(result.evidence.filter(item => item.kind === 'ALTERNATIVE_MARKER')).toHaveLength(10);
    expect(result.detection.status).toBe('POSSIBLE_MATCH');
  });

  it('não agrega alternativas parciais de candidatos coincidentes', () => {
    const result = detection(languages, ...questions.slice(0, 3), 'Questão 001. Outro candidato',
      'C) Três', 'D) Quatro', 'E) Cinco', ...questions.slice(6));
    expect(markers(result).map(item => item.value)).toEqual(['01', '001', '02']);
    expect(result.detection.status).toBe('POSSIBLE_MATCH');
  });

  it('mantém opções ambíguas fora da corroboração de uma série completa', () => {
    const result = detection(languages, ...questions.slice(0, 6), 'Questão 02. Enunciado',
      'A) um B) dois C) três D) quatro E) cinco');
    expect(result.source.pages[0].lines.at(-1)?.pieces.map(piece => piece.owner.kind)).toEqual(['SEGMENT_AMBIGUOUS']);
    expect(result.evidence.filter(item => item.kind === 'ALTERNATIVE_MARKER')).toHaveLength(5);
    expect(result.detection.status).toBe('POSSIBLE_MATCH');
  });

  it('recusa a troca de proprietário de alternativas na visão consolidada', () => {
    const source = synthetic([languages, ...questions]);
    const otherQuestion = source.source.questions[1].anchor;
    const page = source.pages[0];
    const lines = page.lines.map(line => ({
      ...line,
      pieces: line.pieces.map(piece => piece.owner.kind === 'ALTERNATIVE_MARKER' ? {
        ...piece, owner: { ...piece.owner, question: otherQuestion },
      } : piece),
    }));
    expect(() => detectEnemStructure({ ...source, pages: [{ ...page, lines }] }))
      .toThrow(expect.objectContaining({ code: 'INVALID_INPUT' }));
  });

  it.each([[], ['ENEM']])('interrompe a área em página ausente com cabeçalho inicial %j', (...title) => {
    const source = gaps([1, [...title, languages, 'Questão 06. Enunciado']], [3, ['Questão 07. Enunciado']]);
    expect(source.source.boundaries[0]).toMatchObject({ evidence: ['PAGE_GAP'] });
    const result = detectEnemStructure(source);
    expect(markers(result).map(item => item.value)).toEqual(['06', '07']);
    expect(result.detection.status).toBe('POSSIBLE_MATCH');
    expect(result.source.priorDiagnosticSources).toBe(source.priorDiagnosticSources);
  });

  it('interrompe a área em mais de uma lacuna e permite restabelecê-la por cabeçalho', () => {
    const source = gaps([1, ['ENEM', languages, 'Questão 06. Enunciado']], [3, ['Questão 07. Enunciado']],
      [5, [languages, 'Questão 08. Enunciado']], [7, ['Questão 091. Enunciado']]);
    expect(source.source.boundaries.map(item => item.evidence)).toEqual([['PAGE_GAP'], ['PAGE_GAP'], ['PAGE_GAP']]);
    const result = detectEnemStructure(source);
    expect(result.detection.status).toBe('MATCH');
    expect(result.day).toBe('FIRST');
    expect(result.diagnostics.some(item => item.code === 'INCOMPATIBLE_AREA')).toBe(false);
  });

  it('preserva corroboração suficiente antes de uma lacuna', () => {
    const result = detectEnemStructure(gaps([1, [languages, ...questions]], [3, ['Questão 07. Enunciado']]));
    expect(result).toMatchObject({ detection: { status: 'MATCH' }, coverage: 'PARTIAL' });
  });

  it('suspende a corroboração por duas séries completas separadas por uma lacuna sem título', () => {
    const result = detectEnemStructure(gaps([1, [languages, ...questions.slice(0, 6)]], [3, questions.slice(6)]));
    expect(result.evidence.filter(item => item.kind === 'ALTERNATIVE_MARKER')).toHaveLength(10);
    expect(result.detection.status).toBe('POSSIBLE_MATCH');
  });

  it('distingue início de nova questão em página consecutiva de falta de observabilidade', () => {
    const first: [number, string[]] = [1, ['ENEM', languages, 'Questão 06. Enunciado']];
    const next: [number, string[]] = [2, ['Questão 07. Enunciado']];
    const consecutive = gaps(first, next);
    expect(consecutive.source.boundaries[0].evidence).toContain('NEW_QUESTION');
    expect(detectEnemStructure(consecutive).detection.status).toBe('MATCH');
    const interrupted = gaps(first, [2, []], [3, next[1]]);
    expect(interrupted.source.boundaries[0].evidence).toContain('EMPTY_PAGE');
    expect(detectEnemStructure(interrupted).detection.status).toBe('POSSIBLE_MATCH');
  });

  it('distingue suspensão lexical de uma interrupção física da continuidade', () => {
    const source = synthetic(['ENEM', languages, 'Questão 06. Enunciado', 'Questão 03 da prova'],
      ['Questão 07. Enunciado']);
    expect(source.source.boundaries[0]).toMatchObject({ evidence: ['SUSPENDED'], suspension: 'AMBIGUOUS_MARKER' });
    const result = detectEnemStructure(source);
    expect(result.detection.status).toBe('MATCH');
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'UPSTREAM_SUSPENSION' }));
  });

  it('mantém a área após extensão multipágina efetivamente homologada', () => {
    const source = consolidate([
      spatialPage(1, [makeBlock(1, ['ENEM', languages, 'Questão 06. Enunciado'], 'b', 0.1, 0.72)]),
      spatialPage(2, [makeBlock(2, ['Continuação do enunciado: acrescente este fato.', 'Questão 07. Enunciado'])]),
    ]);
    expect(source.source.boundaries[0]).toMatchObject({ decision: 'CONTINUED', prefixStop: 'NEW_QUESTION' });
    const result = detectEnemStructure(source);
    expect(result.detection.status).toBe('MATCH');
    expect(result.source.source.questions[0].extensions).toHaveLength(1);
  });

  it('interrompe a área diante de geometria incompatível observada na fronteira', () => {
    const prefix = makeBlock(2, ['Continuação do enunciado: outro texto.'], 'prefix');
    const rtlPrefix = { ...prefix, direction: 'rtl' as const,
      lines: prefix.lines.map(line => ({ ...line, direction: 'rtl' as const })) };
    const source = consolidate([
      spatialPage(1, [makeBlock(1, ['ENEM', languages, 'Questão 06. Enunciado'], 'b', 0.1, 0.72)]),
      spatialPage(2, [rtlPrefix, makeBlock(2, ['Questão 07. Enunciado'], 'questions', 0.1, 0.25)]),
    ]);
    expect(source.source.boundaries[0].evidence).toContain('INCOMPATIBLE_LAYOUT');
    const result = detectEnemStructure(source);
    expect(markers(result).map(item => item.value)).toEqual(['06', '07']);
    expect(result.detection.status).toBe('POSSIBLE_MATCH');
  });

  it.each([
    { text: '03😀', span: [0, 3], number: [0, 2] },
    { text: '😀03', span: [1, 4], number: [2, 4] },
  ])('não emite a referência incerta com corte UTF-16 em $text $span', ({ text, span, number }) => {
    const page = spatialPage(1, [makeBlock(1, ['ENEM', languages, 'Questão 01. Texto', text])]);
    const source = consolidate([page], context => context.text !== text ? recognizeEnemQuestionMarker(context) : {
      kind: 'UNCERTAIN', evidence: 'CUSTOM', range: { start: span[0], end: span[1] },
      numberRange: { start: number[0], end: number[1] },
    });
    const before = structuredClone(source);
    const result = detectEnemStructure(source);
    expect(source.pages[0].source.source.ambiguous.some(item => item.kind === 'LINE' && item.marker?.evidence === 'CUSTOM')).toBe(true);
    expect(result.evidence.some(item => item.kind === 'POSSIBLE_QUESTION_MARKER')).toBe(false);
    expect(result.diagnostics).toContainEqual(expect.objectContaining({ code: 'INVALID_MARKER_RANGE',
      location: expect.objectContaining({ range: { start: 0, end: text.length } }),
    }));
    expect(result.detection.status).toBe('POSSIBLE_MATCH');
    expect(result.source.priorDiagnosticSources).toBe(source.priorDiagnosticSources);
    expect(source).toEqual(before);
  });

  it.each(['03😀', '😀03', '03'])('emite intervalo íntegro e preserva zeros em %s', text => {
    const start = text.indexOf('03');
    const source = consolidate([spatialPage(1, [makeBlock(1, [text])])], () => ({
      kind: 'UNCERTAIN', evidence: 'CUSTOM', range: { start: 0, end: text.length },
      numberRange: { start, end: start + 2 },
    }));
    const result = detectEnemStructure(source);
    const [found] = result.evidence;
    expect(found).toMatchObject({ kind: 'POSSIBLE_QUESTION_MARKER', value: '03',
      locations: [{ range: { start: 0, end: text.length } }],
    });
    expect(found.locations[0].source.unit.line.text).toBe(text);
  });

  it.each([
    { start: -1, end: 4 }, { start: 3, end: 2 }, { start: 0, end: 5 },
    { start: 0.5, end: 4 }, { start: 0, end: Infinity }, { start: NaN, end: 4 },
    { start: 0, end: 4, numberRange: { start: 0, end: 3 } },
  ])('preserva a rejeição genérica de um intervalo inválido %j', ({ start, end, numberRange }) => {
    const source = consolidate([spatialPage(1, [makeBlock(1, ['03😀'])])], () => ({
      kind: 'UNCERTAIN', evidence: 'CUSTOM', range: { start, end }, numberRange: numberRange ?? { start: 0, end: 2 },
    }));
    const result = detectEnemStructure(source);
    expect(source.pages[0].source.source.diagnostics.some(item => item.code === 'INVALID_RECOGNITION')).toBe(true);
    expect(result.evidence).toEqual([]);
    expect(result.diagnostics.some(item => item.code === 'INVALID_MARKER_RANGE')).toBe(false);
    expect(result.detection.status).toBe('NO_MATCH');
  });

  it('mantém uma contradição tardia na decisão após reter as 5.000 primeiras evidências', () => {
    const texts = ['ENEM', languages, 'Questão 01. Enunciado', 'Questão 02. Enunciado',
      ...Array.from({ length: 4_996 }, () => 'Comentário sobre o ENEM.')];
    const control = detection(...texts);
    const source = synthetic([...texts, 'Questão 091. Enunciado']);
    const result = detectEnemStructure(source);
    expect(control.detection.status).toBe('MATCH');
    expect(control.omittedEvidenceCount).toBe(0);
    expect(result.detection.status).toBe('POSSIBLE_MATCH');
    expect(result.evidence).toHaveLength(5_000);
    expect(result.omittedEvidenceCount).toBe(1);
    expect(result.evidence.some(item => item.strength === 'CONTRADICTORY')).toBe(false);
    expect(result.diagnostics.map(item => item.code)).toContain('CONTRADICTORY_EVIDENCE');
    const repeat = detectEnemStructure(source);
    expect(repeat.evidence).toEqual(result.evidence);
    expect(repeat.detection).toEqual(result.detection);
  });
});
