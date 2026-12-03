import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { readdir, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readBounded, runEvaluation } from './evaluate.ts';
import { EvaluationError } from './pipeline.ts';
import { MAX_REFERENCE_BYTES, partitionSchema, sha256 } from './reference.ts';

import { identifyExperiment, requireDeploymentTrust } from './freeze.ts';
import { traceSelectorSchema } from './evidence.ts';
import { finalizeReport, ReportPublicationError, writeReportExclusive } from './report.ts';

const repo = fileURLToPath(new URL('../../../../../', import.meta.url));
const cwd = { cwd: repo, encoding: 'utf8' as const };

async function repositoryPaths() {
  const paths = execFileSync('git', ['ls-files', '-z', '--',
    'backend/src/document-engine', 'backend/src/utils', 'backend/src/validators', 'backend/src/types/pdf-document.types.ts',
    'backend/src/types/ai-extraction.types.ts', 'package.json', 'package-lock.json'], cwd)
    .split('\0').filter(Boolean);
  const local = 'backend/src/document-engine/validation/enem/';
  paths.push(...(await readdir(join(repo, local))).filter(file => file.endsWith('.ts')).map(file => local + file));
  return paths;
}

export function resourceCheckpoint(phase: string): void {
  const mem = readFileSync('/proc/meminfo', 'utf8');
  const kib = (key: string) => Number(new RegExp('^' + key + ':\\s+(\\d+)', 'm').exec(mem)?.[1]);
  if (!Number.isFinite(kib('MemAvailable'))) throw new EvaluationError('resources', 'RESOURCE_UNOBSERVABLE');
  const total = kib('SwapTotal');
  const swap = total ? (total - kib('SwapFree')) / total : 0;
  const pressure = readFileSync('/proc/pressure/memory', 'utf8');
  const vmstat = execFileSync('vmstat', ['1', '5'], cwd);
  process.stderr.write(phase + '\n');
  for (const args of [['-h'], ['-b']]) process.stderr.write(execFileSync('free', args, cwd));
  process.stderr.write(readFileSync('/proc/swaps', 'utf8') + pressure + vmstat);
  const samples = vmstat.trim().split('\n').slice(3).map(line => line.trim().split(/\s+/u).map(Number));
  const persistentSwap = samples.length >= 4 && samples.every(row => row[6] + row[7] > 0 && (row[1] > 0 || row[15] >= 10));
  const full = Number(/^full avg10=([0-9.]+)/m.exec(pressure)?.[1] ?? 0);
  if (kib('MemAvailable') < 3 * 1024 * 1024 || swap > 0.95 || full >= 1 || persistentSwap) {
    throw new EvaluationError('resources', 'RESOURCE_PAUSE');
  }
}

async function emitStdout(payload: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const sink = process.stdout;
    const onError = (error: Error) => reject(error);
    sink.once('error', onError);
    sink.write(payload, error => {
      if (error) reject(error);
      else {
        sink.removeListener('error', onError);
        resolve();
      }
    });
  });
}

function requireOutsideRepository(root: string, target: string, error: string): void {
  const rel = relative(root, target);
  if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('../')) throw new Error(error);
}

async function main() {
  const [action, manifestPath, corpusPath, requested, ...args] = process.argv.slice(2);
  if (action !== 'run' || !manifestPath || !corpusPath || !requested) throw new Error('INVALID_ARGUMENTS');
  const partition = partitionSchema.parse(requested);
  if (partition === 'independent') requireDeploymentTrust();
  const inputCount = partition === 'independent' ? 3 : 0;
  const inputs = args.slice(0, inputCount);
  const flags = new Map<string, string>();
  for (let index = inputCount; index < args.length; index += 2) {
    const [flag, value] = args.slice(index, index + 2);
    if ((flag !== '--output' && flag !== '--trace') || flags.has(flag) || !value || value.startsWith('--')) {
      throw new Error('INVALID_ARGUMENTS');
    }
    flags.set(flag, value);
  }
  if (inputs.length !== inputCount) throw new Error('INVALID_ARGUMENTS');
  const output = flags.get('--output');
  const trace = flags.get('--trace');
  const traceSelector = trace ? traceSelectorSchema.parse(JSON.parse(trace)) : undefined;
  const [envelopePath, evidencePath, procedurePath] = inputs;
  const repository = await realpath(repo);
  const root = await realpath(corpusPath);
  requireOutsideRepository(repository, root, 'CORPUS_MUST_BE_OUTSIDE_REPOSITORY');
  const outputPath = output ? join(await realpath(dirname(resolve(output))), basename(output)) : undefined;
  if (outputPath) requireOutsideRepository(repository, outputPath, 'REPORT_MUST_BE_OUTSIDE_REPOSITORY');
  const read = (path: string) => readBounded(resolve(path), MAX_REFERENCE_BYTES);
  const manifest = await read(manifestPath);
  const identify = async () => identifyExperiment(repo, await repositoryPaths(),
    procedurePath ? await read(procedurePath) : undefined, traceSelector);
  const head = execFileSync('git', ['rev-parse', 'HEAD'], cwd).trim();
  const identity = await identify();
  const authorization = partition === 'independent' ? {
    envelope: JSON.parse((await read(envelopePath)).toString('utf8')),
    evidence: await read(evidencePath),
  } : undefined;
  if (partition === 'independent') resourceCheckpoint('before independent');
  const report = await runEvaluation({ root, manifest, partition, identity, authorization, traceSelector,
    checkpoint: (phase, doc) => resourceCheckpoint(phase + ' ' + doc.id) });
  process.exitCode = await finalizeReport({ head, ...report }, async () => {
    resourceCheckpoint('postflight');
    if (sha256(await read(manifestPath)) !== report.manifest ||
        execFileSync('git', ['rev-parse', 'HEAD'], cwd).trim() !== head) throw new Error('EXPERIMENTAL_INTEGRITY_CHANGED');
    for (const row of report.documents) if (row.reference) {
      if (sha256(await read(join(root, row.document.id + '.reference.json'))) !== row.reference.sha256) {
        throw new Error('EXPERIMENTAL_INTEGRITY_CHANGED');
      }
    }
    return identify();
  }, outputPath ? payload => writeReportExclusive(outputPath, payload) : emitStdout);
}

main().catch(error => {
  const code = error instanceof Error && /^[A-Z][A-Z_]+$/u.test(error.message) ? error.message : 'EVALUATION_FAILED';
  process.stderr.write(code + '\n');
  if (error instanceof ReportPublicationError) {
    if (error.result.cleanup.status === 'FAILED' && error.result.status !== 'PUBLISHED') {
      process.stderr.write('REPORT_TEMPORARY_CLEANUP_FAILED\n');
    }
    if (error.result.status === 'PUBLISHED') { process.exitCode = 2; return; }
    if (error.result.status === 'UNKNOWN') { process.exitCode = 3; return; }
  }
  process.exitCode = 1;
});
