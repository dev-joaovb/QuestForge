// @vitest-environment node

import { describe, expect, it, vi } from 'vitest';

import type {
  DocumentDetectionResult,
  DocumentExtractionOptions,
  DocumentExtractor,
  DocumentProfile,
} from '../src/document-engine/contracts/index.ts';
import {
  DocumentExtractorRegistry,
  DocumentExtractorResolver,
  DocumentProfileRegistry,
  DocumentRegistryError,
} from '../src/document-engine/registry/index.ts';
import type { DocumentRegistryErrorCode } from '../src/document-engine/registry/index.ts';
import { DOCUMENT_VALIDATION_LIMITS as LIMITS } from '../src/document-engine/validators/index.ts';

function createExtractor(id = 'extractor-a', version = '1') {
  return {
    id,
    version,
    name: 'Estratégia de teste',
    calls: 0,
    detect: vi.fn<DocumentExtractor['detect']>(),
    extract: vi.fn<DocumentExtractor['extract']>(),
  } satisfies DocumentExtractor & { calls: number };
}

function createProfile(overrides: Partial<DocumentProfile> = {}): DocumentProfile {
  return {
    id: 'profile-a',
    version: '1',
    name: 'Perfil de teste',
    description: null,
    kind: 'SPECIALIZED',
    status: 'ACTIVE',
    extractorId: 'extractor-a',
    capabilities: {
      supportedQuestionTypes: ['MULTIPLE_CHOICE', 'TRUE_FALSE'],
      supportsSharedContexts: true,
      supportsVisualContent: true,
      supportsCrossPageQuestions: false,
      supportsOfficialAnswerKeys: true,
      supportsRepeatedQuestionNumbers: false,
    },
    ...overrides,
  };
}

function createDetection(
  profile: DocumentProfile,
  overrides: Partial<DocumentDetectionResult> = {},
): DocumentDetectionResult {
  return {
    profileId: profile.id,
    profileVersion: profile.version,
    extractorId: profile.extractorId,
    extractorVersion: '1',
    status: 'MATCH',
    confidence: 0.7,
    reasons: [],
    sources: [],
    ...overrides,
  };
}

const settings = { maxQuestions: 20, timeoutMs: 500 };

function manualOptions(profile: DocumentProfile): DocumentExtractionOptions {
  return {
    ...settings,
    profileId: profile.id,
    profileVersion: profile.version,
    selectionMode: 'MANUAL',
  };
}

function expectRegistryError(action: () => unknown, code: DocumentRegistryErrorCode): void {
  expect(action).toThrow(expect.objectContaining({ constructor: DocumentRegistryError, code }));
}

describe('DocumentExtractorRegistry', () => {
  it('registra por ID e versão sem executar as operações da estratégia', () => {
    const registry = new DocumentExtractorRegistry();
    const extractor = createExtractor();
    const entry = registry.register(extractor);

    expect(entry).toMatchObject({ id: 'extractor-a', version: '1', name: extractor.name });
    expect(registry.resolve('extractor-a')).toBe(entry);
    expect(registry.resolve('extractor-a', '1').extractor).toBe(extractor);
    expect(registry.has('extractor-a')).toBe(true);
    expect(registry.has('extractor-a', '1')).toBe(true);
    expect(registry.has('extractor-a', '2')).toBe(false);
    expect(registry.has('unknown')).toBe(false);
    expect(registry.list()).toEqual([entry]);
    expect(extractor.detect).not.toHaveBeenCalled();
    expect(extractor.extract).not.toHaveBeenCalled();
  });

  it('aceita métodos de classe e preserva estado operacional por instância', () => {
    class ClassExtractor implements DocumentExtractor {
      readonly id = 'class';
      readonly version = '1';
      readonly name = 'Classe de teste';
      calls = 0;
      async detect(): Promise<never> { throw new Error('detecção inesperada'); }
      async extract(): Promise<never> { throw new Error('extração inesperada'); }
    }

    const registry = new DocumentExtractorRegistry();
    const extractor = new ClassExtractor();
    registry.register(extractor);
    extractor.calls++;
    const resolved = registry.resolve('class').extractor;
    expect(resolved).toBe(extractor);
    expect(extractor.calls).toBe(1);
  });

  it('protege a identidade cadastrada e entrega listas independentes', () => {
    const registry = new DocumentExtractorRegistry();
    const extractor = createExtractor();
    const entry = registry.register(extractor);
    const listed = [...registry.list()];
    (registry.list() as unknown[]).splice(0);
    extractor.id = 'changed';
    extractor.version = 'changed';
    extractor.name = 'changed';

    expect(Object.isFrozen(entry)).toBe(true);
    expect(registry.list()).toEqual(listed);
    expect(registry.resolve('extractor-a', '1')).toMatchObject({
      id: 'extractor-a', version: '1', name: 'Estratégia de teste',
    });
    expect(registry.has('changed')).toBe(false);
  });

  it('exige versão explícita quando o ID possui múltiplas versões', () => {
    const registry = new DocumentExtractorRegistry();
    const first = createExtractor('extractor-a', '2');
    const second = createExtractor('extractor-a', '10');
    registry.register(first);
    registry.register(second);

    expectRegistryError(() => registry.resolve('extractor-a'), 'AMBIGUOUS_EXTRACTOR_VERSION');
    expect(registry.resolve('extractor-a', '2').extractor).toBe(first);
    expect(registry.resolve('extractor-a', '10').extractor).toBe(second);
  });

  it('distingue duplicidade, ID ausente e versão ausente', () => {
    const registry = new DocumentExtractorRegistry();
    const original = createExtractor();
    registry.register(original);

    expectRegistryError(() => registry.register(createExtractor()), 'DUPLICATE_EXTRACTOR');
    expectRegistryError(() => registry.resolve('absent'), 'EXTRACTOR_NOT_FOUND');
    expectRegistryError(() => registry.resolve(original.id, '2'), 'EXTRACTOR_VERSION_NOT_FOUND');
    expectRegistryError(() => registry.resolve(' ', '1'), 'INVALID_IDENTITY');
    expectRegistryError(() => registry.resolve(original.id, ''), 'INVALID_IDENTITY');
    expect(registry.resolve(original.id).extractor).toBe(original);
  });

  it.each([
    ['id vazio', { id: ' ' }],
    ['id longo', { id: 'a'.repeat(LIMITS.MAX_IDENTIFIER_LENGTH + 1) }],
    ['versão longa', { version: 'v'.repeat(LIMITS.MAX_VERSION_LENGTH + 1) }],
    ['nome vazio', { name: ' ' }],
    ['detecção ausente', { detect: undefined }],
    ['extração inválida', { extract: true }],
  ])('rejeita %s no registro', (_label, overrides) => {
    const registry = new DocumentExtractorRegistry();
    const extractor = { ...createExtractor(), ...overrides } as DocumentExtractor;
    expectRegistryError(() => registry.register(extractor), 'INVALID_EXTRACTOR');
    expect(registry.list()).toEqual([]);
  });

  it('rejeita getters e proxies sem executar código durante a inspeção', () => {
    const registry = new DocumentExtractorRegistry();
    const effect = vi.fn(() => { throw new Error('efeito inesperado'); });
    const accessor = Object.defineProperty(createExtractor(), 'detect', { get: effect });
    const proxy = new Proxy(createExtractor(), { get: effect, getOwnPropertyDescriptor: effect });

    expectRegistryError(() => registry.register(accessor), 'INVALID_EXTRACTOR');
    expectRegistryError(() => registry.register(proxy), 'INVALID_EXTRACTOR');
    expect(effect).not.toHaveBeenCalled();
  });

  it('mantém instâncias de registro independentes', () => {
    const first = new DocumentExtractorRegistry();
    const second = new DocumentExtractorRegistry();
    const extractor = createExtractor();
    first.register(extractor);

    expect(second.list()).toEqual([]);
    expectRegistryError(() => second.resolve(extractor.id), 'EXTRACTOR_NOT_FOUND');
    expect(second.register(createExtractor()).extractor).not.toBe(extractor);
  });
});

describe('DocumentProfileRegistry', () => {
  it.each([
    ['SPECIALIZED', 'ACTIVE'],
    ['CONFIGURABLE', 'DRAFT'],
    ['GENERIC', 'DISABLED'],
  ] as const)('cadastra perfil %s no estado %s sem exigir extrator no cadastro', (kind, status) => {
    const registry = new DocumentProfileRegistry();
    const input = createProfile({ kind, status, extractorId: 'unavailable' });
    const profile = registry.register(input);

    expect(registry.resolve(input.id, input.version)).toBe(profile);
    expect(registry.list()).toEqual([input]);
    expect(profile.capabilities).toEqual(input.capabilities);
  });

  it('não compartilha o perfil nem as capacidades mutáveis da entrada', () => {
    const registry = new DocumentProfileRegistry();
    const supportedQuestionTypes: ('MULTIPLE_CHOICE' | 'TRUE_FALSE')[] = ['MULTIPLE_CHOICE'];
    const capabilities = { ...createProfile().capabilities, supportedQuestionTypes };
    const input = { ...createProfile(), capabilities };
    const profile = registry.register(input);

    input.name = 'alterado';
    capabilities.supportsVisualContent = false;
    supportedQuestionTypes.push('TRUE_FALSE');

    expect(profile.name).toBe('Perfil de teste');
    expect(profile.capabilities.supportsVisualContent).toBe(true);
    expect(profile.capabilities.supportedQuestionTypes).toEqual(['MULTIPLE_CHOICE']);
    expect(Object.isFrozen(profile)).toBe(true);
    expect(Object.isFrozen(profile.capabilities)).toBe(true);
    expect(Object.isFrozen(profile.capabilities.supportedQuestionTypes)).toBe(true);
    expect(Object.isFrozen(input)).toBe(false);
    expect(Object.isFrozen(capabilities)).toBe(false);
    expect(Object.isFrozen(supportedQuestionTypes)).toBe(false);
  });

  it('rejeita perfis estruturalmente inválidos sem expor o valor recebido', () => {
    const registry = new DocumentProfileRegistry();
    const input = { ...createProfile(), status: 'SYNTHETIC_PRIVATE_VALUE' };

    expectRegistryError(() => registry.register(input), 'INVALID_PROFILE');
    expect(() => registry.register(input)).toThrow(
      new DocumentRegistryError('INVALID_PROFILE'),
    );
    expect(registry.list()).toEqual([]);
  });

  it('resolve versões exatas e distingue duplicidade, perfil ausente e versão ausente', () => {
    const registry = new DocumentProfileRegistry();
    const first = registry.register(createProfile());
    const second = registry.register(createProfile({ version: '2' }));

    expect(registry.resolve(first.id, '1')).toBe(first);
    expect(registry.resolve(first.id, '2')).toBe(second);
    expectRegistryError(() => registry.resolve(first.id, '3'), 'PROFILE_VERSION_NOT_FOUND');
    expectRegistryError(() => registry.resolve('absent', '1'), 'PROFILE_NOT_FOUND');
    expectRegistryError(() => registry.resolve(first.id, ''), 'INVALID_IDENTITY');
    expectRegistryError(() => registry.register(first), 'DUPLICATE_PROFILE');
    expect(registry.list()).toEqual([first, second]);
  });

  it('mantém instâncias de registro independentes', () => {
    const first = new DocumentProfileRegistry();
    const second = new DocumentProfileRegistry();
    const profile = first.register(createProfile());
    expectRegistryError(() => second.resolve(profile.id, profile.version), 'PROFILE_NOT_FOUND');
    expect(second.register(profile)).not.toBe(profile);
  });
});

function resolverFixture() {
  const profiles = new DocumentProfileRegistry();
  const extractors = new DocumentExtractorRegistry();
  const resolver = new DocumentExtractorResolver(profiles, extractors);
  const first = profiles.register(createProfile());
  const firstExtractor = createExtractor();
  extractors.register(firstExtractor);
  return { profiles, extractors, resolver, first, firstExtractor };
}

describe('DocumentExtractorResolver — seleção manual', () => {
  it('resolve o perfil exato e preserva as identidades da estratégia e do sinal', () => {
    const { resolver, first, firstExtractor, profiles } = resolverFixture();
    const second = profiles.register(createProfile({ version: '2' }));
    const signal = new AbortController().signal;
    const options = { ...manualOptions(second), signal };
    const result = resolver.resolveManual(options);

    expect(result.profile).toBe(second);
    expect(result.profile).not.toBe(first);
    expect(result.extractor).toBe(firstExtractor);
    expect(result.extractorVersion).toBe('1');
    expect(result.options).toEqual(options);
    expect(result.options.signal).toBe(signal);
    expect(Object.isFrozen(options)).toBe(false);
    expect(firstExtractor.detect).not.toHaveBeenCalled();
    expect(firstExtractor.extract).not.toHaveBeenCalled();
  });

  it.each([
    ['DRAFT', 'PROFILE_DRAFT'],
    ['DISABLED', 'PROFILE_DISABLED'],
  ] as const)('impede o processamento de perfil %s', (status, code) => {
    const { resolver, profiles } = resolverFixture();
    const profile = profiles.register(createProfile({ id: 'unavailable', status }));
    expectRegistryError(() => resolver.resolveManual(manualOptions(profile)), code);
  });

  it('impede o processamento mesmo de perfil ativo com extrator ausente', () => {
    const { resolver, profiles } = resolverFixture();
    const profile = profiles.register(createProfile({ id: 'other', extractorId: 'missing' }));
    expectRegistryError(() => resolver.resolveManual(manualOptions(profile)), 'EXTRACTOR_NOT_FOUND');
  });

  it('propaga identidades inexistentes e rejeita opções inválidas ou inconsistentes', () => {
    const { resolver, first } = resolverFixture();
    const options = manualOptions(first);
    expectRegistryError(() => resolver.resolveManual({ ...options, profileId: 'missing' }), 'PROFILE_NOT_FOUND');
    expectRegistryError(() => resolver.resolveManual({ ...options, profileVersion: '2' }), 'PROFILE_VERSION_NOT_FOUND');
    expectRegistryError(() => resolver.resolveManual({ ...options, profileId: ' ' }), 'INVALID_EXTRACTION_OPTIONS');
    expectRegistryError(() => resolver.resolveManual({ ...options, selectionMode: 'AUTO' }), 'INVALID_EXTRACTION_OPTIONS');
    expectRegistryError(() => resolver.resolveManual({ ...options, timeoutMs: 0 }), 'INVALID_EXTRACTION_OPTIONS');
  });

  it('desambigua a versão do extrator somente mediante escolha explícita', () => {
    const { resolver, first, extractors } = resolverFixture();
    const selected = createExtractor(first.extractorId, '2');
    extractors.register(selected);
    extractors.register(createExtractor('unrelated', '3'));
    const options = manualOptions(first);

    expectRegistryError(() => resolver.resolveManual(options), 'AMBIGUOUS_EXTRACTOR_VERSION');
    expectRegistryError(() => resolver.resolveManual(options, '3'), 'EXTRACTOR_VERSION_NOT_FOUND');
    expect(resolver.resolveManual(options, '2')).toMatchObject({ extractorVersion: '2' });
    expect(resolver.resolveManual(options, '2').extractor).toBe(selected);
  });
});

describe('DocumentExtractorResolver — seleção automática', () => {
  it('resolve o MATCH de maior confiança independentemente da ordem e sem rodar estratégias', () => {
    const { resolver, first, profiles, extractors, firstExtractor } = resolverFixture();
    const second = profiles.register(createProfile({ version: '2' }));
    const third = profiles.register(createProfile({ id: 'profile-b', extractorId: 'extractor-b' }));
    const otherExtractor = createExtractor('extractor-b');
    extractors.register(otherExtractor);
    const input = Object.freeze([
      Object.freeze(createDetection(first, { confidence: 0.2 })),
      Object.freeze(createDetection(second, { status: 'POSSIBLE_MATCH', confidence: 1 })),
      Object.freeze(createDetection(third, { confidence: 0.9 })),
    ]);
    const signal = new AbortController().signal;
    const options = { ...settings, signal };

    for (const detections of [input, [...input].reverse()]) {
      const result = resolver.resolveAutomatic(detections, options);
      expect(result.profile).toBe(third);
      expect(result.extractor).toBe(otherExtractor);
      expect(result.extractorVersion).toBe('1');
      expect(result.options).toEqual({
        ...settings, signal, profileId: third.id, profileVersion: third.version,
        selectionMode: 'AUTO',
      });
      expect(result.options.signal).toBe(signal);
    }
    expect(options).toEqual({ ...settings, signal });
    for (const extractor of [firstExtractor, otherExtractor]) {
      expect(extractor.detect).not.toHaveBeenCalled();
      expect(extractor.extract).not.toHaveBeenCalled();
    }
  });

  it('aceita um único MATCH sem confiança declarada', () => {
    const { resolver, first } = resolverFixture();
    expect(resolver.resolveAutomatic([createDetection(first, { confidence: null })], settings).profile).toBe(first);
  });

  it.each([0.7, null])('rejeita empate ou confiança incomparável (%s)', (confidence) => {
    const { resolver, first, profiles } = resolverFixture();
    const second = profiles.register(createProfile({ version: '2' }));
    const inputs = [createDetection(first), createDetection(second, { confidence })];

    expectRegistryError(() => resolver.resolveAutomatic(inputs, settings), 'AMBIGUOUS_SELECTION');
    expectRegistryError(() => resolver.resolveAutomatic([...inputs].reverse(), settings), 'AMBIGUOUS_SELECTION');
  });

  it('aceita confiança superior a empates entre candidatos menos confiantes', () => {
    const { resolver, first, profiles } = resolverFixture();
    const second = profiles.register(createProfile({ version: '2' }));
    const best = profiles.register(createProfile({ version: '3' }));
    const inputs = [createDetection(first), createDetection(second), createDetection(best, { confidence: 1 })];
    expect(resolver.resolveAutomatic(inputs, settings).profile).toBe(best);
  });

  it('exclui rascunhos e desativados e exige MATCH, mesmo para perfil genérico', () => {
    const { resolver, first, profiles } = resolverFixture();
    const draft = profiles.register(createProfile({ id: 'draft', status: 'DRAFT', extractorId: 'missing' }));
    const disabled = profiles.register(createProfile({ id: 'disabled', status: 'DISABLED' }));
    const generic = profiles.register(createProfile({ id: 'generic', kind: 'GENERIC' }));
    const detections = [
      createDetection(first, { status: 'NO_MATCH' }),
      createDetection(draft, { confidence: 1 }),
      createDetection(disabled, { confidence: 1 }),
      createDetection(generic, { status: 'POSSIBLE_MATCH', confidence: 1 }),
    ];
    expectRegistryError(() => resolver.resolveAutomatic(detections, settings), 'NO_COMPATIBLE_CANDIDATES');
    expectRegistryError(() => resolver.resolveAutomatic([], settings), 'NO_COMPATIBLE_CANDIDATES');
  });

  it('rejeita resultado de detecção inválido e identidade incompatível', () => {
    const { resolver, first } = resolverFixture();
    const detection = createDetection(first);
    expectRegistryError(() => resolver.resolveAutomatic([{ ...detection, confidence: 2 }], settings), 'INVALID_DETECTION');
    expectRegistryError(() => resolver.resolveAutomatic([{ ...detection, extractorId: 'other' }], settings), 'INCOMPATIBLE_EXTRACTOR');
    expectRegistryError(() => resolver.resolveAutomatic([{ ...detection, extractorVersion: '2' }], settings), 'EXTRACTOR_VERSION_NOT_FOUND');
    expectRegistryError(() => resolver.resolveAutomatic([{ ...detection, profileVersion: '2' }], settings), 'PROFILE_VERSION_NOT_FOUND');
  });

  it('rejeita coleção de detecções com acessor ou proxy sem executar código', () => {
    const { resolver, first } = resolverFixture();
    const effect = vi.fn(() => { throw new Error('efeito inesperado'); });
    const accessor = Object.defineProperty([createDetection(first)], '0', { get: effect });
    const proxy = new Proxy([createDetection(first)], { get: effect, getOwnPropertyDescriptor: effect });

    expectRegistryError(() => resolver.resolveAutomatic(accessor, settings), 'INVALID_DETECTION');
    expectRegistryError(() => resolver.resolveAutomatic(proxy, settings), 'INVALID_DETECTION');
    expect(effect).not.toHaveBeenCalled();
  });

  it('rejeita múltiplas detecções do mesmo perfil e versão', () => {
    const { resolver, first } = resolverFixture();
    const detection = createDetection(first);
    expectRegistryError(
      () => resolver.resolveAutomatic([detection, { ...detection, status: 'NO_MATCH' }], settings),
      'DUPLICATE_DETECTION',
    );
  });

  it('rejeita versões ambíguas mesmo quando a detecção identifica uma delas', () => {
    const { resolver, first, extractors } = resolverFixture();
    extractors.register(createExtractor(first.extractorId, '2'));
    expectRegistryError(
      () => resolver.resolveAutomatic([createDetection(first)], settings),
      'AMBIGUOUS_EXTRACTOR_VERSION',
    );
  });

  it('rejeita opções automáticas conflitantes, inválidas ou com getters', () => {
    const { resolver, first } = resolverFixture();
    const detections = [createDetection(first)];
    const conflicting = { ...settings, selectionMode: 'MANUAL' };
    const getter = vi.fn(() => { throw new Error('getter executado'); });
    const accessor = Object.defineProperty({ ...settings }, 'maxQuestions', { get: getter });

    expectRegistryError(() => resolver.resolveAutomatic(detections, conflicting), 'INVALID_EXTRACTION_OPTIONS');
    expectRegistryError(() => resolver.resolveAutomatic(detections, { ...settings, timeoutMs: 0 }), 'INVALID_EXTRACTION_OPTIONS');
    expectRegistryError(() => resolver.resolveAutomatic(detections, accessor), 'INVALID_EXTRACTION_OPTIONS');
    expect(getter).not.toHaveBeenCalled();
  });
});
