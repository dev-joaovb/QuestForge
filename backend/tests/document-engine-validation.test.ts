// @vitest-environment node

import { describe, it, expect, vi } from 'vitest';

import {
  DOCUMENT_VALIDATION_LIMITS as LIMITS,
  validateDocumentProfile,
  validateDocumentLayout,
  validateDocumentDetectionResult,
  validateDocumentExtractionOptions,
  validateDocumentExtractionResult,
} from '../src/document-engine/validators/index.ts';

import type {
  DocumentValidationResult,
  DocumentValidationCode,
} from '../src/document-engine/validators/index.ts';

import {
  validateDocumentPreflight,
} from '../src/document-engine/validators/document-validation.service.ts';

import type {
  BoundingBox,
  DocumentPageGeometry,
  DocumentRegionReference,
  DocumentProfile,
  DocumentTextBlock,
  DocumentRegion,
  DocumentPage,
  DocumentLayout,
  DocumentVisualAsset,
  DocumentContentFragment,
  DocumentAlternativeDraft,
  DocumentQuestionDraft,
  DocumentAnswerKeyEntryDraft,
  DocumentAnswerKeyDraft,
  DocumentDetectionResult,
  DocumentMetadataDraft,
  DocumentExtractionOptions,
  DocumentExtractionResult,
} from '../src/document-engine/contracts/index.ts';

const checksum = 'a'.repeat(64);

const box = {
  x: 0.1,
  y: 0.2,
  width: 0.3,
  height: 0.2,
} satisfies BoundingBox;

const geometry = {
  originalDimensions: {
    width: 600,
    height: 800,
    unit: 'PDF_POINT',
  },
  orientedDimensions: {
    width: 600,
    height: 800,
    unit: 'PDF_POINT',
  },
  rotation: 0,
  sourceToNormalizedTransform: [
    1 / 600,
    0,
    0,
    -1 / 800,
    0,
    1,
  ],
} satisfies DocumentPageGeometry;

const source = {
  sourceDocumentId: 'document-1',
  pageNumber: 1,
  regionId: 'region-1',
  boundingBox: box,
} satisfies DocumentRegionReference;

const profile = {
  id: 'enem',
  name: 'ENEM',
  version: '1.0.0',
  description: null,
  kind: 'SPECIALIZED',
  status: 'ACTIVE',
  extractorId: 'enem-extractor',
  capabilities: {
    supportedQuestionTypes: ['MULTIPLE_CHOICE'],
    supportsSharedContexts: true,
    supportsVisualContent: true,
    supportsCrossPageQuestions: true,
    supportsOfficialAnswerKeys: true,
    supportsRepeatedQuestionNumbers: true,
  },
} satisfies DocumentProfile;

const block = {
  id: 'block-1',
  pageNumber: 1,
  boundingBox: box,
  text: 'Texto documental sintetico.',
  source: 'PDF_TEXT',
  readingOrder: 0,
  columnIndex: 0,
  confidence: null,
} satisfies DocumentTextBlock;

const region = {
  id: 'region-1',
  pageNumber: 1,
  type: 'QUESTION_STATEMENT',
  boundingBox: box,
  readingOrder: 0,
  columnIndex: 0,
  textBlockIds: ['block-1'],
  visualAssetIds: ['asset-1'],
} satisfies DocumentRegion;

const page = {
  pageNumber: 1,
  geometry,
  classification: 'DIGITAL',
  requiresOcr: false,
  columnCount: 1,
  textBlocks: [block],
  regions: [region],
} satisfies DocumentPage;

const layout = {
  sourceDocumentId: 'document-1',
  checksumSha256: checksum,
  pageCount: 1,
  classification: 'DIGITAL',
  pages: [page],
} satisfies DocumentLayout;

const asset = {
  id: 'asset-1',
  source,
  type: 'IMAGE',
  extractionMethod: 'REGION_RENDER',
  mimeType: 'image/png',
  width: 300,
  height: 200,
  sizeBytes: 1024,
  checksumSha256: checksum,
  caption: null,
  textRepresentation: null,
} satisfies DocumentVisualAsset;

const textFragment = {
  kind: 'TEXT',
  position: 1,
  text: 'Enunciado sintetico.',
  sources: [source],
} satisfies DocumentContentFragment;

const visualFragment = {
  kind: 'VISUAL',
  position: 1,
  visualAssetId: 'asset-1',
  sources: [source],
} satisfies DocumentContentFragment;

const alternative = {
  id: 'alternative-1',
  letter: 'A',
  position: 1,
  text: null,
  content: [visualFragment],
  sources: [source],
} satisfies DocumentAlternativeDraft;

const question = {
  id: 'question-1',
  sourceDocumentId: 'document-1',
  identity: {
    originalNumber: 1,
    scope: null,
  },
  type: 'MULTIPLE_CHOICE',
  statement: 'Enunciado sintetico.',
  content: [textFragment],
  alternatives: [
    alternative,
    {
      ...alternative,
      id: 'alternative-2',
      letter: 'B',
      position: 2,
    },
  ],
  sharedContextIds: [],
  sources: [source],
  structureStatus: 'COMPLETE',
  status: 'DRAFT',
  requiresHumanReview: true,
  reviewWarnings: [],
} satisfies DocumentQuestionDraft;

const entry = {
  id: 'entry-1',
  questionIdentity: question.identity,
  status: 'IDENTIFIED',
  answer: {
    kind: 'MULTIPLE_CHOICE',
    letter: 'A',
  },
  previousAnswer: null,
  rawAnswerText: 'A',
  sources: [source],
  reviewWarnings: [],
} satisfies DocumentAnswerKeyEntryDraft;

const answerKey = {
  id: 'answer-key-1',
  sourceDocumentId: 'document-1',
  title: null,
  entries: [entry],
  sources: [source],
  requiresHumanReview: true,
  reviewWarnings: [],
} satisfies DocumentAnswerKeyDraft;

const detection = {
  profileId: profile.id,
  profileVersion: profile.version,
  extractorId: profile.extractorId,
  extractorVersion: '1.0.0',
  status: 'MATCH',
  confidence: 0.95,
  reasons: ['Formato estrutural identificado.'],
  sources: [source],
} satisfies DocumentDetectionResult;

const metadata = {
  title: null,
  institution: null,
  board: null,
  year: null,
  position: null,
  description: null,
  bookletColor: null,
  bookletNumber: null,
  examDay: null,
  sources: [],
} satisfies DocumentMetadataDraft;

const options = {
  profileId: profile.id,
  profileVersion: profile.version,
  selectionMode: 'AUTO',
  maxQuestions: 100,
  timeoutMs: 30_000,
} satisfies DocumentExtractionOptions;

const extraction = {
  sourceDocumentId: 'document-1',
  profileId: profile.id,
  profileVersion: profile.version,
  extractorId: profile.extractorId,
  extractorVersion: '1.0.0',
  outcome: 'COMPLETED',
  layout,
  metadata,
  questions: [question],
  answerKeys: [answerKey],
  sharedContexts: [],
  visualAssets: [asset],
  issues: [],
  requiresHumanReview: true,
  extractedAt: new Date('2026-01-01T00:00:00Z'),
} satisfies DocumentExtractionResult;

function expectFailure<T>(
  result: DocumentValidationResult<T>,
  code: DocumentValidationCode,
): void {
  expect(result.success).toBe(false);

  if (result.success) {
    throw new Error('A validacao deveria falhar.');
  }

  expect(result.errors).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        code,
        severity: 'ERROR',
      }),
    ]),
  );

  expect(result).not.toHaveProperty('data');
}

describe('Document Engine - servico de validacao', () => {
  it('SV-01: disponibiliza as cinco funcoes publicas', () => {
    expect(validateDocumentProfile(profile).success)
      .toBe(true);

    expect(validateDocumentLayout(layout).success)
      .toBe(true);

    expect(validateDocumentDetectionResult(
      detection,
      layout,
    ).success).toBe(true);

    const signal = new AbortController().signal;

    const validatedOptions =
      validateDocumentExtractionOptions({
        ...options,
        signal,
      });

    expect(validatedOptions.success).toBe(true);

    if (validatedOptions.success) {
      expect(validatedOptions.data.signal).toBe(signal);
    }

    const result = validateDocumentExtractionResult(
      extraction,
      {
        profile,
        options,
        expectedSourceDocumentId: extraction.sourceDocumentId,
        expectedExtractorId: extraction.extractorId,
        expectedExtractorVersion: extraction.extractorVersion,
      },
    );

    expect(result.success).toBe(true);

    if (result.success) {
      expect(result.data).toEqual(extraction);
      expect(result.warnings).toEqual([]);
    }
  });

  it('SV-02: rejeita estruturas invalidas sem expor valores', () => {
    const sensitive = 'SYNTHETIC_PRIVATE_VALUE';

    const result = validateDocumentProfile({
      ...profile,
      [sensitive]: sensitive,
    });

    expectFailure(result, 'UNKNOWN_PROPERTY');

    expect(JSON.stringify(result))
      .not.toContain(sensitive);

    expectFailure(
      validateDocumentExtractionOptions({
        ...options,
        maxQuestions: '100',
      }),
      'INVALID_STRUCTURE',
    );
  });

  it('SV-03: integra as verificacoes semanticas', () => {
    const result = validateDocumentLayout({
      ...layout,
      pageCount: 2,
    });

    expectFailure(result, 'INCONSISTENT_STATE');

    if (!result.success) {
      expect(result.errors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            category: 'SEMANTIC',
            path: ['pageCount'],
          }),
        ]),
      );
    }
  });

  it('SV-04: integra as verificacoes referenciais', () => {
    const result = validateDocumentExtractionResult({
      ...extraction,
      visualAssets: [],
    });

    expectFailure(result, 'INVALID_REFERENCE');

    if (!result.success) {
      expect(result.errors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            category: 'REFERENTIAL',
          }),
        ]),
      );
    }

    expectFailure(
      validateDocumentExtractionResult(
        extraction,
        {
          expectedExtractorVersion: '2.0.0',
        },
      ),
      'EXTRACTOR_MISMATCH',
    );
  });

  it('SV-05: preserva dados recuperaveis e avisos', () => {
    const input = {
      ...extraction,
      questions: [{
        ...question,
        identity: {
          originalNumber: null,
          scope: null,
        },
        structureStatus: 'INCOMPLETE',
        status: 'NEEDS_REVIEW',
        alternatives: [],
      }],
    };

    const result =
      validateDocumentExtractionResult(input);

    expect(result.success).toBe(true);

    if (result.success) {
      expect(result.data).toEqual(input);

      expect(result.warnings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: 'MISSING_QUESTION_NUMBER',
            severity: 'WARNING',
          }),
          expect.objectContaining({
            code: 'INCOMPLETE_QUESTION',
            severity: 'WARNING',
          }),
        ]),
      );
    }

    const detected =
      validateDocumentDetectionResult(detection);

    expect(detected.success).toBe(true);

    if (detected.success) {
      expect(detected.warnings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: 'UNVERIFIED_EXTERNAL_REFERENCE',
          }),
        ]),
      );
    }
  });

  it('SV-06: nao modifica os dados recebidos', () => {
    const input = structuredClone(extraction);
    const original = structuredClone(input);

    Object.freeze(input);
    Object.freeze(input.questions);
    Object.freeze(input.layout);
    Object.freeze(input.layout.pages);

    const result =
      validateDocumentExtractionResult(input);

    expect(result.success).toBe(true);
    expect(input).toEqual(original);

    if (result.success) {
      expect(result.data).toEqual(original);
      expect(result.data).not.toBe(input);
    }
  });

  it('SV-07: rejeita referencias circulares', () => {
    const input: Record<string, unknown> = {
      ...profile,
    };

    input.circular = input;

    expectFailure(
      validateDocumentProfile(input),
      'INVALID_STRUCTURE',
    );
  });

  it('SV-08: rejeita getters sem executa-los', () => {
    const getter = vi.fn(() => {
      throw new Error('Getter nao deveria executar.');
    });

    const input = {
      ...profile,
    };

    Object.defineProperty(input, 'name', {
      get: getter,
      enumerable: true,
      configurable: true,
    });

    expectFailure(
      validateDocumentProfile(input),
      'INVALID_STRUCTURE',
    );

    expect(getter).not.toHaveBeenCalled();
  });

  it('SV-09: rejeita Proxy sem executar traps', () => {
    const trap = vi.fn(() => {
      throw new Error('Trap nao deveria executar.');
    });

    const input = new Proxy(profile, {
      get: trap,
      ownKeys: trap,
      getPrototypeOf: trap,
      getOwnPropertyDescriptor: trap,
    });

    expectFailure(
      validateDocumentProfile(input),
      'INVALID_STRUCTURE',
    );

    expect(trap).not.toHaveBeenCalled();
  });

  it('SV-10: rejeita estruturas nao permitidas', () => {
    const sparse = new Array(3);

    const forbidden = JSON.parse(
      '{"__proto__":{"polluted":true}}',
    );

    const hidden = Object.defineProperty(
      { ...profile },
      'hidden',
      {
        value: 'hidden',
        enumerable: false,
      },
    );

    for (const input of [
      { ...profile, extra: sparse },
      { ...profile, extra: new Map() },
      { ...profile, extra: new Uint8Array(1) },
      { ...profile, extra: () => true },
      { ...profile, extra: Symbol('invalid') },
      { ...profile, extra: BigInt(1) },
      { ...profile, extra: forbidden },
      hidden,
    ]) {
      expectFailure(
        validateDocumentProfile(input),
        'INVALID_STRUCTURE',
      );
    }

    expect(Object.prototype)
      .not.toHaveProperty('polluted');
  });

  it('SV-11: aplica o limite de profundidade', () => {
    let nested: unknown = 'value';

    for (
      let index = 0;
      index <= LIMITS.MAX_NESTING_DEPTH;
      index++
    ) {
      nested = { child: nested };
    }

    expectFailure(
      validateDocumentProfile({
        ...profile,
        extra: nested,
      }),
      'LIMIT_EXCEEDED',
    );
  });

  it('SV-12: aplica o limite agregado de nos', () => {
    const oversized = new Array(
      LIMITS.MAX_AGGREGATE_NODES + 1,
    ).fill(null);

    expectFailure(
      validateDocumentProfile({
        ...profile,
        extra: oversized,
      }),
      'LIMIT_EXCEEDED',
    );
  });

  it('SV-13: aplica limites individuais e agregados de texto', () => {
    expectFailure(
      validateDocumentProfile({
        ...profile,
        description: 'a'.repeat(
          LIMITS.MAX_TEXT_LENGTH + 1,
        ),
      }),
      'LIMIT_EXCEEDED',
    );

    const text = 'a'.repeat(
      LIMITS.MAX_TEXT_LENGTH,
    );

    const count = Math.floor(
      LIMITS.MAX_AGGREGATE_TEXT_CHARS /
      LIMITS.MAX_TEXT_LENGTH,
    ) + 1;

    expectFailure(
      validateDocumentProfile({
        ...profile,
        extra: Array.from(
          { length: count },
          () => text,
        ),
      }),
      'LIMIT_EXCEEDED',
    );
  });

  it('SV-14: aplica o limite agregado de respostas', () => {
    const firstCount = Math.floor(
      LIMITS.MAX_ANSWER_KEY_ITEMS / 2,
    );

    const secondCount =
      LIMITS.MAX_ANSWER_KEY_ITEMS - firstCount + 1;

    const createEntries = (
      count: number,
      offset: number,
    ): DocumentAnswerKeyEntryDraft[] =>
      Array.from(
        { length: count },
        (_, index) => ({
          ...entry,
          id: `entry-${offset + index + 1}`,
          questionIdentity: {
            originalNumber: offset + index + 1,
            scope: null,
          },
          sources: [],
        }),
      );

    const first = {
      ...answerKey,
      entries: createEntries(firstCount, 0),
    };

    const second = {
      ...answerKey,
      id: 'answer-key-2',
      entries: createEntries(
        secondCount,
        firstCount,
      ),
    };

    const valid = validateDocumentExtractionResult({
      ...extraction,
      answerKeys: [
        first,
        {
          ...second,
          entries: second.entries.slice(0, -1),
        },
      ],
    });

    expect(valid.success).toBe(true);

    expectFailure(
      validateDocumentExtractionResult({
        ...extraction,
        answerKeys: [first, second],
      }),
      'LIMIT_EXCEEDED',
    );
  });

  it('SV-15: limita diagnosticos e prioriza erros', () => {
    const questions: DocumentQuestionDraft[] =
      Array.from(
        { length: LIMITS.MAX_QUESTIONS },
        (_, index) => ({
          ...question,
          id: `question-${index + 1}`,
          identity: {
            originalNumber: null,
            scope: null,
          },
          structureStatus: 'INCOMPLETE',
          status: 'NEEDS_REVIEW',
          alternatives: [],
          content: [],
          sources: [],
          sharedContextIds:
            index === LIMITS.MAX_QUESTIONS - 1
              ? ['missing-context']
              : [],
        }),
      );

    const result =
      validateDocumentExtractionResult({
        ...extraction,
        questions,
      });

    expectFailure(result, 'INVALID_REFERENCE');

    if (!result.success) {
      expect(
        result.errors.length +
        result.warnings.length,
      ).toBeLessThanOrEqual(
        LIMITS.MAX_VALIDATION_DIAGNOSTICS,
      );

      expect(
        result.warnings.filter(
          issue =>
            issue.code === 'DIAGNOSTICS_TRUNCATED',
        ),
      ).toHaveLength(1);
    }

    const structural =
      validateDocumentExtractionResult({
        ...extraction,
        questions: Array.from(
          { length: LIMITS.MAX_QUESTIONS },
          () => ({}),
        ),
      });

    expectFailure(
      structural,
      'INVALID_STRUCTURE',
    );

    if (!structural.success) {
      expect(
        structural.errors.length +
        structural.warnings.length,
      ).toBeLessThanOrEqual(
        LIMITS.MAX_VALIDATION_DIAGNOSTICS,
      );

      expect(
        structural.warnings.filter(
          issue =>
            issue.code === 'DIAGNOSTICS_TRUNCATED',
        ),
      ).toHaveLength(1);
    }
  });

  it('preserva a identidade de uma data valida', () => {
    const result = validateDocumentExtractionResult(extraction);
    expect(result).toMatchObject({ success: true });
    if (result.success) {
      expect(result.data.extractedAt).toBe(extraction.extractedAt);
    }
  });

  it.each([
    ['invalida', new Date(NaN)],
    ['forjada', Object.create(Date.prototype)],
    ['com propriedade extra', Object.assign(new Date(), { extra: true })],
    ['com metodo sobrescrito', Object.assign(new Date(), { getTime: () => 0 })],
  ])('rejeita data %s no preflight', (_label, extractedAt) => {
    const input = { ...extraction, extractedAt };
    expect(validateDocumentPreflight(input)).toMatchObject({
      success: false,
      issue: { code: 'INVALID_STRUCTURE', path: ['<property>'] },
    });
    expectFailure(validateDocumentExtractionResult(input), 'INVALID_STRUCTURE');
  });

  it('rejeita data com getter adulterado sem executa-lo', () => {
    const getter = vi.fn(() => { throw new Error('getter executado'); });
    const extractedAt = Object.defineProperty(new Date(), 'getTime', { get: getter });
    expectFailure(
      validateDocumentExtractionResult({ ...extraction, extractedAt }),
      'INVALID_STRUCTURE',
    );
    expect(getter).not.toHaveBeenCalled();
  });

  it.each([
    ['ativo', () => new AbortController().signal, false],
    ['abortado', () => AbortSignal.abort('cancelado'), true],
    ['composto', () => AbortSignal.any([new AbortController().signal]), false],
    ['com timeout', () => AbortSignal.timeout(60_000), false],
  ] as const)('preserva estado e identidade de sinal %s', (_label, create, aborted) => {
    const signal = create();
    const reason = signal.reason;
    const callback = vi.fn();
    signal.addEventListener('abort', callback);
    try {
      const result = validateDocumentExtractionOptions({ ...options, signal });
      expect(result).toMatchObject({ success: true });
      if (result.success) {
        expect(result.data.signal).toBe(signal);
      }
      expect(signal.aborted).toBe(aborted);
      expect(signal.reason).toBe(reason);
      expect(callback).not.toHaveBeenCalled();
    } finally {
      signal.removeEventListener('abort', callback);
    }
  });

  it.each([
    ['forjado', () => Object.create(AbortSignal.prototype)],
    ['com propriedade extra', () => Object.assign(new AbortController().signal, { extra: true })],
  ])('rejeita sinal %s', (_label, create) => {
    expectFailure(
      validateDocumentExtractionOptions({ ...options, signal: create() }),
      'INVALID_STRUCTURE',
    );
  });

  it.each(['aborted', Symbol('accessor')])(
    'rejeita sinal com propriedade acessora %s sem executar o getter',
    (key) => {
      const getter = vi.fn(() => { throw new Error('getter executado'); });
      const signal = Object.defineProperty(new AbortController().signal, key, { get: getter });
      expectFailure(validateDocumentExtractionOptions({ ...options, signal }), 'INVALID_STRUCTURE');
      expect(getter).not.toHaveBeenCalled();
    },
  );

  it('rejeita proxy de sinal sem executar traps', () => {
    const trap = vi.fn(() => { throw new Error('trap executado'); });
    const signal = new Proxy(new AbortController().signal, {
      get: trap,
      getPrototypeOf: trap,
      ownKeys: trap,
    });
    expectFailure(validateDocumentExtractionOptions({ ...options, signal }), 'INVALID_STRUCTURE');
    expect(trap).not.toHaveBeenCalled();
  });

  it('documenta a limitacao da sondagem nativa com descritores copiados', () => {
    const original = new AbortController().signal;
    const forged = Object.create(
      AbortSignal.prototype,
      Object.getOwnPropertyDescriptors(original),
    );
    const result = validateDocumentExtractionOptions({ ...options, signal: forged });
    expect(result).toMatchObject({ success: true });
    if (result.success) {
      expect(result.data.signal).toBe(forged);
    }
  });

  it('limita a colecao sobredimensionada antes dos diagnosticos dos itens', () => {
    const input = {
      ...extraction,
      questions: Array.from({ length: LIMITS.MAX_QUESTIONS + 1 }, () => ({})),
    };
    expect(validateDocumentPreflight(input).success).toBe(true);
    expect(validateDocumentExtractionResult(input)).toMatchObject({
      success: false,
      errors: [{ code: 'LIMIT_EXCEEDED', path: ['<property>'] }],
      warnings: [],
    });
  });
});
