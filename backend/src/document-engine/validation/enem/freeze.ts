import { createHash, createPublicKey, verify } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readdir, realpath, stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, extname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { type TraceSelector } from './evidence.ts';
import { EVALUATION_PARAMETERS, EVALUATION_PROTOCOL, sha256 } from './reference.ts';

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const inventory = z.strictObject({
  implementation: digest, protocolDocument: digest, runtime: digest, parameters: digest, procedure: digest.nullable(),
});
export type ExperimentalIdentity = z.infer<typeof inventory>;
const purpose = z.literal('AUTHORIZE_INDEPENDENT_EVALUATION');
const principalId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,95}$/u);
const snapshotSchema = z.strictObject({
  protocol: z.literal(EVALUATION_PROTOCOL), manifest: digest, identity: inventory,
  partition: z.literal('independent'), references: z.record(principalId, digest),
  purpose, reviewEvidence: digest, trustPolicy: digest, reviewer: principalId, authorizer: principalId,
});
export type Snapshot = z.infer<typeof snapshotSchema>;

const authorizationSchema = z.strictObject({
  payload: z.string().max(64_000).regex(/^[A-Za-z0-9+/=]+$/u),
  reviewSignature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/u),
  authorizationSignature: z.string().regex(/^[A-Za-z0-9+/]{86}==$/u),
});

const principal = z.strictObject({ id: principalId, fingerprint: digest, publicKey: z.string().max(4096) });
const policySchema = z.strictObject({
  protocol: z.literal(EVALUATION_PROTOCOL), purpose, partition: z.literal('independent'),
  evidenceProfile: z.literal('REVIEW_ARTIFACT_SHA256'),
  roles: z.strictObject({ reviewer: principal, authorizer: principal }),
});

export interface IndependentAuthorization {
  readonly envelope: unknown;
  readonly evidence: Uint8Array;
}

interface AnchoredPolicy {
  readonly policy: Uint8Array;
  readonly trustedDigest: string;
}

// Provisioning belongs to an external deployment review. The CLI cannot inject this anchor.
function deploymentTrust(): AnchoredPolicy | undefined {
  return undefined;
}

export function requireDeploymentTrust(): AnchoredPolicy {
  const trust = deploymentTrust();
  if (!trust) throw new Error('INDEPENDENT_TRUST_NOT_PROVISIONED');
  return trust;
}

export function verifyDeploymentAuthorization(authorization: IndependentAuthorization | undefined): Snapshot {
  if (!authorization) throw new Error('INDEPENDENT_AUTHORIZATION_REQUIRED');
  return verifyAuthorization(authorization, requireDeploymentTrust());
}

export function verifyAuthorization(
  authorization: IndependentAuthorization | undefined, anchoredPolicy?: AnchoredPolicy,
): Snapshot {
  if (!authorization) throw new Error('INDEPENDENT_AUTHORIZATION_REQUIRED');
  if (!anchoredPolicy) throw new Error('INDEPENDENT_TRUST_NOT_PROVISIONED');
  const policyBytes = Buffer.from(anchoredPolicy.policy);
  if (sha256(policyBytes) !== anchoredPolicy.trustedDigest) throw new Error('INDEPENDENT_POLICY_UNTRUSTED');
  const policy = policySchema.parse(JSON.parse(policyBytes.toString('utf8')));
  const { reviewer, authorizer } = policy.roles;
  const { payload, reviewSignature, authorizationSignature } = authorizationSchema.parse(authorization.envelope);
  const bytes = Buffer.from(payload, 'base64');
  const snapshot = snapshotSchema.parse(JSON.parse(bytes.toString('utf8')));
  if (snapshot.trustPolicy !== anchoredPolicy.trustedDigest ||
      snapshot.reviewer !== reviewer.id || snapshot.authorizer !== authorizer.id || reviewer.id === authorizer.id) {
    throw new Error('INDEPENDENT_ROLE_MISMATCH');
  }
  const keys = [reviewer, authorizer].map(entry => {
    const key = createPublicKey(entry.publicKey);
    if (key.asymmetricKeyType !== 'ed25519' || sha256(key.export({ type: 'spki', format: 'der' })) !== entry.fingerprint) {
      throw new Error('INDEPENDENT_POLICY_KEY_INVALID');
    }
    return key;
  });
  if (keys[0].equals(keys[1]) ||
      !verify(null, bytes, keys[0], Buffer.from(reviewSignature, 'base64')) ||
      !verify(null, bytes, keys[1], Buffer.from(authorizationSignature, 'base64'))) {
    throw new Error('INDEPENDENT_SIGNATURE_INVALID');
  }
  if (!authorization.evidence.byteLength || sha256(authorization.evidence) !== snapshot.reviewEvidence) {
    throw new Error('INDEPENDENT_REVIEW_EVIDENCE_REQUIRED');
  }
  return snapshot;
}

export function sameIdentity(left: ExperimentalIdentity, right: ExperimentalIdentity): boolean {
  return Object.entries(left).every(([key, value]) => right[key as keyof ExperimentalIdentity] === value);
}

async function fileDigest(path: string): Promise<string> {
  const target = await realpath(path);
  const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const initial = await handle.stat({ bigint: true });
    const maxBytes = 192 * 1024 * 1024;
    if (!initial.isFile() || initial.size > maxBytes) throw new Error('EXPERIMENTAL_INVENTORY_LIMIT');
    const hash = createHash('sha256');
    const buffer = Buffer.allocUnsafe(64 * 1024);
    let size = 0;
    while (size <= maxBytes) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, maxBytes + 1 - size), size);
      if (!bytesRead) break;
      size += bytesRead;
      hash.update(buffer.subarray(0, bytesRead));
    }
    const current = await stat(path, { bigint: true });
    if (BigInt(size) !== initial.size || current.size !== initial.size || current.ino !== initial.ino ||
        current.dev !== initial.dev || current.mtimeNs !== initial.mtimeNs || current.ctimeNs !== initial.ctimeNs) {
      throw new Error('EXPERIMENTAL_FILE_CHANGED');
    }
    return hash.digest('hex');
  } finally {
    await handle.close();
  }
}

async function inventoryDigest(root: string, entries: readonly string[]): Promise<string> {
  const contents: [string, string][] = [];
  let visited = 0;
  async function visit(name: string): Promise<void> {
    if (++visited > 3500) throw new Error('EXPERIMENTAL_INVENTORY_LIMIT');
    const path = join(root, name);
    if ((await stat(path)).isDirectory()) {
      for (const entry of (await readdir(path, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
        if (entry.isDirectory() || ['.js', '.mjs', '.cjs', '.wasm', '.bcmap', '.pfb', '.ttf'].includes(extname(entry.name))) {
          await visit(join(name, entry.name));
        }
      }
    } else contents.push([name, await fileDigest(path)]);
  }
  for (const entry of [...new Set(entries)].sort()) await visit(entry);
  return sha256(JSON.stringify(contents));
}

export async function identifyExperiment(
  repo: string, repositoryPaths: readonly string[], procedure: Uint8Array | undefined, trace?: TraceSelector,
): Promise<ExperimentalIdentity> {
  const pdfEntry = fileURLToPath(import.meta.resolve('pdfjs-dist/legacy/build/pdf.mjs'));
  const pdfRoot = dirname(dirname(dirname(pdfEntry)));
  const zodEntry = fileURLToPath(import.meta.resolve('zod'));
  const zodRoot = dirname(zodEntry);
  const pdfRequire = createRequire(pdfEntry);
  const canvasEntry = pdfRequire.resolve('@napi-rs/canvas');
  const canvasRoot = dirname(canvasEntry);
  const systemFontDiscoveryDisabled = Boolean(process.env.DISABLE_SYSTEM_FONTS_LOAD);
  pdfRequire('@napi-rs/canvas');
  const native = Object.keys(pdfRequire.cache).filter(path => path.endsWith('.node') &&
    (path.startsWith(canvasRoot + '/') || path.startsWith(canvasRoot + '-')));
  if (native.length !== 1) throw new Error('EXPERIMENTAL_NATIVE_BINDING_UNVERIFIED');

  return {
    implementation: await inventoryDigest(repo, repositoryPaths),
    protocolDocument: await fileDigest(join(repo, 'docs/experiments/enem-official-validation.md')),
    runtime: sha256(JSON.stringify({
      versions: process.versions, platform: process.platform, arch: process.arch,
      flags: process.execArgv, nodeOptions: process.env.NODE_OPTIONS ?? null, systemFontDiscoveryDisabled,
      node: await fileDigest(await realpath(process.execPath)),
      pdfjs: await inventoryDigest(pdfRoot, ['package.json', relative(pdfRoot, pdfEntry),
        'legacy/build/pdf.worker.mjs', 'wasm', 'cmaps', 'standard_fonts']),
      zod: await inventoryDigest(zodRoot, ['package.json', relative(zodRoot, zodEntry), 'v4']),
      canvas: await inventoryDigest(canvasRoot, ['package.json', 'index.js', 'geometry.js', 'load-image.js', 'js-binding.js']),
      canvasNative: await fileDigest(native[0]),
    })),
    parameters: sha256(JSON.stringify({ ...EVALUATION_PARAMETERS,
      trace: trace ? [trace.page ?? null, trace.block ?? null, trace.anchor ?? null] : null })),
    procedure: procedure ? sha256(procedure) : null,
  };
}
