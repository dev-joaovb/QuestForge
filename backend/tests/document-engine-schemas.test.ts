// @vitest-environment node

import { describe, it, expect } from 'vitest';

import {
  DOCUMENT_VALIDATION_LIMITS as LIMITS,
} from '../src/document-engine/validators/document-validation-limits.ts';

import {
  documentIdentifierSchema,
  documentVersionSchema,
  documentTextSchema,
  documentNonEmptyTextSchema,
  documentNullableTextSchema,
  documentFiniteNumberSchema,
  documentPositiveIntegerSchema,
  documentConfidenceSchema,
  documentChecksumSha256Schema,
  documentHumanReviewSchema,
} from '../src/document-engine/validators/document-primitives.schema.ts';

import {
  boundingBoxSchema,
  documentRotationSchema,
  documentDimensionsSchema,
  documentAffineTransformSchema,
  documentPageGeometrySchema,
  documentRegionReferenceSchema,
} from '../src/document-engine/validators/document-geometry.schema.ts';

import {
  documentProfileSchema,
  documentProfileCapabilitiesSchema,
} from '../src/document-engine/validators/document-profile.schema.ts';

import {
  documentTextBlockSchema,
  documentRegionSchema,
  documentPageSchema,
  documentLayoutSchema,
} from '../src/document-engine/validators/document-layout.schema.ts';

import {
  documentVisualAssetSchema,
  documentContentFragmentSchema,
  documentContentFragmentsSchema,
} from '../src/document-engine/validators/document-content.schema.ts';

import {
  documentQuestionIdentitySchema,
  documentAlternativeDraftSchema,
  documentQuestionDraftSchema,
} from '../src/document-engine/validators/document-question.schema.ts';

import {
  documentAnswerValueSchema,
  documentAnswerKeyEntryDraftSchema,
  documentAnswerKeyDraftSchema,
} from '../src/document-engine/validators/document-answer-key.schema.ts';

import {
  documentDetectionResultSchema,
  documentMetadataDraftSchema,
  documentExtractionOptionsSchema,
  documentExtractionResultSchema,
} from '../src/document-engine/validators/document-extraction.schema.ts';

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

describe('Document Engine - schemas primitivos', () => {
  it('SZ-01: preserva identificadores validos sem normalizacao', () => {
    expect(documentIdentifierSchema.parse(' id-1 '))
      .toBe(' id-1 ');
  });

  it('SZ-02: rejeita identificadores vazios ou excessivos', () => {
    for (const value of [
      '',
      '   ',
      'a'.repeat(LIMITS.MAX_IDENTIFIER_LENGTH + 1),
    ]) {
      expect(documentIdentifierSchema.safeParse(value).success)
        .toBe(false);
    }
  });

  it('SZ-03: respeita o limite de versao', () => {
    expect(documentVersionSchema.safeParse('1.0.0').success)
      .toBe(true);

    expect(documentVersionSchema.safeParse(
      'a'.repeat(LIMITS.MAX_VERSION_LENGTH + 1),
    ).success).toBe(false);
  });

  it('SZ-04: respeita o limite individual de texto', () => {
    expect(documentTextSchema.safeParse(
      'a'.repeat(LIMITS.MAX_TEXT_LENGTH),
    ).success).toBe(true);

    expect(documentTextSchema.safeParse(
      'a'.repeat(LIMITS.MAX_TEXT_LENGTH + 1),
    ).success).toBe(false);
  });

  it('SZ-05: rejeita texto obrigatorio vazio', () => {
    expect(documentNonEmptyTextSchema.safeParse('   ').success)
      .toBe(false);

    expect(documentNonEmptyTextSchema.safeParse('texto').success)
      .toBe(true);
  });

  it('SZ-06: preserva valores nulos sem aceitar undefined', () => {
    expect(documentNullableTextSchema.parse(null)).toBeNull();

    expect(documentNullableTextSchema.safeParse(undefined).success)
      .toBe(false);
  });

  it('SZ-07: rejeita numeros nao finitos e coercao', () => {
    for (const value of [NaN, Infinity, -Infinity, '10']) {
      expect(documentFiniteNumberSchema.safeParse(value).success)
        .toBe(false);
    }
  });

  it('SZ-08: exige inteiros positivos', () => {
    expect(documentPositiveIntegerSchema.safeParse(1).success)
      .toBe(true);

    for (const value of [0, -1, 1.5, '1']) {
      expect(documentPositiveIntegerSchema.safeParse(value).success)
        .toBe(false);
    }
  });

  it('SZ-09: valida os limites da confianca', () => {
    for (const value of [null, 0, 0.5, 1]) {
      expect(documentConfidenceSchema.safeParse(value).success)
        .toBe(true);
    }

    for (const value of [-0.1, 1.1, '0.5']) {
      expect(documentConfidenceSchema.safeParse(value).success)
        .toBe(false);
    }
  });

  it('SZ-10: exige checksum SHA256 e revisao humana literal', () => {
    expect(documentChecksumSha256Schema.safeParse(checksum).success)
      .toBe(true);

    for (const value of ['abc', 'g'.repeat(64), 'a'.repeat(65)]) {
      expect(documentChecksumSha256Schema.safeParse(value).success)
        .toBe(false);
    }

    expect(documentHumanReviewSchema.safeParse(true).success)
      .toBe(true);

    expect(documentHumanReviewSchema.safeParse(false).success)
      .toBe(false);
  });
});

describe('Document Engine - geometria', () => {
  it('SZ-11: aceita coordenadas normalizadas validas', () => {
    expect(boundingBoxSchema.parse(box)).toEqual(box);
  });

  it('SZ-12: rejeita coordenadas e extensoes invalidas', () => {
    for (const value of [
      { ...box, x: -0.1 },
      { ...box, y: 1.1 },
      { ...box, width: 0 },
      { ...box, height: -0.1 },
      { ...box, x: NaN },
    ]) {
      expect(boundingBoxSchema.safeParse(value).success)
        .toBe(false);
    }
  });

  it('SZ-13: rejeita caixas que ultrapassam a pagina', () => {
    expect(boundingBoxSchema.safeParse({
      ...box,
      x: 0.9,
      width: 0.2,
    }).success).toBe(false);

    expect(boundingBoxSchema.safeParse({
      ...box,
      y: 0.9,
      height: 0.2,
    }).success).toBe(false);
  });

  it('SZ-14: respeita a tolerancia geometrica', () => {
    expect(boundingBoxSchema.safeParse({
      x: 0.5,
      y: 0,
      width: 0.5 + LIMITS.GEOMETRY_EPSILON / 2,
      height: 1,
    }).success).toBe(true);
  });

  it('SZ-15: aceita somente rotacoes previstas', () => {
    for (const value of [0, 90, 180, 270]) {
      expect(documentRotationSchema.safeParse(value).success)
        .toBe(true);
    }

    for (const value of [45, 360, -90, '90']) {
      expect(documentRotationSchema.safeParse(value).success)
        .toBe(false);
    }
  });

  it('SZ-16: valida dimensoes positivas e unidades', () => {
    expect(documentDimensionsSchema.safeParse(
      geometry.originalDimensions,
    ).success).toBe(true);

    for (const value of [
      { width: 0, height: 800, unit: 'PDF_POINT' },
      { width: 600, height: -1, unit: 'PIXEL' },
      { width: 600, height: 800, unit: 'CM' },
    ]) {
      expect(documentDimensionsSchema.safeParse(value).success)
        .toBe(false);
    }
  });

  it('SZ-17: rejeita transformacoes afins degeneradas', () => {
    expect(documentAffineTransformSchema.safeParse(
      geometry.sourceToNormalizedTransform,
    ).success).toBe(true);

    for (const value of [
      [0, 0, 0, 0, 0, 0],
      [1, 2, 2, 4, 0, 0],
      [1, 0, 0, 1, 0],
      [1, 0, 0, Infinity, 0, 0],
    ]) {
      expect(documentAffineTransformSchema.safeParse(value).success)
        .toBe(false);
    }
  });

  it('SZ-18: valida rotacao, dimensoes e referencias', () => {
    const rotated = {
      ...geometry,
      rotation: 90,
      orientedDimensions: {
        width: 800,
        height: 600,
        unit: 'PDF_POINT',
      },
      sourceToNormalizedTransform: [
        0,
        1 / 600,
        1 / 800,
        0,
        0,
        0,
      ],
    };

    expect(documentPageGeometrySchema.safeParse(rotated).success)
      .toBe(true);

    expect(documentPageGeometrySchema.safeParse({
      ...geometry,
      rotation: 90,
    }).success).toBe(false);

    expect(documentPageGeometrySchema.safeParse({
      ...geometry,
      orientedDimensions: {
        ...geometry.orientedDimensions,
        unit: 'PIXEL',
      },
    }).success).toBe(false);

    expect(documentRegionReferenceSchema.safeParse(source).success)
      .toBe(true);

    expect(documentRegionReferenceSchema.safeParse({
      ...source,
      pageNumber: 0,
    }).success).toBe(false);
  });
});

describe('Document Engine - perfis', () => {
  it('SZ-19: aceita perfil documental valido', () => {
    expect(documentProfileSchema.parse(profile)).toEqual(profile);
  });

  it('SZ-20: rejeita propriedades desconhecidas', () => {
    expect(documentProfileSchema.safeParse({
      ...profile,
      modelName: 'modelo-invalido',
    }).success).toBe(false);
  });

  it('SZ-21: rejeita tipos desconhecidos nas capacidades', () => {
    expect(documentProfileCapabilitiesSchema.safeParse({
      ...profile.capabilities,
      supportedQuestionTypes: ['UNKNOWN'],
    }).success).toBe(false);
  });

  it('SZ-22: rejeita capacidades duplicadas e coercao', () => {
    expect(documentProfileCapabilitiesSchema.safeParse({
      ...profile.capabilities,
      supportedQuestionTypes: [
        'MULTIPLE_CHOICE',
        'MULTIPLE_CHOICE',
      ],
    }).success).toBe(false);

    expect(documentProfileCapabilitiesSchema.safeParse({
      ...profile.capabilities,
      supportsVisualContent: 'true',
    }).success).toBe(false);
  });
});

describe('Document Engine - layout', () => {
  it('SZ-23: aceita layout documental valido', () => {
    expect(documentLayoutSchema.parse(layout)).toEqual(layout);
  });

  it('SZ-24: valida blocos textuais e ordens de leitura', () => {
    expect(documentTextBlockSchema.safeParse(block).success)
      .toBe(true);

    expect(documentTextBlockSchema.safeParse({
      ...block,
      readingOrder: -1,
    }).success).toBe(false);

    expect(documentTextBlockSchema.safeParse({
      ...block,
      source: 'AI',
    }).success).toBe(false);
  });

  it('SZ-25: valida regioes e indices de coluna', () => {
    expect(documentRegionSchema.safeParse(region).success)
      .toBe(true);

    expect(documentRegionSchema.safeParse({
      ...region,
      columnIndex: -1,
    }).success).toBe(false);

    expect(documentRegionSchema.safeParse({
      ...region,
      type: 'INVALID_REGION',
    }).success).toBe(false);
  });

  it('SZ-26: respeita limites de paginas e blocos', () => {
    expect(documentLayoutSchema.safeParse({
      ...layout,
      pages: [],
    }).success).toBe(false);

    expect(documentLayoutSchema.safeParse({
      ...layout,
      pageCount: LIMITS.MAX_PAGES + 1,
    }).success).toBe(false);

    expect(documentPageSchema.safeParse({
      ...page,
      textBlocks: Array.from(
        { length: LIMITS.MAX_TEXT_BLOCKS_PER_PAGE + 1 },
        () => block,
      ),
    }).success).toBe(false);
  });
});

describe('Document Engine - conteudo', () => {
  it('SZ-27: aceita descritores visuais validos', () => {
    expect(documentVisualAssetSchema.parse(asset)).toEqual(asset);
  });

  it('SZ-28: rejeita campos internos e assets invalidos', () => {
    for (const value of [
      { ...asset, objectKey: 'private/object' },
      { ...asset, buffer: new Uint8Array(1) },
      { ...asset, mimeType: 'image/svg+xml' },
      { ...asset, sizeBytes: 0 },
      { ...asset, width: -1 },
    ]) {
      expect(documentVisualAssetSchema.safeParse(value).success)
        .toBe(false);
    }
  });

  it('SZ-29: distingue fragmentos textuais e visuais', () => {
    expect(documentContentFragmentSchema.parse(textFragment))
      .toEqual(textFragment);

    expect(documentContentFragmentSchema.parse(visualFragment))
      .toEqual(visualFragment);

    expect(documentContentFragmentSchema.safeParse({
      ...textFragment,
      visualAssetId: 'asset-1',
    }).success).toBe(false);

    expect(documentContentFragmentSchema.safeParse({
      ...visualFragment,
      text: 'campo indevido',
    }).success).toBe(false);
  });

  it('SZ-30: limita fragmentos e exige posicoes positivas', () => {
    expect(documentContentFragmentsSchema.safeParse(
      Array.from(
        { length: LIMITS.MAX_FRAGMENTS_PER_ENTITY + 1 },
        () => textFragment,
      ),
    ).success).toBe(false);

    expect(documentContentFragmentSchema.safeParse({
      ...textFragment,
      position: 0,
    }).success).toBe(false);
  });
});

describe('Document Engine - questoes', () => {
  it('SZ-31: preserva identidades contextuais e numeros nulos', () => {
    const identity = {
      originalNumber: null,
      scope: 'ENGLISH',
    };

    expect(documentQuestionIdentitySchema.parse(identity))
      .toEqual(identity);

    expect(documentQuestionIdentitySchema.safeParse({
      originalNumber: '1',
      scope: null,
    }).success).toBe(false);
  });

  it('SZ-32: aceita alternativas exclusivamente visuais', () => {
    expect(documentAlternativeDraftSchema.parse(alternative))
      .toEqual(alternative);

    expect(documentAlternativeDraftSchema.safeParse({
      ...alternative,
      letter: ' ',
    }).success).toBe(false);
  });

  it('SZ-33: valida questoes e rejeita respostas incorporadas', () => {
    expect(documentQuestionDraftSchema.parse(question))
      .toEqual(question);

    expect(documentQuestionDraftSchema.safeParse({
      ...question,
      correctAnswer: 'A',
    }).success).toBe(false);

    expect(documentQuestionDraftSchema.safeParse({
      ...question,
      requiresHumanReview: false,
    }).success).toBe(false);

    expect(documentQuestionDraftSchema.safeParse({
      ...question,
      alternatives: Array.from(
        { length: LIMITS.MAX_ALTERNATIVES_PER_QUESTION + 1 },
        () => alternative,
      ),
    }).success).toBe(false);
  });
});

describe('Document Engine - gabaritos', () => {
  it('SZ-34: aceita os cinco tipos de resposta', () => {
    const answers = [
      { kind: 'MULTIPLE_CHOICE', letter: 'A' },
      { kind: 'TRUE_FALSE', value: false },
      { kind: 'NUMERIC', value: '12,5' },
      { kind: 'MULTIPLE_SELECT', letters: ['A', 'C'] },
      { kind: 'DISCURSIVE', expectedResponse: 'Resposta' },
    ];

    for (const answer of answers) {
      expect(documentAnswerValueSchema.parse(answer))
        .toEqual(answer);
    }
  });

  it('SZ-35: rejeita respostas invalidas e duplicadas', () => {
    for (const answer of [
      { kind: 'UNKNOWN' },
      { kind: 'TRUE_FALSE', value: 'false' },
      { kind: 'NUMERIC', value: 12.5 },
      { kind: 'MULTIPLE_SELECT', letters: [] },
      { kind: 'MULTIPLE_SELECT', letters: ['A', 'A'] },
      { kind: 'DISCURSIVE', expectedResponse: '' },
    ]) {
      expect(documentAnswerValueSchema.safeParse(answer).success)
        .toBe(false);
    }
  });

  it('SZ-36: valida gabaritos e preserva respostas anteriores', () => {
    expect(documentAnswerKeyDraftSchema.parse(answerKey))
      .toEqual(answerKey);

    const annulled = {
      ...entry,
      status: 'ANNULLED',
      answer: null,
      previousAnswer: entry.answer,
    };

    expect(documentAnswerKeyEntryDraftSchema.parse(annulled))
      .toEqual(annulled);

    expect(documentAnswerKeyDraftSchema.safeParse({
      ...answerKey,
      entries: Array.from(
        { length: LIMITS.MAX_ANSWER_KEY_ITEMS + 1 },
        () => entry,
      ),
    }).success).toBe(false);
  });
});

describe('Document Engine - extracao', () => {
  it('SZ-37: valida deteccao e rejeita estados desconhecidos', () => {
    expect(documentDetectionResultSchema.parse(detection))
      .toEqual(detection);

    expect(documentDetectionResultSchema.safeParse({
      ...detection,
      status: 'CONFIRMED',
    }).success).toBe(false);
  });

  it('SZ-38: preserva metadados opcionais desconhecidos', () => {
    expect(documentMetadataDraftSchema.parse(metadata))
      .toEqual(metadata);

    expect(documentMetadataDraftSchema.safeParse({
      ...metadata,
      year: '2024',
    }).success).toBe(false);
  });

  it('SZ-39: valida limites operacionais e cancelamento', () => {
    const signal = new AbortController().signal;

    const parsed = documentExtractionOptionsSchema.parse({
      ...options,
      signal,
    });

    expect(parsed.signal).toBe(signal);

    for (const value of [
      { ...options, maxQuestions: 0 },
      { ...options, maxQuestions: LIMITS.MAX_QUESTIONS + 1 },
      { ...options, timeoutMs: 0 },
      { ...options, timeoutMs: LIMITS.MAX_TIMEOUT_MS + 1 },
      { ...options, signal: {} },
    ]) {
      expect(documentExtractionOptionsSchema.safeParse(value).success)
        .toBe(false);
    }
  });

  it('SZ-40: valida resultados completos e datas nativas', () => {
    expect(documentExtractionResultSchema.parse(extraction))
      .toEqual(extraction);

    for (const outcome of [
      'COMPLETED',
      'PARTIAL',
      'FAILED',
      'CANCELLED',
    ]) {
      expect(documentExtractionResultSchema.safeParse({
        ...extraction,
        outcome,
      }).success).toBe(true);
    }

    for (const value of [
      { ...extraction, extractedAt: '2026-01-01' },
      { ...extraction, extractedAt: new Date(NaN) },
      { ...extraction, requiresHumanReview: false },
      { ...extraction, providerName: 'ollama' },
    ]) {
      expect(documentExtractionResultSchema.safeParse(value).success)
        .toBe(false);
    }
  });
});
