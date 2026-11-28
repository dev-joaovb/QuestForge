import {
  documentIdentifierSchema,
  documentVersionSchema,
} from '../validators/document-primitives.schema.ts';
import { DocumentRegistryError } from './document-registry.error.ts';

export function isDocumentId(value: unknown): value is string {
  return typeof value === 'string' && documentIdentifierSchema.safeParse(value).success;
}

export function isDocumentVersion(value: unknown): value is string {
  return typeof value === 'string' && documentVersionSchema.safeParse(value).success;
}

export function assertDocumentIdentity(id: string, version: string): void {
  if (!isDocumentId(id) || !isDocumentVersion(version)) {
    throw new DocumentRegistryError('INVALID_IDENTITY');
  }
}

export class VersionedDocumentIndex<T extends { readonly id: string; readonly version: string }> {
  readonly #entries = new Map<string, Map<string, T>>();

  add(entry: T): boolean {
    let versions = this.#entries.get(entry.id);
    if (!versions) {
      versions = new Map();
      this.#entries.set(entry.id, versions);
    }
    if (versions.has(entry.version)) {
      return false;
    }
    versions.set(entry.version, entry);
    return true;
  }

  versions(id: string): ReadonlyMap<string, T> | undefined {
    return this.#entries.get(id);
  }

  list(): T[] {
    return Array.from(this.#entries.values()).flatMap(versions => [...versions.values()]);
  }
}
