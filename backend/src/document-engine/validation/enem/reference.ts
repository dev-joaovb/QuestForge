import { createHash } from 'node:crypto';
import { z } from 'zod';

// Versão dos artefatos legados. O relatório e o selo têm uma versão própria.
export const PROTOCOL = 'ENEM-OFFICIAL-1';
const EARLIER_EVALUATION_PROTOCOLS = ['ENEM-OFFICIAL-2', 'ENEM-OFFICIAL-3', 'ENEM-OFFICIAL-4'] as const;
export const EVALUATION_PROTOCOL = 'ENEM-OFFICIAL-5';
export const EVALUATION_PARAMETERS = Object.freeze({ markerInset: 0.005, positionGrid: 32, diagnostics: 5000, trace: 2500, issues: 500 });
export const MAX_DOCUMENT_BYTES = 12 * 1024 * 1024;
export const MAX_DOCUMENTS = 12;
export const MAX_REFERENCE_BYTES = 2 * 1024 * 1024;
export const partitionSchema = z.enum(['development', 'validation', 'independent']);
const id = z.string().regex(/^[a-z0-9][a-z0-9-]{0,95}$/);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const page = z.number().int().min(1).max(1000);
const date = z.iso.date();
const reason = z.string().trim().min(1).max(240);
const language = z.enum(['INGLES', 'ESPANHOL', 'NOT_APPLICABLE']);
const area = z.enum(['LINGUAGENS', 'HUMANAS', 'NATUREZA', 'MATEMATICA']);
const label = z.enum(['A', 'B', 'C', 'D', 'E']);
const status = z.enum(['MATCH', 'POSSIBLE_MATCH', 'NO_MATCH']);
const officialUrl = z.url().refine(value => {
  const url = new URL(value);
  return url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.hash &&
    ['www.gov.br', 'download.inep.gov.br', 'riep.inep.gov.br'].includes(url.hostname) &&
    (url.hostname !== 'www.gov.br' || url.pathname.startsWith('/inep/'));
}, 'URL oficial HTTPS do INEP obrigatória');

export const documentSchema = z.strictObject({
  id, partition: partitionSchema, group: id, source: officialUrl, url: officialUrl,
  acquired: date, year: z.number().int().min(1998).max(2100),
  day: z.union([z.literal(1), z.literal(2)]).nullable(),
  booklet: z.string().regex(/^[0-9]{1,3}$/).nullable(), color: reason.nullable(), modality: reason.nullable(),
  pages: page, bytes: z.number().int().min(1).max(MAX_DOCUMENT_BYTES), sha256: digest,
  features: z.array(id).max(24), limitations: z.array(reason).max(24),
});

export const manifestSchema = z.strictObject({
  protocol: z.literal(PROTOCOL),
  documents: z.array(documentSchema).min(1).max(MAX_DOCUMENTS),
}).superRefine(({ documents }, ctx) => {
  const identities = new Set<string>();
  const locations = new Set<string>();
  const hashes = new Set<string>();
  const groups = new Map<string, string>();
  const years = new Map<number, string>();
  for (const [index, doc] of documents.entries()) {
    if (identities.has(doc.id) || locations.has(doc.url) || hashes.has(doc.sha256)) {
      ctx.addIssue({ code: 'custom', path: ['documents', index], message: 'Identidade, URL ou PDF duplicado' });
    }
    if ((groups.has(doc.group) && groups.get(doc.group) !== doc.partition) ||
        (years.has(doc.year) && years.get(doc.year) !== doc.partition)) {
      ctx.addIssue({ code: 'custom', path: ['documents', index], message: 'Edição ou família compartilhada entre partições' });
    }
    identities.add(doc.id);
    locations.add(doc.url);
    hashes.add(doc.sha256);
    groups.set(doc.group, doc.partition);
    years.set(doc.year, doc.partition);
  }
});

const coordinate = z.number().min(0).max(1);
export const boxSchema = z.strictObject({ page, left: coordinate, top: coordinate, right: coordinate, bottom: coordinate })
  .refine(box => box.left < box.right && box.top < box.bottom, 'Caixa vazia ou invertida');
const textSchema = z.strictObject({ exact: digest, normalized: digest, sources: z.array(boxSchema).min(1).max(1000) });
const questionSchema = z.strictObject({
  id, at: boxSchema, number: z.string().regex(/^0*[1-9][0-9]{0,11}$/).max(12),
  language, area: area.optional(), day: z.union([z.literal(1), z.literal(2)]).optional(),
  statement: textSchema.optional(), continuationPages: z.array(page).max(1000).optional(),
  options: z.array(z.strictObject({ label, text: textSchema.optional() })).max(5).optional(),
  optionsUnavailable: reason.optional(), textualStructure: z.enum(['COMPLETE', 'PARTIAL', 'AMBIGUOUS', 'NOT_EXTRACTABLE']).optional(),
});
const contextSchema = z.strictObject({
  id, at: boxSchema, body: textSchema.optional(), continuationPages: z.array(page).max(1000).optional(),
  targetsCoverage: z.enum(['COMPLETE', 'PARTIAL']).optional(),
  targets: z.array(z.strictObject({
    question: id, linguisticCompatibility: z.enum(['COMPATIBLE', 'PENDING', 'NOT_APPLICABLE', 'INCOMPATIBLE']).optional(),
  })).max(128).optional(), delimiter: z.enum(['QUESTION', 'NEW_CONTEXT', 'EXPLICIT_END', 'INTERRUPTION', 'DOCUMENT_END']).optional(),
});
const visualSchema = z.strictObject({
  id, at: boxSchema, kind: z.enum(['IMAGE', 'ILLUSTRATION', 'CHART', 'TABLE', 'DIAGRAM', 'MAP', 'FORMULA', 'OTHER']),
  question: id.optional(),
});
const expectedSection = z.strictObject({ id, at: boxSchema, kind: z.enum(['ESSAY', 'AREA', 'FOREIGN_LANGUAGE']), value: reason.optional() });

const review = z.discriminatedUnion('state', [
  z.strictObject({ state: z.literal('AUXILIARY'), author: reason, inspected: date, method: reason }),
  z.strictObject({ state: z.literal('INSPECTED'), author: reason, inspected: date, method: reason }),
  z.strictObject({ state: z.literal('HUMAN_VALIDATED'), author: reason, inspected: date, method: reason,
    reviewer: reason, reviewed: date }),
]);
const coverage = z.strictObject({ questions: z.array(page).max(1000), contexts: z.array(page).max(1000),
  sections: z.array(page).max(1000), visuals: z.array(page).max(1000) });
export const referenceSchema = z.strictObject({
  protocol: z.enum([PROTOCOL, ...EARLIER_EVALUATION_PROTOCOLS, EVALUATION_PROTOCOL]), document: id, pdfSha256: digest, provenance: review,
  coverageEvidence: z.strictObject({
    scope: z.enum(['PARTIAL', 'FULL']),
    alternativeLabels: z.enum(['SCHEMATIC', 'REVIEWED']),
    procedure: digest,
  }).optional(),
  coverage,
  detection: z.strictObject({
    status, day: z.enum(['FIRST', 'SECOND', 'MULTIPLE', 'UNDETERMINED', 'CONFLICTING']).optional(),
    areas: z.array(area).max(4).optional(),
    metadata: z.partialRecord(z.enum(['year', 'bookletColor', 'bookletNumber', 'applicationDay', 'institution', 'variant']), reason).optional(),
  }).optional(),
  questions: z.array(questionSchema).max(1000), contexts: z.array(contextSchema).max(1000),
  sections: z.array(expectedSection).max(1000), visuals: z.array(visualSchema).max(1000),
  exclusions: z.array(z.strictObject({
    kind: z.enum(['questions', 'contexts', 'sections', 'visuals']), at: boxSchema, reason,
  })).max(1000),
  limitations: z.array(reason).max(30),
});

export type CorpusDocument = z.infer<typeof documentSchema>;
export type Partition = z.infer<typeof partitionSchema>;
export type Reference = z.infer<typeof referenceSchema>;
export type Box = z.infer<typeof boxSchema>;

export function sha256(value: Uint8Array | string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function textHashes(text: string) {
  const normalized = text.normalize('NFC').replace(/[\t\r\n\u0020\u00a0]+/gu, ' ').replace(/^ | $/gu, '');
  return { exact: sha256(text), normalized: sha256(normalized) };
}

export function overlaps(a: Box, b: Box): boolean {
  return a.page === b.page && a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

function allDistinct<T>(values: readonly T[]): boolean {
  return new Set(values).size === values.length;
}

export function validateReference(doc: CorpusDocument, input: unknown): Reference {
  const r = referenceSchema.parse(input);
  const require = (condition: unknown, code: string) => {
    if (!condition) throw new Error(code);
  };
  require((r.protocol !== PROTOCOL) === Boolean(r.coverageEvidence), 'REFERENCE_SCHEMA_VERSION');
  require(r.document === doc.id && r.pdfSha256 === doc.sha256, 'REFERENCE_DOCUMENT_MISMATCH');
  if (r.provenance.state === 'HUMAN_VALIDATED') {
    require(r.provenance.author !== r.provenance.reviewer && r.provenance.reviewed >= r.provenance.inspected,
      'REFERENCE_REVIEW_INVALID');
  }
  const all = [...r.questions, ...r.contexts, ...r.sections, ...r.visuals];
  require(allDistinct(all.map(unit => unit.id)), 'REFERENCE_DUPLICATE_ID');
  const questionIds = new Set(r.questions.map(unit => unit.id));
  const sourcePages = (text: z.infer<typeof textSchema> | undefined) => text?.sources.map(box => box.page) ?? [];
  const pages = [
    ...all.map(unit => unit.at.page), ...Object.values(r.coverage).flat(), ...r.exclusions.map(item => item.at.page),
    ...r.questions.flatMap(question => [...sourcePages(question.statement), ...question.continuationPages ?? [],
      ...question.options?.flatMap(option => sourcePages(option.text)) ?? []]),
    ...r.contexts.flatMap(context => [...sourcePages(context.body), ...context.continuationPages ?? []]),
  ];
  require(pages.every(number => number <= doc.pages), 'REFERENCE_PAGE_OUT_OF_RANGE');
  require(Object.values(r.coverage).every(allDistinct) && allDistinct(r.detection?.areas ?? []),
    'REFERENCE_DUPLICATE_COVERAGE');
  if (r.coverageEvidence?.scope === 'FULL') {
    require(r.coverage.questions.length === doc.pages && r.exclusions.length === 0 && !!r.detection &&
      r.questions.length > 0 && r.questions.every(q => r.coverage.questions.includes(q.at.page) &&
        q.options?.length === 5), 'REFERENCE_SCOPE_INSUFFICIENT');
  }
  const logical = new Set<string>();
  for (const q of r.questions) {
    const number = Number(q.number);
    const key = [number, q.language].join(':');
    require(!logical.has(key), 'REFERENCE_DUPLICATE_QUESTION');
    logical.add(key);
    require(q.day === undefined || doc.day === null || q.day === doc.day, 'REFERENCE_DAY_MISMATCH');
    require(q.language === 'NOT_APPLICABLE' || (doc.day !== 2 && (!q.area || q.area === 'LINGUAGENS')),
      'REFERENCE_LANGUAGE_MISMATCH');
    require((q.optionsUnavailable !== undefined) !== (q.options !== undefined) &&
      (q.options?.map(option => option.label).join('') ?? 'ABCDE') === 'ABCDE', 'REFERENCE_OPTIONS_INVALID');
    checkContinuation(q.at.page, q.continuationPages);
  }
  for (const c of r.contexts) {
    const targets = c.targets?.map(target => target.question) ?? [];
    require(allDistinct(targets) && targets.every(target => questionIds.has(target)), 'REFERENCE_CONTEXT_TARGET_INVALID');
    require(c.targetsCoverage === undefined || (r.protocol === EVALUATION_PROTOCOL && c.targets !== undefined &&
      (c.targetsCoverage === 'PARTIAL' || r.provenance.state !== 'AUXILIARY')), 'REFERENCE_CONTEXT_TARGET_COVERAGE_INVALID');
    checkContinuation(c.at.page, c.continuationPages);
  }
  require(r.visuals.every(visual => !visual.question || questionIds.has(visual.question)), 'REFERENCE_VISUAL_OWNER_INVALID');
  for (const kind of ['questions', 'contexts', 'sections', 'visuals'] as const) {
    const units = r[kind];
    for (const [i, unit] of units.entries()) {
      require(!units.slice(0, i).some(other => overlaps(other.at, unit.at)), 'REFERENCE_AMBIGUOUS_POSITION');
      require(!r.exclusions.some(exclusion => exclusion.kind === kind && overlaps(exclusion.at, unit.at)),
        'REFERENCE_EXCLUDES_EXPECTED_UNIT');
    }
  }
  return r;
}

function checkContinuation(start: number, pages: readonly number[] = []): void {
  if (pages.some((number, i) => number <= (i === 0 ? start : pages[i - 1]))) {
    throw new Error('REFERENCE_CONTINUATION_INVALID');
  }
}
