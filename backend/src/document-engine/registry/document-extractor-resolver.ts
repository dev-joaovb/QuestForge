import type {
  DocumentExtractionOptions,
  DocumentExtractor,
  DocumentProfile,
  DocumentProfileSelectionMode,
} from '../contracts/index.ts';
import {
  validateDocumentDetectionResult,
  validateDocumentExtractionOptions,
} from '../validators/index.ts';
import { validateDocumentPreflight } from '../validators/document-validation.service.ts';
import type {
  DocumentExtractorRegistry,
  RegisteredDocumentExtractor,
} from './document-extractor.registry.ts';
import type { DocumentProfileRegistry } from './document-profile.registry.ts';
import { DocumentRegistryError } from './document-registry.error.ts';

export type AutomaticDocumentExtractionSettings = Pick<
  DocumentExtractionOptions,
  'maxQuestions' | 'timeoutMs' | 'signal'
>;

export interface ResolvedDocumentExtraction {
  readonly profile: DocumentProfile;
  readonly extractor: DocumentExtractor;
  readonly extractorVersion: string;
  readonly options: DocumentExtractionOptions;
}

interface Match {
  readonly profile: DocumentProfile;
  readonly registration: RegisteredDocumentExtractor;
  readonly confidence: number | null;
}

function requireOptions(input: unknown, mode: DocumentProfileSelectionMode): DocumentExtractionOptions {
  const validation = validateDocumentExtractionOptions(input);
  if (!validation.success || validation.data.selectionMode !== mode) {
    throw new DocumentRegistryError('INVALID_EXTRACTION_OPTIONS');
  }
  return Object.freeze(validation.data);
}

function selectMatch(matches: readonly Match[]): Match {
  if (matches.length === 0) {
    throw new DocumentRegistryError('NO_COMPATIBLE_CANDIDATES');
  }

  let best = matches[0];
  let tied = false;
  for (const candidate of matches.slice(1)) {
    if (candidate.confidence === null || best.confidence === null) {
      throw new DocumentRegistryError('AMBIGUOUS_SELECTION');
    }
    if (candidate.confidence > best.confidence) {
      best = candidate;
      tied = false;
    } else if (candidate.confidence === best.confidence) {
      tied = true;
    }
  }
  if (tied) {
    throw new DocumentRegistryError('AMBIGUOUS_SELECTION');
  }
  return best;
}

function resolveExtraction(
  profile: DocumentProfile,
  registration: RegisteredDocumentExtractor,
  options: DocumentExtractionOptions,
): ResolvedDocumentExtraction {
  return Object.freeze({
    profile,
    extractor: registration.extractor,
    extractorVersion: registration.version,
    options,
  });
}

/** Relaciona registros explícitos e resultados de detecção fornecidos pelo chamador. */
export class DocumentExtractorResolver {
  constructor(
    private readonly profiles: DocumentProfileRegistry,
    private readonly extractors: DocumentExtractorRegistry,
  ) {}

  /**
   * A versão do extrator é uma preferência explícita do chamador.
   * Quando omitida, a resolução exige uma única versão registrada.
   */
  resolveManual(options: DocumentExtractionOptions, extractorVersion?: string): ResolvedDocumentExtraction {
    const validated = requireOptions(options, 'MANUAL');
    const profile = this.profiles.resolve(validated.profileId, validated.profileVersion);
    if (profile.status === 'DRAFT') {
      throw new DocumentRegistryError('PROFILE_DRAFT');
    }
    if (profile.status === 'DISABLED') {
      throw new DocumentRegistryError('PROFILE_DISABLED');
    }

    const registration = this.extractors.resolve(profile.extractorId, extractorVersion);
    return resolveExtraction(profile, registration, validated);
  }

  /**
   * Um MATCH operacional é elegível. POSSIBLE_MATCH e NO_MATCH são informativos.
   * Havendo vários MATCH, prevalece a maior confiança numérica sem empate.
   * A versão declarada confirma a identidade da detecção. Sua seleção exige
   * uma única versão instalada para o perfil.
   */
  resolveAutomatic(
    detections: readonly unknown[],
    settings: AutomaticDocumentExtractionSettings,
  ): ResolvedDocumentExtraction {
    if (!validateDocumentPreflight(detections).success || !Array.isArray(detections)) {
      throw new DocumentRegistryError('INVALID_DETECTION');
    }

    const seen = new Set<DocumentProfile>();
    const matches: Match[] = [];
    for (const input of detections) {
      const result = validateDocumentDetectionResult(input);
      if (!result.success) {
        throw new DocumentRegistryError('INVALID_DETECTION');
      }

      const detection = result.data;
      const profile = this.profiles.resolve(detection.profileId, detection.profileVersion);
      if (profile.status !== 'ACTIVE') {
        continue;
      }
      if (detection.extractorId !== profile.extractorId) {
        throw new DocumentRegistryError('INCOMPATIBLE_EXTRACTOR');
      }
      const registration = this.extractors.resolve(profile.extractorId, detection.extractorVersion);
      if (seen.has(profile)) {
        throw new DocumentRegistryError('DUPLICATE_DETECTION');
      }
      seen.add(profile);

      if (detection.status === 'MATCH') {
        this.extractors.resolve(profile.extractorId);
        matches.push({
          profile,
          registration,
          confidence: detection.confidence,
        });
      }
    }

    const { profile, registration } = selectMatch(matches);
    if (
      !validateDocumentPreflight(settings).success ||
      typeof settings !== 'object' || settings === null ||
      'profileId' in settings || 'profileVersion' in settings || 'selectionMode' in settings
    ) {
      throw new DocumentRegistryError('INVALID_EXTRACTION_OPTIONS');
    }
    const options = requireOptions({
      ...settings,
      profileId: profile.id,
      profileVersion: profile.version,
      selectionMode: 'AUTO',
    }, 'AUTO');
    return resolveExtraction(profile, registration, options);
  }
}
