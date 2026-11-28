import { types as nodeTypes } from 'node:util';

import type { DocumentExtractor } from '../contracts/index.ts';
import { documentNonEmptyTextSchema } from '../validators/document-primitives.schema.ts';
import { DocumentRegistryError } from './document-registry.error.ts';
import {
  assertDocumentIdentity,
  isDocumentId,
  isDocumentVersion,
  VersionedDocumentIndex,
} from './versioned-document-index.ts';

export interface RegisteredDocumentExtractor {
  readonly id: string;
  readonly version: string;
  readonly name: string;
  readonly extractor: DocumentExtractor;
}

function readDataProperty(instance: object, key: keyof DocumentExtractor): unknown {
  let current: object | null = instance;
  while (current !== null && !nodeTypes.isProxy(current)) {
    const descriptor = Object.getOwnPropertyDescriptor(current, key);
    if (descriptor) {
      return descriptor.value;
    }
    current = Object.getPrototypeOf(current);
  }
  return undefined;
}

/**
 * Registra estratégias internas fornecidas pelo chamador.
 * A inscrição verifica a forma da estratégia e preserva sua instância.
 */
export class DocumentExtractorRegistry {
  readonly #index = new VersionedDocumentIndex<RegisteredDocumentExtractor>();

  register(extractor: DocumentExtractor): RegisteredDocumentExtractor {
    if (typeof extractor !== 'object' || extractor === null) {
      throw new DocumentRegistryError('INVALID_EXTRACTOR');
    }

    const id = readDataProperty(extractor, 'id');
    const version = readDataProperty(extractor, 'version');
    const name = readDataProperty(extractor, 'name');
    if (
      !isDocumentId(id) || !isDocumentVersion(version) ||
      typeof name !== 'string' || !documentNonEmptyTextSchema.safeParse(name).success ||
      typeof readDataProperty(extractor, 'detect') !== 'function' ||
      typeof readDataProperty(extractor, 'extract') !== 'function'
    ) {
      throw new DocumentRegistryError('INVALID_EXTRACTOR');
    }

    const entry = Object.freeze({ id, version, name, extractor });
    if (!this.#index.add(entry)) {
      throw new DocumentRegistryError('DUPLICATE_EXTRACTOR');
    }
    return entry;
  }

  has(id: string, version?: string): boolean {
    const versions = this.#index.versions(id);
    return version === undefined ? versions !== undefined : versions?.has(version) === true;
  }

  list(): readonly RegisteredDocumentExtractor[] {
    return this.#index.list();
  }

  resolve(id: string, version?: string): RegisteredDocumentExtractor {
    if (version === undefined) {
      if (!isDocumentId(id)) {
        throw new DocumentRegistryError('INVALID_IDENTITY');
      }
    } else {
      assertDocumentIdentity(id, version);
    }

    const versions = this.#index.versions(id);
    if (!versions) {
      throw new DocumentRegistryError('EXTRACTOR_NOT_FOUND');
    }
    if (version !== undefined) {
      const entry = versions.get(version);
      if (!entry) {
        throw new DocumentRegistryError('EXTRACTOR_VERSION_NOT_FOUND');
      }
      return entry;
    }
    if (versions.size > 1) {
      throw new DocumentRegistryError('AMBIGUOUS_EXTRACTOR_VERSION');
    }
    return versions.values().next().value!;
  }
}
