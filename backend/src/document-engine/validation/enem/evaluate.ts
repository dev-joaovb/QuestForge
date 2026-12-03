import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { compareReference, counter, fraction, summarize, type Ledger } from './compare.ts';
import { EvaluationError, observeDocument, type Observation } from './pipeline.ts';
import {
  manifestSchema, MAX_DOCUMENT_BYTES, MAX_REFERENCE_BYTES, EVALUATION_PROTOCOL, sha256, validateReference,
  type CorpusDocument, type Partition, type Reference,
} from './reference.ts';

import { traceSelectorSchema, type TraceSelector, type EvidenceRecord } from './evidence.ts';
import { sameIdentity, verifyDeploymentAuthorization, type ExperimentalIdentity, type IndependentAuthorization, type Snapshot } from './freeze.ts';

export async function readBounded(path: string, maximum: number): Promise<Buffer> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maximum) throw new EvaluationError('acquisition', 'FILE_LIMIT');
    const bytes = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw new EvaluationError('acquisition', 'FILE_CHANGED');
    return bytes.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

function errorCode(error: unknown): string {
  if (error instanceof z.ZodError) return 'SCHEMA_INVALID';
  if (error instanceof Error) {
    if ('code' in error && typeof error.code === 'string' && /^[A-Z][A-Z0-9_]*$/u.test(error.code)) return error.code;
    if (/^[A-Z][A-Z0-9_]*$/u.test(error.message)) return error.message;
  }
  return 'FAILED';
}

interface LoadedReference {
  readonly reference: Reference;
  readonly hash: string;
}

async function loadReference(root: string, doc: CorpusDocument): Promise<LoadedReference | null> {
  const path = join(root, doc.id + '.reference.json');
  let bytes: Buffer;
  try {
    bytes = await readBounded(path, MAX_REFERENCE_BYTES);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
  return { reference: validateReference(doc, JSON.parse(bytes.toString('utf8'))), hash: sha256(bytes) };
}

function assessReference(reference: Reference | undefined) {
  if (!reference) return 'MISSING';
  if (reference.provenance.state === 'AUXILIARY' ||
      (!reference.detection && !reference.questions.length && !reference.sections.length &&
       !reference.contexts.length && !reference.visuals.length)) return 'INSUFFICIENT';
  if (reference.coverageEvidence?.scope === 'FULL' &&
      reference.coverageEvidence.alternativeLabels === 'REVIEWED' &&
      reference.provenance.state === 'HUMAN_VALIDATED') return 'FULL_DECLARED';
  return reference.provenance.state === 'HUMAN_VALIDATED' ? 'HUMAN_DECLARED_PARTIAL' : 'PRELIMINARY_PARTIAL';
}

export function assertFrozenReference(snapshot: Snapshot, documentId: string, entry: LoadedReference | null): asserts entry is LoadedReference {
  if (!entry || entry.hash !== snapshot.references[documentId]) throw new Error('FREEZE_MISMATCH');
  if (assessReference(entry.reference) !== 'FULL_DECLARED' ||
      entry.reference.coverageEvidence?.procedure !== snapshot.identity.procedure) {
    throw new Error('INDEPENDENT_HUMAN_REFERENCE_REQUIRED');
  }
}

interface RunOptions {
  readonly root: string;
  readonly manifest: Uint8Array;
  readonly partition: Partition;
  readonly identity: ExperimentalIdentity;
  readonly authorization?: IndependentAuthorization;
  readonly traceSelector?: TraceSelector;
  readonly checkpoint?: (phase: 'before' | 'after', doc: CorpusDocument) => void;
}

interface DocumentResult {
  readonly document: CorpusDocument;
  readonly state: 'MEASURED' | 'PRELIMINARY' | 'UNASSESSED' | 'FAILED';
  readonly elapsedMs: number;
  readonly referenceAssessment: ReturnType<typeof assessReference> | 'INVALID' | 'SIGNED_FULL';
  readonly processed: boolean;
  readonly reference?: { readonly state: Reference['provenance']['state']; readonly sha256: string };
  readonly counts?: Ledger;
  readonly issues?: ReturnType<typeof compareReference>['issues'];
  readonly omittedIssues?: number;
  readonly languageStates?: Record<string, number>;
  readonly review?: ReturnType<typeof fraction>;
  readonly unassessedCoverage?: ReturnType<typeof compareReference>['unassessedCoverage'];
  readonly reasonTotals?: ReturnType<typeof compareReference>['reasonTotals'];
  readonly identityStates?: ReturnType<typeof compareReference>['identityStates'];
  readonly originStates?: ReturnType<typeof compareReference>['originStates'];
  readonly numberCollisions?: ReturnType<typeof compareReference>['numberCollisions'];
  readonly labelEvidence?: ReturnType<typeof compareReference>['labelEvidence'];
  readonly integrity?: ReturnType<typeof compareReference>['integrity'];
  readonly exclusions?: ReturnType<typeof compareReference>['exclusions'];
  readonly observation?: {
    readonly status: Observation['status']; readonly day: string; readonly areas: Observation['areas'];
    readonly metadata: Observation['metadata']; readonly total: number; readonly essays: number;
    readonly contexts: number;
    readonly trace: Observation['trace'];
    readonly evidenceCoverage: Observation['evidenceCoverage'];
    readonly diagnosticTotals: Observation['diagnosticTotals'];
    readonly alternatives: number;
    readonly anchors: string; readonly diagnostics: Observation['diagnostics'];
    readonly boundaries: Observation['boundaries']; readonly omitted: Observation['omitted'];
  };
  readonly failure?: { readonly stage: string; readonly code: string; readonly evidence?: EvidenceRecord };
}

function aggregate(planned: readonly CorpusDocument[], results: ReadonlyMap<string, DocumentResult>) {
  const rows = planned.map(doc => ({ doc, result: results.get(doc.id) }));
  const ledgers = rows.flatMap(({ result }) => result?.counts ? [result.counts] : []);
  const exclusionReason = (result: DocumentResult | undefined) => {
    if (!result) return 'NOT_PROCESSED';
    if (result.state === 'FAILED') return 'FAILED:' + result.failure?.stage + ':' + result.failure?.code;
    return result.referenceAssessment;
  };
  const dimensions = new Set(['recognition.status', 'questions', 'question.identity', 'option.label', 'option.label.integral']);
  for (const ledger of ledgers) for (const key of Object.keys(ledger)) dimensions.add(key);
  const metrics = Object.fromEntries([...dimensions].sort().map(key => {
    const total = counter();
    const units: ReturnType<typeof summarize>[] = [];
    const exclusions: { document: string; reason: string }[] = [];
    for (const { doc, result } of rows) {
      const values = result?.counts?.[key];
      if (!values) {
        exclusions.push({ document: doc.id, reason: result?.counts ? 'DIMENSION_NOT_ANNOTATED' : exclusionReason(result) });
        continue;
      }
      for (const field of Object.keys(total) as (keyof typeof total)[]) total[field] += values[field];
      if (values.tp + values.fp + values.fn > 0) units.push(summarize(values));
      else exclusions.push({ document: doc.id, reason: 'NO_EVALUABLE_UNITS' });
    }
    const macro = Object.fromEntries((['precision', 'recall', 'f1'] as const).map(name => {
      const values = units.map(unit => unit[name].value).filter(value => value !== null);
      return [name, fraction(values.reduce((sum, value) => sum + value, 0), values.length)];
    }));
    return [key, { micro: summarize(total), macro, documentCoverage: fraction(units.length, planned.length), exclusions }];
  }));
  return {
    planned: planned.length, attempted: rows.filter(row => row.result).length,
    processed: rows.filter(row => row.result?.processed).length,
    measured: ledgers.length, notMeasured: planned.length - ledgers.length, failed: rows.filter(row => row.result?.state === 'FAILED').length,
    withoutSufficientReference: rows.filter(({ result }) => !result || result.referenceAssessment !== 'SIGNED_FULL').length,
    exclusions: rows.filter(row => !row.result?.counts).map(({ doc, result }) => ({
      document: doc.id, reason: exclusionReason(result),
    })),
    metrics,
  };
}

function group(planned: readonly CorpusDocument[], results: ReadonlyMap<string, DocumentResult>,
  categories: (doc: CorpusDocument) => readonly string[]) {
  const groups = new Map<string, CorpusDocument[]>();
  for (const doc of planned) for (const category of new Set(categories(doc))) {
    const records = groups.get(category) ?? [];
    records.push(doc);
    groups.set(category, records);
  }
  return Object.fromEntries([...groups].map(([key, records]) => [key, aggregate(records, results)]));
}

async function evaluateDocument(root: string, doc: CorpusDocument, frozen: LoadedReference | null, selector?: TraceSelector): Promise<DocumentResult> {
  const start = performance.now();
  const elapsed = () => Math.round((performance.now() - start) * 100) / 100;
  let stage = 'reference';
  let origin: DocumentResult['reference'];
  let referenceAssessment: DocumentResult['referenceAssessment'] = 'MISSING';
  let processed = false;
  try {
    const entry = frozen ?? await loadReference(root, doc);
    referenceAssessment = frozen ? 'SIGNED_FULL' : assessReference(entry?.reference);
    origin = entry ? { sha256: entry.hash, state: entry.reference.provenance.state } : undefined;
    stage = 'acquisition';
    const bytes = await readBounded(join(root, doc.id + '.pdf'), MAX_DOCUMENT_BYTES);
    if (bytes.length !== doc.bytes || sha256(bytes) !== doc.sha256) throw new EvaluationError(stage, 'PDF_DIGEST_MISMATCH');
    const observed = await observeDocument(doc, bytes, selector);
    processed = true;
    const observation = {
      status: observed.status, day: observed.day, areas: observed.areas, metadata: observed.metadata,
      total: observed.questions.length, essays: observed.questions.filter(q => q.kind === 'ESSAY_SECTION').length,
      contexts: observed.contexts.length, trace: observed.trace, evidenceCoverage: observed.evidenceCoverage, diagnosticTotals: observed.diagnosticTotals,
      alternatives: observed.questions.reduce((sum, q) => sum + q.options.length, 0),
      anchors: sha256(JSON.stringify(observed.questions.map(q => q.anchor))),
      diagnostics: observed.diagnostics, boundaries: observed.boundaries, omitted: observed.omitted,
    };
    if (!entry || referenceAssessment === 'INSUFFICIENT') {
      return { document: doc, state: 'UNASSESSED', processed, referenceAssessment, elapsedMs: elapsed(), reference: origin, observation };
    }
    stage = 'comparator';
    return {
      document: doc, state: referenceAssessment === 'SIGNED_FULL' ? 'MEASURED' : 'PRELIMINARY',
      processed, referenceAssessment,
      elapsedMs: elapsed(), reference: origin, observation, ...compareReference(entry.reference, observed),
    };
  } catch (error) {
    return { document: doc, state: 'FAILED', processed, referenceAssessment: stage === 'reference' ? 'INVALID' : referenceAssessment, elapsedMs: elapsed(), reference: origin,
      failure: { stage: error instanceof EvaluationError ? error.stage : stage, code: errorCode(error),
        evidence: error instanceof EvaluationError ? error.evidence : undefined } };
  }
}

export async function runEvaluation(options: RunOptions) {
  const { root, partition } = options;
  const manifest = Buffer.from(options.manifest);
  const traceSelector = options.traceSelector ? traceSelectorSchema.parse(options.traceSelector) : undefined;
  const identity = { ...options.identity };
  const { documents } = manifestSchema.parse(JSON.parse(Buffer.from(manifest).toString('utf8')));
  const selected = documents.filter(doc => doc.partition === partition);
  if (!selected.length) throw new Error('EMPTY_PARTITION');
  const manifestHash = sha256(manifest);
  const frozen = new Map<string, LoadedReference>();
  if (partition === 'independent') {
    const seal = verifyDeploymentAuthorization(options.authorization);
    if (!sameIdentity(seal.identity, identity) || seal.manifest !== manifestHash ||
        !identity.procedure ||
        Object.keys(seal.references).length !== selected.length || new Set(documents.map(doc => doc.partition)).size !== 3) {
      throw new Error('FREEZE_MISMATCH');
    }
    // Valida toda a partição antes de processar seu primeiro documento.
    for (const doc of selected) {
      const entry = await loadReference(root, doc);
      assertFrozenReference(seal, doc.id, entry);
      frozen.set(doc.id, entry);
    }
  }
  const results: DocumentResult[] = [];
  let interruption: string | null = null;
  for (const doc of selected) {
    try {
      options.checkpoint?.('before', doc);
      results.push(await evaluateDocument(root, doc, frozen.get(doc.id) ?? null, traceSelector));
      options.checkpoint?.('after', doc);
    } catch (error) {
      if (!(error instanceof EvaluationError)) throw error;
      interruption = error.code;
      break;
    }
  }
  const reportRows = new Map(results.map(row => [row.document.id, row]));
  const complete = !interruption && results.length === selected.length && results.every(row => row.state !== 'FAILED');
  const sufficiency = complete && results.every(row => row.state === 'MEASURED') ? 'READY_FOR_REVIEW'
    : results.some(row => row.counts) ? 'PARTIAL' : 'INSUFFICIENT';
  return {
    protocol: EVALUATION_PROTOCOL, partition, manifest: manifestHash, identity,
    independence: partition === 'independent' ? 'EXTERNAL_SIGNATURES_VERIFIED' : 'NOT_APPLICABLE',
    complete, sufficiency, traceSelector,
    metricDefinitions: {
      'context.links.position': 'PAIRED_ORIGINS_POSITIONAL',
      'context.links.position.integral': 'ALL_DECLARED_LINKS_POSITIONAL',
      'context.links': 'PAIRED_ORIGINS_QUALIFIED_ENDPOINTS',
      'context.links.integral': 'ALL_DECLARED_LINKS_QUALIFIED_ENDPOINTS',
      'context.linguistic-compatibility': 'PAIRED_ORIGINS_DECLARED_COMPATIBILITY',
      'context.linguistic-compatibility.integral': 'ALL_DECLARED_COMPATIBILITY',
    },
    postflight: 'PENDING', integrity: 'UNVERIFIED', authorizedUse: 'NOT_AUTHORIZED',
    interruption, unprocessed: selected.slice(results.length).map(doc => doc.id),
    documents: results,
    byPartition: aggregate(selected, reportRows),
    byYear: group(selected, reportRows, doc => [String(doc.year)]),
    byDay: group(selected, reportRows, doc => [String(doc.day ?? 'unknown')]),
    byFeature: group(selected, reportRows, doc => doc.features),
  };
}
