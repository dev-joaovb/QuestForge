import { z } from 'zod';
import type { QuestionTextRange } from '../../segmentation/index.ts';

export const traceSelectorSchema = z.strictObject({
  page: z.number().int().min(1).max(1000).optional(),
  block: z.string().min(1).max(160).optional(),
  anchor: z.string().min(1).max(320).optional(),
}).refine(value => value.page !== undefined || value.block !== undefined || value.anchor !== undefined);
export type TraceSelector = z.infer<typeof traceSelectorSchema>;

export interface EvidenceLocation {
  readonly page: number;
  readonly line: string;
  readonly block?: string;
  readonly sourceIndex?: number;
  readonly range: QuestionTextRange;
}

export interface EvidenceRecord {
  readonly stage: string;
  readonly code: string;
  readonly page?: number;
  readonly anchor?: string;
  readonly targetAnchor?: string;
  readonly line?: string;
  readonly block?: string;
  readonly band?: number;
  readonly column?: number | null;
  readonly order?: string;
  readonly sourceIndex?: number;
  readonly range?: QuestionTextRange;
  readonly offset?: number;
  readonly end?: string;
  readonly ending?: EvidenceLocation | null;
  readonly origin?: string;
  readonly reason?: string;
  readonly from?: number;
  readonly to?: number;
  readonly suspension?: string;
  readonly prefixStop?: string;
  readonly evidence?: readonly string[];
  readonly state?: string;
  readonly association?: string;
  readonly scope?: string;
  readonly language?: string | null;
  readonly originLanguage?: string | null;
  readonly targetLanguage?: string | null;
  readonly compatibility?: string;
  readonly number?: number;
}

type Entry = { key: string; record: EvidenceRecord };
const criticalStates = new Set([
  'NOT_FOUND', 'AMBIGUOUS', 'CONTRADICTORY', 'CONFLICT', 'REJECTED', 'INCOMPATIBLE', 'PENDING', 'SUSPENDED',
  'INTERRUPTION', 'INTERRUPTED', 'SPATIAL_INTERRUPTION', 'UNRESOLVED_READING_ORDER', 'NOT_EVALUABLE',
  'DUPLICATE', 'DUPLICATE_LABEL', 'DUPLICATE_REFERENCE', 'OUT_OF_ORDER', 'SEQUENCE_GAP', 'AMBIGUOUS_MARKER',
  'AMBIGUOUS_MARKERS', 'AMBIGUOUS_REFERENCE', 'REFERENCE_NOT_FOUND', 'INCOMPATIBLE_SCOPE', 'INCOMPATIBLE_POSITION',
  'INCOMPATIBLE_LAYOUT', 'OWNERSHIP_CONFLICT', 'COMPETING_CONTEXTS', 'CONTEXT_INTERRUPTED', 'UPSTREAM_INTERRUPTION',
  'AMBIGUOUS_PREFIX', 'CONFLICTING', 'QUESTION_NUMBER_REPEATED', 'QUESTION_NUMBER_GAP', 'QUESTION_NUMBER_OUT_OF_ORDER',
]);

function matches(record: EvidenceRecord, selector?: TraceSelector): boolean {
  if (!selector) return true;
  if (selector.anchor !== undefined && selector.anchor !== record.anchor && selector.anchor !== record.targetAnchor) return false;
  const at = (page?: number, block?: string) =>
    (selector.page === undefined || selector.page === page) && (selector.block === undefined || selector.block === block);
  return at(record.page, record.block) ||
    Boolean(record.ending && at(record.ending.page, record.ending.block)) ||
    (selector.block === undefined && (at(record.from) || at(record.to)));
}

const counters = () => ({ observed: 0, retained: 0, outsideSelection: 0, critical: 0, criticalOutsideSelection: 0, criticalRetained: 0 });

function offer(entries: Entry[], limit: number, record: EvidenceRecord): void {
  if (!limit) return;
  const key = JSON.stringify(record);
  if (entries.length === limit && key >= entries[entries.length - 1].key) return;
  let lo = 0;
  let hi = entries.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (entries[mid].key < key) lo = mid + 1;
    else hi = mid;
  }
  entries.splice(lo, 0, { key, record });
  if (entries.length > limit) entries.pop();
}

export function retainByPhase(stages: readonly string[], budget: number, selector?: TraceSelector) {
  const phases = new Map(stages.map(stage => [stage, {
    ordinary: [] as Entry[], critical: [] as Entry[], codes: new Map<string, ReturnType<typeof counters>>(),
  }]));
  const perPhase = Math.floor(budget / stages.length);
  const reserve = Math.floor(perPhase / 5);
  return {
    add(record: EvidenceRecord) {
      const phase = phases.get(record.stage);
      if (!phase) throw new Error('EXPERIMENTAL_UNKNOWN_EVIDENCE_PHASE');
      const count = phase.codes.get(record.code) ?? counters();
      phase.codes.set(record.code, count);
      count.observed++;
      const critical = [record.code, record.state, record.association, record.compatibility, record.end, record.reason,
        record.suspension, record.prefixStop].some(value => value !== undefined && criticalStates.has(value));
      if (critical) count.critical++;
      if (!matches(record, selector)) {
        count.outsideSelection++;
        if (critical) count.criticalOutsideSelection++;
        return;
      }
      offer(critical ? phase.critical : phase.ordinary, critical ? reserve : perPhase - reserve, record);
    },
    result() {
      const records: EvidenceRecord[] = [];
      const coverage = Object.fromEntries([...phases].map(([stage, phase]) => {
        const retained = phase.ordinary.length + phase.critical.length;
        for (const { record } of [...phase.critical, ...phase.ordinary]) records.push(record);
        const counts = new Map([...phase.codes].map(([code, count]) => [code, { ...count }]));
        for (const { record } of phase.ordinary) counts.get(record.code)!.retained++;
        for (const { record } of phase.critical) {
          const count = counts.get(record.code)!;
          count.retained++;
          count.criticalRetained++;
        }
        const byCode = Object.fromEntries([...counts].sort(([a], [b]) => a.localeCompare(b, 'en')).map(([code, count]) => {
          const omitted = count.observed - count.retained;
          return [code, { ...count, omitted, capacity: omitted - count.outsideSelection,
            criticalOmittedByCapacity: count.critical - count.criticalRetained - count.criticalOutsideSelection }];
        }));
        const sum = (key: 'observed' | 'outsideSelection' | 'capacity' | 'criticalOmittedByCapacity') =>
          Object.values(byCode).reduce((total, row) => total + row[key], 0);
        const observed = sum('observed');
        return [stage, { observed, retained, omitted: observed - retained,
          outsideSelection: sum('outsideSelection'), capacity: sum('capacity'),
          criticalOmittedByCapacity: sum('criticalOmittedByCapacity'), byCode }];
      }));
      return { records, coverage, omitted: Object.values(coverage).reduce((sum, phase) => sum + phase.omitted, 0) };
    },
  };
}
