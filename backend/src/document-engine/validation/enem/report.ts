import { link, mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { sameIdentity, type ExperimentalIdentity } from './freeze.ts';

type Cleanup = { status: 'CLEAN' } | { status: 'FAILED'; errors: readonly unknown[] };
export type PublicationResult =
  | { status: 'PUBLISHED'; cleanup: Cleanup }
  | { status: 'NOT_PUBLISHED' | 'UNKNOWN'; error: unknown; cleanup: Cleanup };

export function errorCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : undefined;
}

export class ReportPublicationError extends Error {
  constructor(readonly result: PublicationResult) {
    super(result.status === 'PUBLISHED' ? 'REPORT_PUBLISHED_CLEANUP_FAILED' :
      result.status === 'UNKNOWN' ? 'REPORT_PUBLICATION_UNKNOWN' :
        errorCode(result.error) === 'EEXIST' ? 'REPORT_ALREADY_EXISTS' : 'REPORT_PUBLICATION_FAILED');
  }
}

export async function finalizeReport<T extends {
  complete: boolean;
  identity: ExperimentalIdentity;
  sufficiency: string;
}>(
  report: T,
  postflight: () => Promise<ExperimentalIdentity>,
  emit: (payload: string) => Promise<void | PublicationResult>,
): Promise<number> {
  const initialIdentity = { ...report.identity };
  const finalIdentity = await postflight();
  if (!sameIdentity(initialIdentity, finalIdentity)) throw new Error('EXPERIMENTAL_INTEGRITY_CHANGED');
  const { complete, sufficiency } = report;
  const exitCode = complete ? 0 : 1;
  const output = JSON.stringify({
    ...report,
    toJSON: undefined,
    identity: initialIdentity,
    complete,
    sufficiency,
    postflight: 'PASSED',
    integrity: 'VERIFIED_BEFORE_AND_AFTER',
    execution: complete ? 'COMPLETE' : 'INCOMPLETE',
    authorizedUse: !complete ? 'NOT_AUTHORIZED' :
      sufficiency === 'READY_FOR_REVIEW' ? 'EXTERNAL_REVIEW_ONLY' : 'DIAGNOSTIC_ONLY',
  }, null, 2) + '\n';
  const emission = await emit(output);
  if (emission && (emission.status !== 'PUBLISHED' || emission.cleanup.status === 'FAILED')) {
    throw new ReportPublicationError(emission);
  }
  return exitCode;
}

const fileOperations = { link, mkdtemp, rmdir, unlink, writeFile };
const linkRefusals = new Set(['EACCES', 'EEXIST', 'EINVAL', 'ELOOP', 'EMLINK', 'ENAMETOOLONG', 'ENOENT',
  'ENOSPC', 'ENOTDIR', 'EPERM', 'EROFS', 'EXDEV']);

/** Publica um arquivo completo de modo exclusivo no mesmo sistema de arquivos. */
export async function writeReportExclusive(path: string, payload: string, fs = fileOperations): Promise<PublicationResult> {
  let dir: string | undefined;
  let temporary: string | undefined;
  let linking = false;
  let result: PublicationResult;
  const clean: Cleanup = { status: 'CLEAN' };
  try {
    dir = await fs.mkdtemp(join(dirname(path), '.enem-report-'));
    temporary = join(dir, 'report.json');
    await fs.writeFile(temporary, payload, { flag: 'wx', mode: 0o600, flush: true });
    linking = true;
    await fs.link(temporary, path);
    result = { status: 'PUBLISHED', cleanup: clean };
  } catch (error) {
    result = { status: linking && !linkRefusals.has(errorCode(error) ?? '') ? 'UNKNOWN' : 'NOT_PUBLISHED',
      error, cleanup: clean };
  }
  const errors: unknown[] = [];
  if (temporary) {
    try {
      await fs.unlink(temporary);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') errors.push(error);
    }
  }
  if (dir) {
    try {
      await fs.rmdir(dir);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') errors.push(error);
    }
  }
  return errors.length ? { ...result, cleanup: { status: 'FAILED', errors } } : result;
}
