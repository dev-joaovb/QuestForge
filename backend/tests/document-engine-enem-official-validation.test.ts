// @vitest-environment node

import { generateKeyPairSync, sign } from 'node:crypto';
import { link, mkdtemp, readFile, rm, rmdir, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { compareReference, counter, summarize } from '../src/document-engine/validation/enem/compare.ts';
import { assertFrozenReference, runEvaluation } from '../src/document-engine/validation/enem/evaluate.ts';
import { EvaluationError, observedLanguage, observeDocument, type Observation, type ObservedQuestion } from '../src/document-engine/validation/enem/pipeline.ts';
import {
  type Box, type CorpusDocument, type Reference, manifestSchema, EVALUATION_PROTOCOL, PROTOCOL, sha256, textHashes, validateReference,
} from '../src/document-engine/validation/enem/reference.ts';
import { retainByPhase } from '../src/document-engine/validation/enem/evidence.ts';
import { sameIdentity, verifyAuthorization } from '../src/document-engine/validation/enem/freeze.ts';
import { finalizeReport, ReportPublicationError, writeReportExclusive } from '../src/document-engine/validation/enem/report.ts';
import { buildPdfFromTextStreams } from './helpers/pdf-test.helper.ts';

const at = (left: number, top = 0.2, page = 1): Box => ({ page, left, top, right: left + 0.1, bottom: top + 0.04 });
const hex = sha256('fixture');
const identity = { implementation: hex, protocolDocument: hex, runtime: hex, parameters: hex, procedure: hex };

const document: CorpusDocument = {
  id: 'fixture', partition: 'development', group: 'year-2022',
  source: 'https://www.gov.br/inep/provas', url: 'https://download.inep.gov.br/fixture.pdf',
  acquired: '2026-12-02', year: 2022, day: 1, booklet: null, color: null, modality: null,
  pages: 2, bytes: 7, sha256: hex, features: ['fixture'], limitations: [],
};
const options = [...'ABCDE'].map(label => ({ label: label as 'A' | 'B' | 'C' | 'D' | 'E' }));
const question = (id: string, left = 0.1, language: Reference['questions'][number]['language'] = 'NOT_APPLICABLE') =>
  ({ id, at: at(left), number: '001', language, options });
const ref = (questions: Reference['questions'] = [question('q1')]): Reference => ({
  protocol: PROTOCOL, document: 'fixture', pdfSha256: hex,
  provenance: { state: 'INSPECTED', author: 'tester', inspected: '2026-12-02', method: 'Fixture independente' },
  coverage: { questions: [1], contexts: [], sections: [], visuals: [] },
  detection: { status: 'MATCH' }, questions, contexts: [], sections: [], visuals: [], limitations: [], exclusions: [],
});
const text = (value: string, at: Box = atBox) => ({ ...textHashes(value), sources: [at], omitted: 0 });
const atBox = at(0.1);
const obsQuestion = (anchor: string, box: Box | null = at(0.1)): ObservedQuestion => ({
  anchor, at: box, number: '001', language: 'NOT_APPLICABLE', languageState: 'NOT_APPLICABLE', kind: 'OBJECTIVE_CANDIDATE',
  area: null, day: null, statement: text('Enunciado.'), options: options.map(option => ({
    label: option.label, text: text('Opção.'), status: 'IDENTIFIED',
  })), pages: [], structure: 'COMPLETE', issues: [],
});
const observed = (questions: Observation['questions'] = [obsQuestion('q')]): Observation => ({
  status: 'MATCH', day: 'FIRST', areas: ['LINGUAGENS'], metadata: {}, questions, contexts: [], sections: [],
  diagnostics: [], boundaries: [], omitted: {}, visualSupport: 'UNOBSERVABLE',
});
const manifest = (documents: CorpusDocument[] = [document]) => Buffer.from(JSON.stringify({ protocol: PROTOCOL, documents }));
const withLinkCoverage = (reference: Reference, coverage: 'COMPLETE' | 'PARTIAL'): Reference => ({
  ...reference, protocol: EVALUATION_PROTOCOL,
  coverageEvidence: { scope: 'PARTIAL', alternativeLabels: 'SCHEMATIC', procedure: hex },
  contexts: reference.contexts.map(context => ({ ...context, targetsCoverage: coverage })),
});

describe('integridade experimental', () => {
  it('aceita inventário com proveniência institucional e documentos em grupos independentes', () => {
    expect(manifestSchema.parse(JSON.parse(manifest().toString())).documents).toEqual([document]);
  });
  it.each([
    { partition: 'unknown' }, { url: 'https://www.gov.br.example.org/inep/arquivo' }, { url: 'http://riep.inep.gov.br/prova' },
    { pages: 1001 }, { bytes: 16 * 1024 * 1024 }, { id: '../segredo' }, { sha256: 'sem-hash' },
  ])('rejeita campo de inventário inválido %j', fields => {
    expect(manifestSchema.safeParse({ protocol: PROTOCOL, documents: [{ ...document, ...fields }] }).success).toBe(false);
  });
  it.each([
    { partition: 'validation', year: 2022, group: 'different' },
    { partition: 'validation', year: 2023, group: 'year-2022' },
    { partition: 'validation', year: 2023, group: 'different', sha256: hex },
    { partition: 'validation', year: 2023, group: 'different', url: document.url },
  ])('detecta vazamento por ano, família, bytes ou URL %j', fields => {
    expect(manifestSchema.safeParse({ protocol: PROTOCOL, documents: [document, {
      ...document, id: 'alternate', url: document.url + '2', sha256: sha256('different'), ...fields,
    }] }).success).toBe(false);
  });
  it.each([
    (r: Reference) => ({ ...r, pdfSha256: sha256('different') }),
    (r: Reference) => ({ ...r, questions: [question('q1'), question('q1', 0.5)] }),
    (r: Reference) => ({ ...r, questions: [question('q1'), question('q2', 0.5)] }),
    (r: Reference) => ({ ...r, questions: [{ ...r.questions[0], day: 2 }] }),
    (r: Reference) => ({ ...r, questions: [{ ...r.questions[0], area: 'HUMANAS', language: 'INGLES' }] }),
    (r: Reference) => ({ ...r, questions: [{ ...r.questions[0], options: r.questions[0].options?.slice(2) }] }),
    (r: Reference) => ({ ...r, questions: [{ ...r.questions[0], continuationPages: [2, 1] }] }),
    (r: Reference) => ({ ...r, questions: [{ ...r.questions[0], at: { ...at(0.1), page: 3 } }] }),
    (r: Reference) => ({ ...r, questions: [{ ...r.questions[0], at: { ...at(0.1), left: 0.99 } }] }),
    (r: Reference) => ({ ...r, contexts: [{ id: 'ctx', at: at(0.5), targets: [{ question: 'unknown' }] }] }),
    (r: Reference) => ({ ...r, visuals: [{ id: 'fig', at: at(0.5), kind: 'IMAGE', question: 'unknown' }] }),
    (r: Reference) => ({ ...r, exclusions: [{ kind: 'questions', at: at(0.1), reason: 'bloco' }] }),
    (r: Reference) => ({ ...r, provenance: { ...r.provenance, state: 'HUMAN_VALIDATED',
      reviewer: 'tester', reviewed: '2026-12-02' } }),
  ])('rejeita anotação inconsistente %#', mutate => {
    expect(() => validateReference(document, mutate(ref()))).toThrow();
  });
  it('aceita numeração coincidente com âncoras físicas e variantes distintas', () => {
    const r = ref([question('en', 0.1, 'INGLES'), question('es', 0.5, 'ESPANHOL')]);
    expect(validateReference(document, r).questions).toHaveLength(2);
  });
});

describe('comparação e métricas', () => {
  it('mantém denominadores nulos e distingue zero de indefinido', () => {
    expect(summarize(counter()).precision).toEqual({ numerator: 0, denominator: 0, value: null });
    expect(summarize({ ...counter(), fp: 1, fn: 1 }).f1.value).toBe(0);
  });
  it('distingue questão ausente de espúria e conserva posição apesar do número coincidente', () => {
    const result = compareReference(ref(), observed([obsQuestion('wrong-place', at(0.5))]));
    expect(result.counts.questions).toMatchObject({ tp: 0, fp: 1, fn: 1, missing: 1 });
    expect(result.issues.map(issue => issue.reason)).toContain('SPURIOUS_POSITION');
  });
  it('não esconde duas previsões sobre a mesma âncora esperada', () => {
    const result = compareReference(ref(), observed([obsQuestion('a'), obsQuestion('b')]));
    expect(result.counts.questions).toMatchObject({ tp: 0, fp: 2, fn: 1, duplicates: 1, abstentions: 1 });
  });
  it('rejeita uma âncora repetida que reivindica posições e variantes distintas', () => {
    const r = ref([question('en', 0.1, 'INGLES'), question('es', 0.5, 'ESPANHOL')]);
    const p = observed([{ ...obsQuestion('a'), language: 'INGLES' },
      { ...obsQuestion('a', at(0.5)), language: 'ESPANHOL' }]);
    const result = compareReference(r, p);
    expect(result.counts.questions).toMatchObject({ tp: 0, fp: 2, fn: 2, duplicates: 2 });
    expect(result.issues.filter(issue => issue.reason === 'REPEATED_ANCHOR')).toHaveLength(2);
  });
  it('mantém alternativa ausente e seção sujeita a saturação nos denominadores pertinentes', () => {
    const r = { ...ref(), sections: [{ id: 'essay', at: at(0.1, 0.6), kind: 'ESSAY' as const }] };
    const result = compareReference(r, { ...observed([{ ...obsQuestion('q'), options: [] }]),
      omitted: { detectorEvidence: 1 } });
    expect(result.counts['option.label']).toMatchObject({ tp: 0, fn: 5, missing: 5 });
    expect(result.counts['option.order']).toMatchObject({ fp: 0, fn: 1, abstentions: 1 });
    expect(result.counts.sections).toMatchObject({ fn: 1, missing: 0, abstentions: 1 });
  });
  it('mantém abstenção linguística no denominador e a distingue de variante incorreta', () => {
    const r = ref([question('en', 0.1, 'INGLES'), question('es', 0.5, 'ESPANHOL')]);
    const p = observed([{ ...obsQuestion('a'), language: null, languageState: 'SUSPENDED' },
      { ...obsQuestion('b', at(0.5)), language: 'INGLES' }]);
    const result = compareReference(r, p);
    expect(result.counts.questions.tp).toBe(2);
    expect(result.counts['question.language.INGLES']).toMatchObject({ tp: 0, fp: 0, fn: 1, abstentions: 1 });
    expect(result.counts['question.language.ESPANHOL']).toMatchObject({ fp: 1, fn: 1, abstentions: 0 });
  });
  it('toma posição desconhecida e páginas não cobertas como não avaliáveis', () => {
    const result = compareReference(ref(), observed([obsQuestion('visible'), obsQuestion('pos', null),
      obsQuestion('unsampled', at(0.5, 0.2, 2))]));
    expect(result.counts.questions).toMatchObject({ tp: 1, fp: 0, notEvaluable: 2 });
  });
  it('não exclui silenciosamente uma região no denominador dos casos não avaliáveis', () => {
    const result = compareReference({ ...ref(), exclusions: [{ kind: 'questions', at: at(0.5), reason: 'ilegível' }] },
      observed([obsQuestion('ignored', at(0.5))]));
    expect(result.counts.questions).toMatchObject({ tp: 0, fp: 0, fn: 1, notEvaluable: 1, excludedRegions: 1, excluded: 1 });
  });
  it('separa acerto posicional, grafia e identidade divergente', () => {
    const p = observed([{ ...obsQuestion('q'), number: '002', language: 'INGLES' }]);
    const r = compareReference(ref(), p);
    expect(r.counts.questions).toMatchObject({ tp: 1, expected: 1, observed: 1 });
    expect(r.counts['question.identity']).toMatchObject({ tp: 0, fp: 1, fn: 1 });
  });
  it('conserva variantes coincidentes com âncoras distintas', () => {
    const r = ref([question('en', 0.1, 'INGLES'), question('es', 0.5, 'ESPANHOL')]);
    const p = observed([{ ...obsQuestion('en'), number: '01', language: 'INGLES' },
      { ...obsQuestion('es', at(0.5)), language: 'ESPANHOL' }]);
    const result = compareReference(r, p);
    expect(result.counts).toMatchObject({
      questions: { tp: 2 }, 'question.identity': { tp: 2 }, 'question.spelling': { tp: 1, fn: 1 },
    });
    expect(result.numberCollisions).toEqual({ crossVariant: 1, repeatedClassification: 0, withUncertainty: 0 });
  });
  it('conta duplicidades observáveis fora da cobertura ou sem geometria sem produzir FP', () => {
    const result = compareReference(ref(), observed([obsQuestion('dupe', at(0.1, 0.2, 2)), obsQuestion('dupe', null)]));
    expect(result.counts.questions).toMatchObject({ tp: 0, fp: 0, fn: 1, notEvaluable: 2 });
    expect(result.integrity.questions).toEqual({ repeatedAnchors: 1, repeatedRecords: 2 });
    expect(result.reasonTotals).toMatchObject({ 'questions.OUTSIDE_COVERAGE': 1, 'questions.POSITION_UNASSESSABLE': 1 });
  });
  it('conserva caixas semiabertas na fronteira de células do índice espacial', () => {
    const position = { page: 1, left: 0.125, top: 0.125, right: 0.25, bottom: 0.25 };
    const r = ref([{ ...question('q'), at: position }]);
    const hit = { ...position, left: 0.12, right: 0.14 };
    const miss = { ...position, top: 0.24, bottom: 0.26 };
    expect(compareReference(r, observed([obsQuestion('q', hit)])).counts.questions.tp).toBe(1);
    expect(compareReference(r, observed([obsQuestion('q', miss)])).counts.questions).toMatchObject({ fp: 1, fn: 1 });
  });
  it('preserva o conflito após saturar os detalhes, independentemente da ordem de entrada', () => {
    const predictions = [...Array.from({ length: 510 }, (_, i) => obsQuestion('outside-' + i, at(0.5, 0.2, 2))),
      obsQuestion('a'), obsQuestion('b')];
    const result = compareReference(ref(), observed(predictions));
    expect(result.issues).toHaveLength(500);
    expect(result.omittedIssues).toBeGreaterThan(0);
    expect(result.reasonTotals['questions.COMPETING_PREDICTIONS']).toBe(2);
    expect(result.counts.questions).toMatchObject({ fp: 2, fn: 1, abstentions: 1 });
    expect(compareReference(ref(), observed([...predictions].reverse())).counts).toEqual(result.counts);
  });
  it('expõe denominadores integral e condicional apenas para listas declaradas', () => {
    const absent = { ...question('absent', 0.4), number: '002' };
    const unknownOptions = { ...question('unknown-options', 0.7), number: '003', options: undefined,
      optionsUnavailable: 'Opções ainda não inspecionadas' };
    const result = compareReference(ref([question('q'), absent, unknownOptions]), observed([{ ...obsQuestion('q'), options: [] }]));
    expect(result.counts['option.label']).toMatchObject({ expected: 5, fn: 5, observed: 0 });
    expect(result.counts['option.label.integral']).toMatchObject({ expected: 10, fn: 10, observed: 0, withoutReference: 1 });
    expect(result.labelEvidence).toEqual({ schematic: 10, declaredReviewed: 0, unavailable: 1 });
  });
  it('preserva abstenção e aplicabilidade sem consultar a referência', () => {
    expect(observedLanguage({ kind: 'OBJECTIVE_CANDIDATE', area: null, day: null }, undefined))
      .toEqual({ language: null, languageState: 'APPLICABILITY_UNKNOWN' });
    expect(observedLanguage({ kind: 'OBJECTIVE_CANDIDATE', area: 'NATUREZA', day: 2 }, undefined))
      .toEqual({ language: 'NOT_APPLICABLE', languageState: 'NOT_APPLICABLE' });
    expect(observedLanguage({ kind: 'FOREIGN_LANGUAGE_PENDING', area: null, day: null },
      { language: null, status: 'CONTRADICTORY' })).toEqual({ language: null, languageState: 'CONTRADICTORY' });
  });
  it('isola a saturação por fase e preserva conflitos tardios em uma seleção direcionada', () => {
    const supplementary = '😀xy';
    const start = '😀'.length;
    const input = [
      ...Array.from({ length: 20 }, (_, index) => ({ stage: 'spatial', code: 'NOTE', page: 1, block: 'b', sourceIndex: index })),
      { stage: 'spatial', code: 'DUPLICATE', page: 1, block: 'b', anchor: 'late' },
      { stage: 'ownership', code: 'BODY', page: 1, block: 'b', range: { start, end: supplementary.length } },
      { stage: 'ownership', code: 'BODY', page: 2, block: 'other' },
    ];
    const project = (records: typeof input) => {
      const retained = retainByPhase(['spatial', 'ownership'], 10, { page: 1, block: 'b' });
      records.forEach(record => retained.add(record));
      return retained.result();
    };
    const result = project(input);
    expect(result.records.map(item => item.code)).toContain('DUPLICATE');
    const range = result.records.find(item => item.range)?.range;
    expect(range).toEqual({ start: 2, end: 4 });
    expect(supplementary.slice(range?.start, range?.end)).toBe('xy');
    expect(result.coverage).toMatchObject({
      spatial: { observed: 21, retained: 5, omitted: 16, outsideSelection: 0, capacity: 16, criticalOmittedByCapacity: 0 },
      ownership: { observed: 2, retained: 1, omitted: 1, outsideSelection: 1, capacity: 0, criticalOmittedByCapacity: 0 },
    });
    expect(project([...input].reverse())).toEqual(result);
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });
  it.each([
    { number: '002', language: 'NOT_APPLICABLE', state: 'rejected', fp: 1, abstentions: 0 },
    { number: '001', language: 'INGLES', state: 'rejected', fp: 1, abstentions: 0 },
    { number: '001', language: null, state: 'indeterminate', fp: 0, abstentions: 1 },
    { number: '002', language: 'ESPANHOL', state: 'rejected', fp: 1, abstentions: 0 },
  ])('qualifica a identidade antes de creditar alternativas e vínculos %#', ({ number, language, state, fp, abstentions }) => {
    const r = { ...ref(),
      contexts: [{ id: 'context', at: at(0.1, 0.1), body: text('contexto'), targets: [{ question: 'q1', linguisticCompatibility: 'COMPATIBLE' as const }] }],
      exclusions: [{ kind: 'questions' as const, at: at(0.6), reason: 'Exclusão sintética' }],
    };
    const p = { ...observed([
      ...Array.from({ length: 505 }, (_, i) => obsQuestion('out-' + i, at(0.6, 0.2, 2))),
      { ...obsQuestion('target'), number, language }, obsQuestion('excluded', at(0.6)),
    ]), contexts: [{ at: at(0.1, 0.1), anchor: 'ctx', body: text('contexto'), pages: [], delimiter: 'QUESTION',
      targets: [{ anchor: 'target', linguisticCompatibility: 'COMPATIBLE' }], unresolvedTargets: 0 }] };
    const result = compareReference(r, p);
    expect(result.identityStates[state as 'rejected' | 'indeterminate']).toBe(1);
    expect(result.counts['context.links.position'].tp).toBe(1);
    expect(result.counts['context.links']).toMatchObject({ tp: 0, fp, fn: 1, abstentions });
    expect(result.counts['context.linguistic-compatibility']).toMatchObject({ tp: 0, fn: 1 });
    expect(result.counts['option.label.integral'].tp).toBe(5);
    expect(result.counts['option.label.integral.identity']).toMatchObject({ tp: 0, fn: 5, abstentions: abstentions * 5 });
    expect(result.counts.questions).toMatchObject({ observed: 507, notEvaluable: 506,
      outsideCoverage: 505, excludedRegions: 1, excluded: 1 });
    expect(result.omittedIssues).toBeGreaterThan(0);
  });

  it('separa regiões excluídas de previsões e reconcilia a elegibilidade', () => {
    const r = { ...ref(), exclusions: [{ kind: 'questions' as const, at: at(0.5), reason: 'sem referência' }] };
    const noPredictions = compareReference(r, observed([]));
    expect(noPredictions.counts.questions).toMatchObject({ excludedRegions: 1, excluded: 0, notEvaluable: 0 });
    const result = compareReference(r, observed([obsQuestion('hit'), obsQuestion('one', at(0.5)),
      obsQuestion('two', at(0.51)), obsQuestion('none', null), obsQuestion('outside', at(0.5, 0.2, 2))]));
    expect(summarize(result.counts.questions)).toMatchObject({
      observed: 5, eligibleObserved: 1, notEvaluable: 4, excluded: 2, excludedRegions: 1,
      positionUnavailable: 1, outsideCoverage: 1,
    });
  });

  it('marca erro de vínculo mesmo com as duas identidades confirmadas', () => {
    const r = withLinkCoverage({ ...ref([question('q1'), { ...question('q2', 0.5), number: '002' }]),
      contexts: [{ id: 'context', at: at(0.1, 0.1), body: text('contexto'), targets: [{ question: 'q1' }] }] }, 'COMPLETE');
    const p = { ...observed([obsQuestion('first'), { ...obsQuestion('second', at(0.5)), number: '002' }]),
      contexts: [{ at: at(0.1, 0.1), anchor: 'ctx', body: text('contexto'), pages: [], delimiter: 'QUESTION',
        targets: [{ anchor: 'second', linguisticCompatibility: 'COMPATIBLE' }], unresolvedTargets: 0 }] };
    const result = compareReference(r, p);
    expect(result.counts['question.identity'].tp).toBe(2);
    expect(result.counts['context.links']).toMatchObject({ tp: 0, fp: 1, fn: 1 });
  });

  it('aceita NFC e espaçamento, preservando hífen, acento, ordem e sinais', () => {
    expect(textHashes(' á\n + 1 ').normalized).toBe(textHashes('á + 1').normalized);
    expect(textHashes(' á\n + 1 ').exact).not.toBe(textHashes('á + 1').exact);
    for (const variant of ['a + 1', 'á - 1', '1 + á', 'á+1']) {
      expect(textHashes(variant).normalized).not.toBe(textHashes('á + 1').normalized);
    }
  });
  it('separa fidelidade exata, normalização e proveniência aproximada dos fragmentos', () => {
    const r = ref([{ ...question('q'), statement: text('Um texto.') }]);
    const result = compareReference(r, observed([{ ...obsQuestion('q'), statement: text('Um\ntexto.', at(0.5)) }]));
    expect(result.counts['statement.exact'].fn).toBe(1);
    expect(result.counts['statement.normalized'].tp).toBe(1);
    expect(result.counts['statement.geometric-proximity'].fp).toBe(1);
  });
  it('trata texto truncado como abstenção e conserva diagnósticos de opção repetida ou fora de ordem', () => {
    const r = ref([{ ...question('q'), statement: text('Enunciado.') }]);
    const q = obsQuestion('q');
    const p = observed([{ ...q, statement: { ...q.statement, omitted: 3 },
      options: [q.options[2], q.options[0], q.options[0], ...q.options.slice(3)] }]);
    const result = compareReference(r, p);
    expect(result.counts['statement.normalized']).toMatchObject({ tp: 0, fn: 1, abstentions: 1 });
    expect(result.counts['option.order'].fn).toBe(1);
    expect(result.counts['option.label']).toMatchObject({ tp: 4, fp: 1, fn: 1, duplicates: 1 });
  });
  it('mede vínculo documental e pendência linguística por âncora e mantém visuais não observáveis', () => {
    const r = { ...ref(),
      visuals: [{ id: 'image', at: at(0.1, 0.7), kind: 'IMAGE' as const, question: 'q1' }],
      contexts: [{ id: 'ctx', at: at(0.1, 0.1), body: text('Contexto.'), targets: [{ question: 'q1', linguisticCompatibility: 'COMPATIBLE' as const }] }],
    };
    const p = { ...observed(), contexts: [{ anchor: 'ctx', at: at(0.1, 0.1), body: text('Contexto.'),
      pages: [], delimiter: 'QUESTION', targets: [{ anchor: 'q', linguisticCompatibility: 'PENDING' }], unresolvedTargets: 0 }] };
    const before = structuredClone([r, p]);
    const result = compareReference(r, p);
    expect(result.counts['context.links'].tp).toBe(1);
    expect(result.counts['context.linguistic-compatibility']).toMatchObject({ fp: 0, fn: 1, abstentions: 1 });
    expect(result.counts['visual.exact-owner']).toMatchObject({ tp: 0, referenceNotEvaluable: 1 });
    expect(compareReference(r, p)).toEqual(result);
    expect([r, p]).toEqual(before);
  });

  const contextAt = at(0.1, 0.1);
  const goldContext: Reference['contexts'][number] = {
    id: 'ctx', at: contextAt, body: text('Corpo de referência.', contextAt), delimiter: 'QUESTION',
    targets: [{ question: 'q1', linguisticCompatibility: 'COMPATIBLE' }],
  };
  const actualContext: Observation['contexts'][number] = {
    anchor: 'ctx-observed', at: contextAt, body: text('Corpo de referência.', contextAt),
    pages: [], delimiter: 'QUESTION', targets: [{ anchor: 'p1', linguisticCompatibility: 'COMPATIBLE' }],
    unresolvedTargets: 0,
  };

  const targets091to093 = ['091', '092', '093'].map((number, i) =>
    ({ ...question('q' + number, (i + 1) / 5), number }));
  const predicted091to093 = targets091to093.map(({ id, at, number }) => ({ ...obsQuestion(id, at), number }));
  const edges = targets091to093.map(({ id }) => ({ anchor: id, linguisticCompatibility: 'NOT_APPLICABLE' }));
  const linkReference = (annotateExtra: boolean) => ({
    ...ref(targets091to093.slice(0, annotateExtra ? 3 : 2)),
    contexts: [{ ...goldContext, body: { ...textHashes('Corpo de referência.'), sources: [contextAt] },
      targets: [{ question: 'q091' }, { question: 'q092' }] }],
  });
  const expectLinkPrecision = (result: ReturnType<typeof compareReference>, tp: number, fp: number, fn: number, notEvaluable: number) => {
    for (const key of ['context.links', 'context.links.integral']) {
      const metric = summarize(result.counts[key]);
      expect(metric).toMatchObject({ expected: 2, tp, fp, fn, notEvaluable,
        precision: { numerator: tp, denominator: tp + fp, value: tp + fp ? tp / (tp + fp) : null } });
      expect(metric.expected).toBe(metric.tp + metric.fn);
      expect(metric.observed).toBe(metric.tp + metric.fp + metric.notEvaluable);
    }
  };

  it.each([false, true])('mede o extra demonstrável com ou sem anotação individual %#', annotateExtra => {
    const reference = validateReference(document, withLinkCoverage(linkReference(annotateExtra), 'COMPLETE'));
    for (const reverse of [false, true]) {
      const questions = reverse ? [...predicted091to093].reverse() : predicted091to093;
      const targets = reverse ? [...edges].reverse() : edges;
      const result = compareReference({ ...reference, questions: reverse ? [...reference.questions].reverse() : reference.questions },
        { ...observed(questions), contexts: [{ ...actualContext, targets }] });
      expectLinkPrecision(result, 2, 1, 0, 0);
      expect(result.reasonTotals['context.links.integral.UNEXPECTED_RELATION_OUTSIDE_COMPLETE_LIST']).toBe(1);
    }
  });

  it.each([false, true])('mantém extras não avaliáveis com cobertura parcial ou histórica %#', annotateExtra => {
    const historical = linkReference(annotateExtra);
    for (const input of [historical, withLinkCoverage(historical, 'PARTIAL')]) {
      const reference = validateReference(document, input);
      const result = compareReference(reference, { ...observed(predicted091to093), contexts: [{ ...actualContext, targets: edges }] });
      expectLinkPrecision(result, 2, 0, 0, 1);
      expect(result.reasonTotals['context.links.UNEXPECTED_RELATION_COVERAGE_UNPROVEN']).toBe(1);
    }
  });

  it('exige versão, lista declarada e procedência adequada para atribuir cobertura completa', () => {
    const reference = withLinkCoverage(linkReference(false), 'COMPLETE');
    const invalid = [
      { ...reference, protocol: 'ENEM-OFFICIAL-4' },
      { ...reference, contexts: [{ ...reference.contexts[0], targets: undefined }] },
      { ...reference, provenance: { ...reference.provenance, state: 'AUXILIARY' } },
    ];
    for (const input of invalid) expect(() => validateReference(document, input)).toThrow('REFERENCE_CONTEXT_TARGET_COVERAGE_INVALID');
    expect(() => validateReference(document, { ...reference, protocol: 'ENEM-OFFICIAL-4',
      contexts: reference.contexts.map(({ targetsCoverage, ...context }) => context) })).not.toThrow();
  });

  it.each([
    { name: 'marcador sem número', candidates: [{ ...predicted091to093[2], number: null }] },
    { name: 'mesma numeração e variante indeterminada', candidates: [{ ...predicted091to093[2], number: '091',
      language: null, languageState: 'AMBIGUOUS' }] },
    { name: 'mesma identidade com âncora distinta', candidates: [{ ...predicted091to093[2], number: '091' }] },
    { name: 'âncora repetida', candidates: [predicted091to093[2], predicted091to093[2]] },
    { name: 'sem localização', candidates: [{ ...predicted091to093[2], at: null }] },
    { name: 'marcador sobreposto ao esperado', candidates: [{ ...predicted091to093[2], at: { ...targets091to093[0].at,
      left: targets091to093[0].at.right - 0.002, right: targets091to093[0].at.right + 0.03 } }] },
  ])('preserva a incerteza de um extra em lista completa com $name', ({ candidates }) => {
    const result = compareReference(withLinkCoverage(linkReference(false), 'COMPLETE'), {
      ...observed([...predicted091to093.slice(0, 2), ...candidates]), contexts: [{ ...actualContext, targets: edges }],
    });
    expectLinkPrecision(result, 2, 0, 0, 1);
    expect(result.reasonTotals['context.links.UNEXPECTED_RELATION_TARGET_INDETERMINATE']).toBe(1);
  });

  it('usa variante resolvida para distinguir números coincidentes sem alterar a unidade esperada', () => {
    const initial = withLinkCoverage(linkReference(false), 'COMPLETE');
    const reference = { ...initial,
      questions: [{ ...initial.questions[0], language: 'INGLES' as const }, initial.questions[1]] };
    const questions = [
      { ...predicted091to093[0], language: 'INGLES', languageState: 'RESOLVED' },
      predicted091to093[1], { ...predicted091to093[2], number: '091', language: 'ESPANHOL', languageState: 'RESOLVED' },
    ];
    const result = compareReference(validateReference(document, reference),
      { ...observed(questions), contexts: [{ ...actualContext, targets: edges }] });
    expectLinkPrecision(result, 2, 1, 0, 0);
    expect(result.numberCollisions.crossVariant).toBe(1);
  });

  it('mantém contradições demonstradas e conta cada previsão duplicada uma vez', () => {
    const reference = withLinkCoverage(linkReference(true), 'COMPLETE');
    const predictions = [{ ...actualContext, targets: [edges[0], edges[0], edges[2], edges[2]] }];
    const duplicated = compareReference(reference, { ...observed(predicted091to093), contexts: predictions });
    expectLinkPrecision(duplicated, 1, 3, 1, 0);
    expect(duplicated.counts['context.links.integral'].duplicates).toBe(2);
    const rejected = compareReference(reference, {
      ...observed([...predicted091to093.slice(0, 2), { ...predicted091to093[2], number: '105' }]),
      contexts: [{ ...actualContext, targets: edges, body: { ...actualContext.body, omitted: 1 } }],
    });
    expectLinkPrecision(rejected, 0, 1, 2, 2);
    expect(rejected.reasonTotals['context.links.UNEXPECTED_RELATION_REJECTED_ENDPOINT']).toBe(1);
    const unknownOrigin = compareReference(reference, { ...observed(predicted091to093),
      contexts: [{ ...actualContext, targets: edges, body: { ...actualContext.body, omitted: 1 } }] });
    expectLinkPrecision(unknownOrigin, 0, 0, 2, 3);
    const rejectedOrigin = compareReference(reference, { ...observed(predicted091to093.slice(0, 2)),
      contexts: [{ ...actualContext, targets: edges, body: text('Outra origem.') }] });
    expectLinkPrecision(rejectedOrigin, 0, 3, 2, 0);
  });

  it.each([
    { body: 'Corpo  de referência.', omitted: 0, delimiter: 'QUESTION', state: 'CONFIRMED', tp: 1, fp: 0, abstentions: 0 },
    { body: 'Outra origem.', omitted: 0, delimiter: 'QUESTION', state: 'REJECTED', tp: 0, fp: 1, abstentions: 0 },
    { body: 'Corpo de referência.', omitted: 0, delimiter: 'EXPLICIT_END', state: 'REJECTED', tp: 0, fp: 1, abstentions: 0 },
    { body: 'Corpo truncado.', omitted: 1, delimiter: 'QUESTION', state: 'INDETERMINATE', tp: 0, fp: 0, abstentions: 1 },
  ] as const)('qualifica a origem por conteúdo corroborado e delimitador %s', item => {
    const result = compareReference({ ...ref(), contexts: [goldContext] }, {
      ...observed([obsQuestion('p1')]), contexts: [{ ...actualContext,
        body: { ...text(item.body, contextAt), omitted: item.omitted }, delimiter: item.delimiter }],
    });
    expect(result.originStates[item.state]).toBe(1);
    expect(result.counts['context.links.position'].tp).toBe(1);
    expect(result.counts['context.links.integral']).toMatchObject({
      expected: 1, tp: item.tp, fp: item.fp, fn: 1 - item.tp, abstentions: item.abstentions,
    });
    expect(result.counts['context.linguistic-compatibility.integral'].tp).toBe(item.tp);
  });

  it.each([false, true])('preserva dois vínculos de variantes coincidentes com origem truncada ou rejeitada %#', rejected => {
    const contexts = [{ ...goldContext, targets: [...goldContext.targets!, { question: 'q2', linguisticCompatibility: 'COMPATIBLE' as const }] }];
    const questions = [question('q1', 0.1, 'INGLES'), question('q2', 0.5, 'ESPANHOL')];
    const predictions = [
      { ...obsQuestion('p1'), language: 'INGLES' }, { ...obsQuestion('p2', at(0.5)), language: rejected ? null : 'ESPANHOL' },
    ];
    const result = compareReference({ ...ref(questions), contexts }, {
      ...observed(predictions.reverse()), contexts: [{ ...actualContext,
        body: { ...actualContext.body, omitted: 1 }, delimiter: rejected ? 'INTERRUPTION' : 'QUESTION',
        targets: [...actualContext.targets, { anchor: 'p2', linguisticCompatibility: 'COMPATIBLE' }].reverse(),
      }],
    });
    expect(result.counts['context.links.integral']).toMatchObject({
      expected: 2, tp: 0, fn: 2, fp: rejected ? 2 : 0, abstentions: rejected ? 0 : 2,
    });
    if (rejected) expect(result.reasonTotals).toMatchObject({
      'context.origin.DELIMITER_MISMATCH': 1, 'context.origin.BODY_TRUNCATED': 1,
      'context.links.integral.TARGET_INDETERMINATE': 1,
    });
  });

  it('trata referência esquemática ou auxiliar e vínculo sem compatibilidade anotada', () => {
    for (const origin of [{ ...goldContext, body: undefined }, goldContext]) {
      const reference = { ...ref(), provenance: { ...ref().provenance, state: 'AUXILIARY' as const },
        contexts: [{ ...origin, targets: [{ question: 'q1' }] }] };
      const result = compareReference(reference, { ...observed([obsQuestion('p1')]), contexts: [actualContext] });
      expect(result.originStates.INDETERMINATE).toBe(1);
      expect(result.counts['context.links.integral']).toMatchObject({ expected: 1, fn: 1, abstentions: 1 });
      expect(result.counts['context.linguistic-compatibility.integral'])
        .toMatchObject({ tp: 0, fn: 0, referenceNotEvaluable: 1, observed: 1, notEvaluable: 1 });
    }
  });

  it('conserva vínculos integrais para origem ausente, deslocada, concorrente e fora da cobertura', () => {
    const q2 = { ...question('q2', 0.5), number: '002' };
    const missing = { ...goldContext, id: 'missing-origin', at: at(0.5, 0.1), targets: [
      ...goldContext.targets!, { question: 'q2', linguisticCompatibility: 'COMPATIBLE' as const },
    ] };
    const reference = { ...ref([question('q1'), q2]), contexts: [goldContext, missing],
      coverage: { ...ref().coverage, contexts: [1] } };
    const outside = { ...actualContext, at: at(0.1, 0.1, 2), anchor: 'outside' };
    const shifted = { ...actualContext, at: at(0.8, 0.1), anchor: 'shifted' };
    for (const origins of [[], [actualContext], [actualContext, shifted, outside],
      [actualContext, { ...actualContext, anchor: 'competing' }]]) {
      const result = compareReference(reference, { ...observed([obsQuestion('p1')]), contexts: origins });
      const hit = Number(origins.includes(actualContext) && !origins.some(x => x.anchor === 'competing'));
      const integral = result.counts['context.links.integral'];
      expect(integral).toMatchObject({ expected: 3, tp: hit, fn: 3 - hit });
      expect(result.counts['context.links'].expected).toBe(hit);
      expect(result.counts['context.linguistic-compatibility.integral'].expected).toBe(3);
      expect(integral.observed).toBe(integral.tp + integral.fp + integral.notEvaluable);
      const reversed = compareReference({ ...reference, contexts: [...reference.contexts].reverse() },
        { ...observed([obsQuestion('p1')]), contexts: [...origins].reverse() });
      expect(reversed.counts).toEqual(result.counts);
    }
  });

  it('preserva conflito de compatibilidade independentemente da ordem e da retenção', () => {
    const reference = { ...ref(), contexts: [goldContext] };
    const predictions = [obsQuestion('p1'), ...Array.from({ length: 505 }, (_, i) => obsQuestion('filler-' + i, null))];
    const conflict = { anchor: 'p1', linguisticCompatibility: 'INCOMPATIBLE' };
    const compatible = actualContext.targets[0];
    for (const targets of [[compatible, conflict], [conflict, compatible], [compatible, compatible]]) {
      const result = compareReference(reference, { ...observed(predictions), contexts: [{ ...actualContext, targets }] });
      const conflicting = targets.includes(conflict);
      expect(result.omittedIssues).toBeGreaterThan(0);
      expect(result.counts['context.links.integral']).toMatchObject({ tp: 1, fp: 1, duplicates: 1 });
      expect(result.counts['context.linguistic-compatibility.integral']).toMatchObject(
        conflicting ? { tp: 0, fn: 1, abstentions: 1, notEvaluable: 1 } : { tp: 1, fn: 0 });
      expect(result.reasonTotals['context.linguistic-compatibility.integral.CONFLICTING_COMPATIBILITY'])
        .toBe(conflicting ? 1 : undefined);
    }
  });
});

describe('executor e congelamento', () => {
  const dirs: string[] = [];
  afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });
  const root = async () => {
    const dir = await mkdtemp(join(tmpdir(), 'enem-validation-test-'));
    dirs.push(dir);
    return dir;
  };
  const run = async (dir: string, documents: CorpusDocument[] = [document]) =>
    runEvaluation({ root: dir, manifest: manifest(documents), partition: 'development', identity });

  const pdfLines = (lines: string[]) => 'BT /F1 12 Tf ' + lines.map((line, index) =>
    '1 0 0 1 50 ' + (740 - index * 17) + ' Tm (' + line.replace(/[()]/g, '\\$&') + ') Tj ').join('') + 'ET';
  const contextHeading = 'Texto para as questoes 10 e 99.';
  const contextBody = 'Corpo experimental.';
  const contextQuestion = 'Questao 010. Texto principal.';

  it('propaga relações observadas em PDFs sintéticos e preserva a precisão micro, macro e a cobertura', async () => {
    const dir = await root();
    const corpus = async (id: string, lines: string[]) => {
      const bytes = buildPdfFromTextStreams([pdfLines(lines)]);
      const doc = { ...document, id, url: document.url.replace('fixture', id), day: 2 as const,
        pages: 1, bytes: bytes.length, sha256: sha256(bytes) };
      await writeFile(join(dir, id + '.pdf'), bytes);
      return { doc, bytes };
    };
    const fixture = (heading: string) => ['ENEM', 'DIA 2', 'CIENCIAS DA NATUREZA E SUAS TECNOLOGIAS',
      heading, 'Corpo comparavel.', 'Questao 091. Primeira.', 'Questao 092. Segunda.', 'Questao 093. Terceira.'];
    const extra = await corpus('extra', fixture('Texto para as questoes 91, 92 e 93.'));
    const clean = await corpus('clean', fixture('Texto para as questoes 91 e 92.'));
    const withoutReference = await corpus('unannotated', ['Material sem anotacao.']);
    const absent = { ...document, id: 'missing', url: document.url.replace('fixture', 'missing'), sha256: sha256('missing') };
    const targetBoxes = [
      { page: 1, left: 0.075, right: 0.24, top: 0.164, bottom: 0.182 },
      { page: 1, left: 0.075, right: 0.24, top: 0.185, bottom: 0.200 },
      { page: 1, left: 0.075, right: 0.24, top: 0.204, bottom: 0.222 },
    ];
    const makeReference = (doc: CorpusDocument, annotateExtra: boolean) => validateReference(doc, withLinkCoverage({
      ...ref(targetBoxes.slice(0, annotateExtra ? 3 : 2).map((box, i) => ({
        ...question('q' + (91 + i)), at: box, number: '0' + (91 + i),
      }))),
      document: doc.id, pdfSha256: doc.sha256, coverage: { ...ref().coverage, questions: [], contexts: [1] },
      contexts: [{ id: 'ctx', at: { page: 1, left: 0.075, right: 0.29, top: 0.120, bottom: 0.137 },
        body: { ...textHashes('Corpo comparavel.'), sources: [{ page: 1, left: 0.075, right: 0.3, top: 0.142, bottom: 0.16 }] },
        delimiter: 'QUESTION', targets: [{ question: 'q91' }, { question: 'q92' }] }],
    }, 'COMPLETE'));
    const predictionWithExtra = await observeDocument(extra.doc, extra.bytes);
    const predictionClean = await observeDocument(clean.doc, clean.bytes);
    expect(predictionWithExtra.contexts[0].targets.map(target => target.anchor))
      .toEqual(predictionWithExtra.questions.map(question => question.anchor));
    expect(predictionClean.contexts[0].targets).toHaveLength(2);
    const injected = { ...predictionClean, contexts: [{ ...predictionClean.contexts[0],
      targets: [...predictionClean.contexts[0].targets,
        { anchor: predictionClean.questions[2].anchor, linguisticCompatibility: 'NOT_APPLICABLE' }] }] };
    expect(summarize(compareReference(makeReference(clean.doc, false), injected).counts['context.links.integral']).precision)
      .toEqual({ numerator: 2, denominator: 3, value: 2 / 3 });
    const store = (doc: CorpusDocument, annotateExtra: boolean) =>
      writeFile(join(dir, doc.id + '.reference.json'), JSON.stringify(makeReference(doc, annotateExtra)));
    await store(clean.doc, false);
    for (const annotateExtra of [false, true]) {
      await store(extra.doc, annotateExtra);
      const [one, two] = [await run(dir, [extra.doc, withoutReference.doc, absent]),
        await run(dir, [absent, withoutReference.doc, clean.doc, extra.doc])];
      for (const name of ['context.links', 'context.links.integral']) {
        const single = one.byPartition.metrics[name];
        const multiple = two.byPartition.metrics[name];
        expect(single.micro.precision).toEqual({ numerator: 2, denominator: 3, value: 2 / 3 });
        expect(single.macro.precision).toEqual({ numerator: 2 / 3, denominator: 1, value: 2 / 3 });
        expect(single.documentCoverage).toEqual({ numerator: 1, denominator: 3, value: 1 / 3 });
        expect(multiple.micro.precision).toEqual({ numerator: 4, denominator: 5, value: 4 / 5 });
        expect(multiple.macro.precision.denominator).toBe(2);
        expect(multiple.macro.precision.value).toBeCloseTo(5 / 6);
        expect(multiple.documentCoverage).toEqual({ numerator: 2, denominator: 4, value: 1 / 2 });
      }
    }
  });

  it('publica origem, fechamento e fronteira de contexto com localizações distintas', async () => {
    const inspect = (pages: string[][], selector?: { page: number }) => {
      const bytes = buildPdfFromTextStreams(pages.map(pdfLines));
      return observeDocument({ ...document, pages: pages.length, bytes: bytes.length, sha256: sha256(bytes) }, bytes, selector);
    };
    const single = await inspect([[contextHeading, contextBody, contextQuestion, 'Questao 011. Fim.']]);
    const origin = single.trace?.find(row => row.stage === 'contexts' && row.end === 'QUESTION');
    expect(origin).toMatchObject({ page: 1, line: 'p1-l0', range: { start: 0, end: contextHeading.length },
      ending: { page: 1, line: 'p1-l2', range: { start: 0, end: contextQuestion.length } } });
    expect(single.trace).toContainEqual(expect.objectContaining({ stage: 'context-targets', number: 99, code: 'NOT_FOUND' }));
    const open = await inspect([[contextHeading, contextBody]]);
    expect(open.trace).toContainEqual(expect.objectContaining({ stage: 'contexts', end: 'DOCUMENT_END', ending: null }));
    const pages = [[contextHeading, contextBody], [contextQuestion]];
    const full = await inspect(pages);
    const focused = await inspect(pages, { page: 2 });
    expect(focused.trace).toContainEqual(expect.objectContaining({ stage: 'contexts', page: 1, end: 'INTERRUPTION',
      ending: expect.objectContaining({ page: 2, line: 'p2-l0' }) }));
    expect(focused.trace).toContainEqual(expect.objectContaining({ stage: 'context-boundaries', from: 1, to: 2,
      origin: 'MULTIPAGE', reason: 'INSUFFICIENT_CONTEXT_EVIDENCE' }));
    expect(focused.questions).toEqual(full.questions);
    expect(focused.contexts).toEqual(full.contexts);
    expect(focused.diagnosticTotals).toEqual(full.diagnosticTotals);
  });

  it('reconcilia omissões críticas por código, inclusive fora da seleção', () => {
    const inputs = [
      { stage: 'context-targets', code: 'NOT_FOUND', page: 1, anchor: 'a' },
      { stage: 'context-targets', code: 'NOT_FOUND', page: 2, anchor: 'b' },
      { stage: 'context-targets', code: 'CONTRADICTORY', page: 1, anchor: 'c' },
      { stage: 'context-targets', code: 'AMBIGUOUS', page: 1, anchor: 'z' },
      ...Array.from({ length: 5 }, (_, i) => ({ stage: 'context-targets', code: 'RESOLVED', page: 1, anchor: String(i) })),
    ];
    const collect = (records: typeof inputs) => {
      const result = retainByPhase(['context-targets', 'empty'], 10, { page: 1 });
      records.forEach(result.add);
      return result.result();
    };
    const result = collect(inputs);
    expect(result.coverage['context-targets']).toMatchObject({
      observed: 9, retained: 5, omitted: 4, outsideSelection: 1, capacity: 3, criticalOmittedByCapacity: 2,
      byCode: {
        AMBIGUOUS: { observed: 1, criticalRetained: 1, criticalOmittedByCapacity: 0 },
        CONTRADICTORY: { observed: 1, criticalOmittedByCapacity: 1 },
        NOT_FOUND: { observed: 2, criticalOutsideSelection: 1, criticalOmittedByCapacity: 1 },
      },
    });
    expect(result.coverage.empty).toMatchObject({ observed: 0, retained: 0, omitted: 0 });
    expect(collect([...inputs].reverse())).toEqual(result);
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });

  it('mantém no agregado os vínculos de origem ausente diante de falha operacional', async () => {
    const dir = await root();
    const bytes = buildPdfFromTextStreams([pdfLines(['Material avulso de teste.'])]);
    const doc = { ...document, pages: 1, bytes: bytes.length, sha256: sha256(bytes) };
    await writeFile(join(dir, 'fixture.pdf'), bytes);
    await writeFile(join(dir, 'fixture.reference.json'), JSON.stringify({
      ...ref(), pdfSha256: doc.sha256, contexts: [{ id: 'ctx', at: at(0.2, 0.4),
        targets: [{ question: 'q1', linguisticCompatibility: 'COMPATIBLE' }] }],
    }));
    const absent = { ...document, id: 'missing', url: document.url.replace('fixture', 'missing'), sha256: sha256('missing') };
    for (const batch of [[doc, absent], [absent, doc]]) {
      const report = await run(dir, batch);
      expect(report).toMatchObject({ protocol: 'ENEM-OFFICIAL-5', complete: false, sufficiency: 'PARTIAL',
        metricDefinitions: { 'context.links.integral': 'ALL_DECLARED_LINKS_QUALIFIED_ENDPOINTS' },
        byPartition: { planned: 2, failed: 1, measured: 1 } });
      expect(report.byPartition.metrics['context.links.integral']).toMatchObject({
        micro: { expected: 1, fn: 1, missing: 1, recall: { denominator: 1, numerator: 0, value: 0 } },
        macro: { recall: { denominator: 1, value: 0 } },
        documentCoverage: { denominator: 2, numerator: 1 },
      });
      expect(report.byPartition.metrics['context.links'].micro.recall.value).toBeNull();
    }
  });

  it('registra PDF ausente e divergência de hash como falhas da aquisição', async () => {
    const dir = await root();
    const absent = await run(dir);
    expect(absent.complete).toBe(false);
    expect(absent.byPartition.metrics.questions).toMatchObject({
      micro: { precision: { denominator: 0, value: null } },
      documentCoverage: { denominator: 1, numerator: 0 },
    });
    expect(absent.documents[0].failure).toEqual({ stage: 'acquisition', code: 'ENOENT' });
    await writeFile(join(dir, 'fixture.pdf'), 'fakepdf');
    expect((await run(dir)).documents[0].failure).toEqual({ stage: 'acquisition', code: 'PDF_DIGEST_MISMATCH' });
  });
  it('reporta PDF malformado com hash correto como falha de processamento', async () => {
    const dir = await root();
    const bytes = Buffer.from('bad content');
    await writeFile(join(dir, 'fixture.pdf'), bytes);
    expect((await run(dir, [{ ...document, bytes: bytes.length, sha256: sha256(bytes) }])).documents[0].failure)
      .toEqual({ stage: 'pdf', code: 'INVALID_PDF' });
  });
  it('registra interrupção de lote e lista itens não processados', async () => {
    const report = await runEvaluation({ root: await root(), manifest: manifest(), partition: 'development',
      identity, checkpoint: () => { throw new EvaluationError('resources', 'RESOURCE_PAUSE'); } });
    expect(report).toMatchObject({ complete: false, interruption: 'RESOURCE_PAUSE', unprocessed: ['fixture'] });
  });
  it('exige política ancorada e mantém a entrada independente real fechada antes de ler referências', async () => {
    const dir = await root();
    const holdout = { ...document, id: 'holdout', group: 'year-2024', url: document.url + '3',
      year: 2024, partition: 'independent' as const, sha256: sha256('holdout') };
    const raw = manifest([document, holdout, { ...document, id: 'validation', year: 2023,
      group: 'year-2023', url: document.url + '2', partition: 'validation', sha256: sha256('validation') }]);
    const args = { root: dir, manifest: raw, partition: 'independent' as const, identity,
      checkpoint: () => { throw new Error('PDF reservado nunca deve ser alcançado'); } };
    const purpose = 'AUTHORIZE_INDEPENDENT_EVALUATION';
    const reference: Reference = { ...ref(), protocol: EVALUATION_PROTOCOL, document: 'holdout', pdfSha256: holdout.sha256,
      coverage: { ...ref().coverage, questions: [1, 2] },
      coverageEvidence: { scope: 'FULL', alternativeLabels: 'REVIEWED', procedure: hex },
      provenance: { state: 'HUMAN_VALIDATED', author: 'fixture-author', reviewer: 'fixture-review', reviewed: '2026-12-02',
        inspected: '2026-12-01', method: 'Exclusivamente sintético' } };
    const referenceHash = sha256(JSON.stringify(reference));
    const reviewer = generateKeyPairSync('ed25519');
    const authorizer = generateKeyPairSync('ed25519');
    const stranger = generateKeyPairSync('ed25519');
    const principal = (id: string, key: typeof reviewer, crlf = false) => ({
      id, fingerprint: sha256(key.publicKey.export({ type: 'spki', format: 'der' })),
      publicKey: key.publicKey.export({ type: 'spki', format: 'pem' }).toString().replace(/\n/g, crlf ? '\r\n' : '\n'),
    });
    const policyFor = (a = reviewer, b = authorizer) => Buffer.from(JSON.stringify({
      protocol: EVALUATION_PROTOCOL, purpose, partition: 'independent', evidenceProfile: 'REVIEW_ARTIFACT_SHA256',
      roles: { reviewer: principal('fixture-review', a), authorizer: principal('fixture-authorize', b, true) },
    }));
    const policy = policyFor();
    const trust = { policy, trustedDigest: sha256(policy) };
    const evidence = Buffer.from('Evidência exclusivamente sintética de teste');
    const snapshot = { protocol: EVALUATION_PROTOCOL, partition: 'independent', identity,
      manifest: sha256(raw), references: { holdout: referenceHash }, purpose, reviewEvidence: sha256(evidence),
      trustPolicy: trust.trustedDigest, reviewer: 'fixture-review', authorizer: 'fixture-authorize' };
    const authorize = (changes = {}, a = reviewer, b = authorizer) => {
      const bytes = Buffer.from(JSON.stringify({ ...snapshot, ...changes }));
      return { envelope: { payload: bytes.toString('base64'), reviewSignature: sign(null, bytes, a.privateKey).toString('base64'),
        authorizationSignature: sign(null, bytes, b.privateKey).toString('base64') }, evidence };
    };
    const auth = authorize();
    await expect(runEvaluation(args)).rejects.toThrow('INDEPENDENT_AUTHORIZATION_REQUIRED');
    await expect(runEvaluation({ ...args, authorization: auth })).rejects.toThrow('INDEPENDENT_TRUST_NOT_PROVISIONED');
    expect(() => verifyAuthorization(auth)).toThrow('INDEPENDENT_TRUST_NOT_PROVISIONED');
    expect(() => verifyAuthorization(authorize({}, stranger), trust)).toThrow('INDEPENDENT_SIGNATURE_INVALID');
    expect(() => verifyAuthorization(authorize({}, authorizer, reviewer), trust)).toThrow('INDEPENDENT_SIGNATURE_INVALID');
    const arbitraryPolicy = policyFor(stranger);
    expect(() => verifyAuthorization(authorize({ trustPolicy: sha256(arbitraryPolicy) }, stranger),
      { ...trust, policy: arbitraryPolicy })).toThrow('INDEPENDENT_POLICY_UNTRUSTED');
    const repeatedPolicy = policyFor(reviewer, reviewer);
    expect(() => verifyAuthorization(authorize({ trustPolicy: sha256(repeatedPolicy) }, reviewer, reviewer),
      { policy: repeatedPolicy, trustedDigest: sha256(repeatedPolicy) })).toThrow('INDEPENDENT_SIGNATURE_INVALID');
    expect(() => verifyAuthorization({ ...auth, evidence: Buffer.alloc(0) }, trust))
      .toThrow('INDEPENDENT_REVIEW_EVIDENCE_REQUIRED');
    expect(() => verifyAuthorization({ ...auth, envelope: { ...auth.envelope,
      payload: authorize({ manifest: sha256('alterado') }).envelope.payload } }, trust)).toThrow('INDEPENDENT_SIGNATURE_INVALID');
    for (const changes of [{ purpose: 'OTHER' }, { protocol: PROTOCOL }, { partition: 'validation' }]) {
      expect(() => verifyAuthorization(authorize(changes), trust)).toThrow();
    }
    const verified = verifyAuthorization(auth, trust);
    for (const key of ['runtime', 'implementation', 'parameters', 'protocolDocument', 'procedure'] as const) {
      expect(sameIdentity(verified.identity, { ...identity, [key]: sha256('Mudança ' + key) })).toBe(false);
    }
    expect(() => assertFrozenReference(verified, holdout.id, { reference, hash: referenceHash })).not.toThrow();
    expect(() => assertFrozenReference(verified, holdout.id, { reference, hash: sha256('alterado') })).toThrow('FREEZE_MISMATCH');
    expect(() => assertFrozenReference(verified, holdout.id, { reference: { ...reference, provenance: ref().provenance },
      hash: referenceHash })).toThrow('INDEPENDENT_HUMAN_REFERENCE_REQUIRED');
  });
  it('expõe falha parcial e ausência de referência sem confundir os denominadores', async () => {
    const dir = await root();
    const pdf = buildPdfFromTextStreams(['BT /F1 12 Tf 50 760 Td (Catalogo) Tj ET']);
    const doc = { ...document, pages: 1, bytes: pdf.length, sha256: sha256(pdf) };
    const second = buildPdfFromTextStreams(['BT /F1 12 Tf 50 760 Td (Controle) Tj ET']);
    const unknown = { ...doc, id: 'no-reference', url: doc.url + '2', bytes: second.length, sha256: sha256(second) };
    const failed = { ...doc, id: 'failed', url: doc.url + '3', sha256: sha256('failed') };
    await writeFile(join(dir, 'fixture.pdf'), pdf);
    await writeFile(join(dir, 'no-reference.pdf'), second);
    await writeFile(join(dir, 'fixture.reference.json'), JSON.stringify({ ...ref([]), pdfSha256: doc.sha256 }));
    const result = await run(dir, [doc, unknown, failed]);
    expect(result).toMatchObject({ protocol: EVALUATION_PROTOCOL, complete: false, sufficiency: 'PARTIAL',
      byPartition: { planned: 3, processed: 2, measured: 1, failed: 1, withoutSufficientReference: 3 } });
    expect(result.byPartition.metrics['recognition.status'].documentCoverage).toEqual({ numerator: 1, denominator: 3, value: 1 / 3 });
    expect(result.byPartition.exclusions).toEqual([
      { document: 'no-reference', reason: 'MISSING' }, { document: 'failed', reason: 'FAILED:acquisition:ENOENT' },
    ]);
    expect(await run(dir, [unknown])).toMatchObject({ complete: true, sufficiency: 'INSUFFICIENT' });
    await writeFile(join(dir, 'no-reference.reference.json'), JSON.stringify({ ...ref([]), document: unknown.id,
      pdfSha256: unknown.sha256, detection: undefined, provenance: { ...ref().provenance, state: 'AUXILIARY' } }));
    expect((await run(dir, [unknown])).documents[0]).toMatchObject({ state: 'UNASSESSED', referenceAssessment: 'INSUFFICIENT' });
  });
  it('preserva offsets UTF-16 e evidência da âncora no rastreamento direcionado do PDF sintético', async () => {
    const lines = ['ENEM', 'DIA 2', 'CIENCIAS DA NATUREZA E SUAS TECNOLOGIAS', 'Questao 091. Texto alfa.',
      'A) Primeira', 'B) Segunda', 'A) Repetida', 'E) Quinta', 'Questao 092. Texto beta.'];
    const stream = 'BT /F1 12 Tf ' + lines.map((line, index) =>
      '1 0 0 1 50 ' + (740 - index * 17) + ' Tm (' + line.replace(/[()]/g, '\\$&') + ') Tj ').join('') + 'ET';
    const pdf = buildPdfFromTextStreams([stream]);
    const entry = { ...document, pages: 1, bytes: pdf.length, sha256: sha256(pdf) };
    const observation = await observeDocument(entry, pdf, { anchor: '1:p1-l3' });
    expect(observation.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ code: 'DUPLICATE_LABEL', line: 'p1-l6', offset: 0 }),
      expect.objectContaining({ code: 'OUT_OF_ORDER', offset: 0 }),
      expect.objectContaining({ code: 'SEQUENCE_GAP', offset: 0 }),
    ]));
    expect(observation.trace).toEqual(expect.arrayContaining([
      expect.objectContaining({ stage: 'source', anchor: '1:p1-l3', sourceIndex: expect.any(Number) }),
      expect.objectContaining({ stage: 'ownership', anchor: '1:p1-l3', range: expect.any(Object) }),
    ]));
    expect(observation.trace?.every(record => record.anchor === '1:p1-l3')).toBe(true);
  });

  it('emite resultado somente após postflight, e preserva arquivo anterior e códigos de saída', async () => {
    const valid = { identity, complete: true, sufficiency: 'READY_FOR_REVIEW' };
    const emitted: string[] = [];
    const emit = async (text: string) => { emitted.push(text); };
    await expect(finalizeReport(valid, async () => { throw new Error('POSTFLIGHT_FAILED'); }, emit)).rejects.toThrow('POSTFLIGHT_FAILED');
    const component = join(await root(), 'component.txt');
    await writeFile(component, 'fixture');
    const runtime = sha256(await readFile(component));
    await expect(finalizeReport({ ...valid, identity: { ...identity, runtime } }, async () => {
      await writeFile(component, 'componente substituído');
      return { ...identity, runtime: sha256(await readFile(component)) };
    }, emit)).rejects.toThrow('EXPERIMENTAL_INTEGRITY_CHANGED');
    const cyclic: typeof valid & { self?: object } = { ...valid };
    cyclic.self = cyclic;
    await expect(finalizeReport(cyclic, async () => identity, emit)).rejects.toThrow(TypeError);
    expect(emitted).toHaveLength(0);
    await expect(finalizeReport(valid, async () => identity, emit)).resolves.toBe(0);
    expect(JSON.parse(emitted[0])).toMatchObject({
      complete: true, postflight: 'PASSED', integrity: 'VERIFIED_BEFORE_AND_AFTER', authorizedUse: 'EXTERNAL_REVIEW_ONLY',
    });
    await expect(finalizeReport({ ...valid, complete: false }, async () => identity, emit)).resolves.toBe(1);
    expect(JSON.parse(emitted[1])).toMatchObject({ complete: false, execution: 'INCOMPLETE', authorizedUse: 'NOT_AUTHORIZED' });
    await expect(finalizeReport(valid, async () => identity, async () => { throw new Error('SINK_FAILED'); })).rejects.toThrow('SINK_FAILED');
    const path = join(await root(), 'existing.json');
    await writeReportExclusive(path, emitted[0]);
    await expect(writeReportExclusive(path, emitted[1])).resolves.toMatchObject({ status: 'NOT_PUBLISHED', error: { code: 'EEXIST' } });
    expect(await readFile(path, 'utf8')).toBe(emitted[0]);
  });

  it('usa o estado serializado durante emissão assíncrona com mutação de referências compartilhadas', async () => {
    const report = { identity: { ...identity }, complete: true, sufficiency: 'PARTIAL', authorizedUse: 'NOT_AUTHORIZED',
      metrics: { observed: 5 } };
    let payload = '';
    const exit = await finalizeReport(report, async () => identity, async text => {
      await Promise.resolve();
      report.complete = false;
      report.sufficiency = 'READY_FOR_REVIEW';
      report.authorizedUse = 'EXTERNAL_REVIEW_ONLY';
      report.metrics.observed = 99;
      payload = text;
    });
    expect(exit).toBe(0);
    expect(JSON.parse(payload)).toMatchObject({ complete: true, sufficiency: 'PARTIAL',
      authorizedUse: 'DIAGNOSTIC_ONLY', metrics: { observed: 5 } });
    let partial = '';
    await expect(finalizeReport(report, async () => identity, async text => {
      partial = text.slice(0, 20);
      throw new Error('PARTIAL_STDOUT');
    })).rejects.toThrow('PARTIAL_STDOUT');
    expect(() => JSON.parse(partial)).toThrow();
  });

  it('reporta separadamente publicação confirmada, publicação incerta e falhas de limpeza', async () => {
    const dir = await root();
    const path = join(dir, 'published.json');
    const refused = Object.assign(new Error('not allowed'), { code: 'EACCES' });
    const uncertain = Object.assign(new Error('uncertain response'), { code: 'EIO' });
    const operations = { link, mkdtemp, rmdir, unlink, writeFile };
    const cleanupFail = { ...operations, unlink: async () => { throw refused; } };
    const ready = { identity, complete: true, sufficiency: 'PARTIAL' };
    const published = finalizeReport(ready, async () => identity, payload => writeReportExclusive(path, payload, cleanupFail));
    await expect(published).rejects.toBeInstanceOf(ReportPublicationError);
    await expect(published).rejects.toMatchObject({ message: 'REPORT_PUBLISHED_CLEANUP_FAILED',
      result: { status: 'PUBLISHED', cleanup: { status: 'FAILED' } } });
    expect(JSON.parse(await readFile(path, 'utf8')).complete).toBe(true);
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    const missing = join(dir, 'missing.json');
    await expect(writeReportExclusive(missing, '{}', { ...cleanupFail, link: async () => { throw refused; } }))
      .resolves.toMatchObject({ status: 'NOT_PUBLISHED', error: refused, cleanup: { status: 'FAILED' } });
    await expect(readFile(missing)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(writeReportExclusive(missing, '{}', { ...operations, writeFile: async (path, data, flags) => {
      await writeFile(path, String(data).slice(0, 1), flags);
      throw uncertain;
    } })).resolves.toMatchObject({ status: 'NOT_PUBLISHED', cleanup: { status: 'CLEAN' } });
    await expect(readFile(missing)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(writeReportExclusive(missing, '{}', { ...operations, link: async () => { throw uncertain; } }))
      .resolves.toMatchObject({ status: 'UNKNOWN', cleanup: { status: 'CLEAN' } });
    const symbolic = join(dir, 'redirect.json');
    await symlink(path, symbolic);
    await expect(writeReportExclusive(symbolic, '{}')).resolves.toMatchObject({ status: 'NOT_PUBLISHED', error: { code: 'EEXIST' } });
    expect(await readFile(symbolic, 'utf8')).toBe(await readFile(path, 'utf8'));
    const results = await Promise.all([writeReportExclusive(missing, '{"winner":1}'), writeReportExclusive(missing, '{"winner":2}')]);
    expect(results.map(result => result.status).sort()).toEqual(['NOT_PUBLISHED', 'PUBLISHED']);
    expect([1, 2]).toContain(JSON.parse(await readFile(missing, 'utf8')).winner);
  });

  it('executa PDF negativo rastreável no pipeline real sem internet e mede o denominador', async () => {
    const dir = await root();
    const pdf = buildPdfFromTextStreams(['BT /F1 12 Tf 50 760 Td (Catalogo de material escolar) Tj ET']);
    const doc = { ...document, pages: 1, bytes: pdf.length, sha256: sha256(pdf) };
    await writeFile(join(dir, 'fixture.pdf'), pdf);
    await writeFile(join(dir, 'fixture.reference.json'), JSON.stringify({
      ...ref([]), pdfSha256: doc.sha256, detection: { status: 'NO_MATCH' },
    }));
    const result = await run(dir, [doc]);
    expect(result.documents[0]).toMatchObject({ state: 'PRELIMINARY',
      counts: { 'recognition.status': { tp: 1, fp: 0, fn: 0 } }, observation: { status: 'NO_MATCH' } });
    expect(result.byPartition.metrics['recognition.status'].micro.precision)
      .toEqual({ numerator: 1, denominator: 1, value: 1 });
  });
});
