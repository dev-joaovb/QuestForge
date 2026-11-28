import type { DocumentProfile } from '../contracts/index.ts';
import { validateDocumentProfile } from '../validators/index.ts';
import { DocumentRegistryError } from './document-registry.error.ts';
import {
  assertDocumentIdentity,
  VersionedDocumentIndex,
} from './versioned-document-index.ts';

/** Cadastro de configuração. A disponibilidade operacional é decidida pelo resolvedor. */
export class DocumentProfileRegistry {
  readonly #index = new VersionedDocumentIndex<DocumentProfile>();

  register(input: unknown): DocumentProfile {
    const result = validateDocumentProfile(input);
    if (!result.success) {
      throw new DocumentRegistryError('INVALID_PROFILE');
    }

    const profile = result.data;
    Object.freeze(profile.capabilities.supportedQuestionTypes);
    Object.freeze(profile.capabilities);
    Object.freeze(profile);

    if (!this.#index.add(profile)) {
      throw new DocumentRegistryError('DUPLICATE_PROFILE');
    }
    return profile;
  }

  list(): readonly DocumentProfile[] {
    return this.#index.list();
  }

  resolve(id: string, version: string): DocumentProfile {
    assertDocumentIdentity(id, version);
    const versions = this.#index.versions(id);
    if (!versions) {
      throw new DocumentRegistryError('PROFILE_NOT_FOUND');
    }
    const profile = versions.get(version);
    if (!profile) {
      throw new DocumentRegistryError('PROFILE_VERSION_NOT_FOUND');
    }
    return profile;
  }
}
