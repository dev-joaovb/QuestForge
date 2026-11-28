// @vitest-environment node

import { describe, it, expect } from 'vitest';

import {
  validateDocumentLayoutSemantics,
  validateDocumentExtractionSemantics,
  validateDocumentLayoutReferences,
  validateDocumentDetectionReferences,
  validateDocumentExtractionReferences,
} from '../src/document-engine/validators/document-integrity.validator.ts';

import {
  DOCUMENT_VALIDATION_LIMITS as LIMITS,
} from '../src/document-engine/validators/document-validation-limits.ts';

import type {
  DocumentValidationIssue,
  DocumentValidationCode,
  DocumentValidationSeverity,
} from '../src/document-engine/validators/document-validation.types.ts';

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

function expectIssue(
  issues: readonly DocumentValidationIssue[],
  code: DocumentValidationCode,
  severity: DocumentValidationSeverity,
  path: readonly (string | number)[],
): void {
  expect(issues).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        code,
        severity,
        path,
      }),
    ]),
  );
}

function expectNoErrors(
  issues: readonly DocumentValidationIssue[],
): void {
  expect(
    issues.filter(issue => issue.severity === 'ERROR'),
  ).toEqual([]);
}

describe('Document Engine - integridade semantica', () => {
  it('IN-01: aceita layout semanticamente valido', () => {
    expect(validateDocumentLayoutSemantics(layout))
      .toEqual([]);
  });

  it('IN-02: rejeita quantidade inconsistente de paginas', () => {
    const issues = validateDocumentLayoutSemantics({
      ...layout,
      pageCount: 2,
    });

    expectIssue(
      issues,
      'INCONSISTENT_STATE',
      'ERROR',
      ['pageCount'],
    );
  });

  it('IN-03: rejeita paginas fora da sequencia', () => {
    const issues = validateDocumentLayoutSemantics({
      ...layout,
      pages: [{ ...page, pageNumber: 2 }],
    });

    expectIssue(
      issues,
      'INVALID_ORDER',
      'ERROR',
      ['pages', 0, 'pageNumber'],
    );
  });

  it('IN-04: rejeita ordem de leitura duplicada em blocos', () => {
    const issues = validateDocumentLayoutSemantics({
      ...layout,
      pages: [{
        ...page,
        textBlocks: [
          block,
          { ...block, id: 'block-2' },
        ],
      }],
    });

    expectIssue(
      issues,
      'DUPLICATE_POSITION',
      'ERROR',
      ['pages', 0, 'textBlocks', 1, 'readingOrder'],
    );
  });

  it('IN-05: rejeita ordem de leitura duplicada em regioes', () => {
    const issues = validateDocumentLayoutSemantics({
      ...layout,
      pages: [{
        ...page,
        regions: [
          region,
          { ...region, id: 'region-2' },
        ],
      }],
    });

    expectIssue(
      issues,
      'DUPLICATE_POSITION',
      'ERROR',
      ['pages', 0, 'regions', 1, 'readingOrder'],
    );
  });

  it('IN-06: rejeita indices de coluna fora dos limites', () => {
    const issues = validateDocumentLayoutSemantics({
      ...layout,
      pages: [{
        ...page,
        textBlocks: [{ ...block, columnIndex: 1 }],
        regions: [{ ...region, columnIndex: 1 }],
      }],
    });

    expectIssue(
      issues,
      'INVALID_VALUE',
      'ERROR',
      ['pages', 0, 'textBlocks', 0, 'columnIndex'],
    );

    expectIssue(
      issues,
      'INVALID_VALUE',
      'ERROR',
      ['pages', 0, 'regions', 0, 'columnIndex'],
    );
  });

  it('IN-07: preserva colunas desconhecidas', () => {
    const issues = validateDocumentLayoutSemantics({
      ...layout,
      pages: [{
        ...page,
        columnCount: null,
        textBlocks: [{ ...block, columnIndex: null }],
        regions: [{ ...region, columnIndex: null }],
      }],
    });

    expect(issues).toEqual([]);
  });

  it('IN-08: aceita extracao com alternativas visuais', () => {
    expect(validateDocumentExtractionSemantics(extraction))
      .toEqual([]);
  });

  it('IN-09: rejeita posicoes duplicadas de fragmentos', () => {
    const issues = validateDocumentExtractionSemantics({
      ...extraction,
      questions: [{
        ...question,
        content: [
          textFragment,
          visualFragment,
        ],
      }],
    });

    expectIssue(
      issues,
      'DUPLICATE_POSITION',
      'ERROR',
      ['questions', 0, 'content', 1, 'position'],
    );
  });

  it('IN-10: rejeita fragmentos fora de ordem', () => {
    const issues = validateDocumentExtractionSemantics({
      ...extraction,
      questions: [{
        ...question,
        content: [
          { ...textFragment, position: 2 },
          visualFragment,
        ],
      }],
    });

    expectIssue(
      issues,
      'INVALID_ORDER',
      'ERROR',
      ['questions', 0, 'content', 1, 'position'],
    );
  });

  it('IN-11: rejeita posicoes duplicadas de alternativas', () => {
    const issues = validateDocumentExtractionSemantics({
      ...extraction,
      questions: [{
        ...question,
        alternatives: [
          alternative,
          {
            ...alternative,
            id: 'alternative-2',
            letter: 'B',
          },
        ],
      }],
    });

    expectIssue(
      issues,
      'DUPLICATE_POSITION',
      'ERROR',
      ['questions', 0, 'alternatives', 1, 'position'],
    );
  });

  it('IN-12: diferencia rotulos duplicados completos e ambiguos', () => {
    const alternatives = [
      alternative,
      {
        ...alternative,
        id: 'alternative-2',
        position: 2,
      },
    ];

    for (const structureStatus of [
      'COMPLETE',
      'AMBIGUOUS',
    ] as const) {
      const issues = validateDocumentExtractionSemantics({
        ...extraction,
        questions: [{
          ...question,
          alternatives,
          structureStatus,
        }],
      });

      expectIssue(
        issues,
        'DUPLICATE_IDENTITY',
        structureStatus === 'COMPLETE'
          ? 'ERROR'
          : 'WARNING',
        ['questions', 0, 'alternatives', 1, 'letter'],
      );
    }
  });

  it('IN-13: preserva questoes sem numeracao', () => {
    const issues = validateDocumentExtractionSemantics({
      ...extraction,
      questions: [{
        ...question,
        identity: {
          originalNumber: null,
          scope: null,
        },
      }],
    });

    expectNoErrors(issues);

    expectIssue(
      issues,
      'MISSING_QUESTION_NUMBER',
      'WARNING',
      ['questions', 0, 'identity', 'originalNumber'],
    );
  });

  it('IN-14: preserva questoes incompletas e ambiguas', () => {
    for (const structureStatus of [
      'INCOMPLETE',
      'AMBIGUOUS',
    ] as const) {
      const issues = validateDocumentExtractionSemantics({
        ...extraction,
        questions: [{
          ...question,
          structureStatus,
          status: 'NEEDS_REVIEW',
          alternatives: [],
        }],
      });

      expectNoErrors(issues);

      expectIssue(
        issues,
        structureStatus === 'INCOMPLETE'
          ? 'INCOMPLETE_QUESTION'
          : 'AMBIGUOUS_QUESTION',
        'WARNING',
        ['questions', 0, 'structureStatus'],
      );
    }
  });

  it('IN-15: rejeita tipo desconhecido marcado como completo', () => {
    const issues = validateDocumentExtractionSemantics({
      ...extraction,
      questions: [{
        ...question,
        type: 'UNKNOWN',
      }],
    });

    expectIssue(
      issues,
      'INCONSISTENT_STATE',
      'ERROR',
      ['questions', 0, 'type'],
    );
  });

  it('IN-16: rejeita questao completa sem conteudo ou alternativas', () => {
    const issues = validateDocumentExtractionSemantics({
      ...extraction,
      questions: [{
        ...question,
        statement: null,
        content: [],
        sharedContextIds: [],
        alternatives: [],
      }],
    });

    expectIssue(
      issues,
      'INCONSISTENT_STATE',
      'ERROR',
      ['questions', 0, 'statement'],
    );

    expectIssue(
      issues,
      'INCONSISTENT_STATE',
      'ERROR',
      ['questions', 0, 'alternatives'],
    );
  });

  it('IN-17: rejeita alternativas completas sem rotulo ou conteudo', () => {
    const issues = validateDocumentExtractionSemantics({
      ...extraction,
      questions: [{
        ...question,
        alternatives: [
          {
            ...alternative,
            letter: null,
            text: null,
            content: [],
          },
          question.alternatives[1],
        ],
      }],
    });

    expectIssue(
      issues,
      'INCONSISTENT_STATE',
      'ERROR',
      ['questions', 0, 'alternatives', 0, 'letter'],
    );

    expectIssue(
      issues,
      'INCONSISTENT_STATE',
      'ERROR',
      ['questions', 0, 'alternatives', 0, 'content'],
    );
  });

  it('IN-18: diferencia identidades contextuais de duplicidades', () => {
    const english = {
      ...question,
      identity: {
        originalNumber: 1,
        scope: 'ENGLISH',
      },
    };

    const spanish = {
      ...question,
      id: 'question-2',
      identity: {
        originalNumber: 1,
        scope: 'SPANISH',
      },
    };

    expect(validateDocumentExtractionSemantics({
      ...extraction,
      questions: [english, spanish],
    })).toEqual([]);

    const issues = validateDocumentExtractionSemantics({
      ...extraction,
      questions: [
        english,
        { ...english, id: 'question-3' },
      ],
    });

    expectNoErrors(issues);

    expectIssue(
      issues,
      'DUPLICATE_IDENTITY',
      'WARNING',
      ['questions', 1, 'identity'],
    );
  });

  it('IN-19: valida identificacao e anulacao de gabaritos', () => {
    const entries: DocumentAnswerKeyEntryDraft[] = [
      {
        ...entry,
        answer: null,
      },
      {
        ...entry,
        id: 'entry-2',
        questionIdentity: {
          originalNumber: 2,
          scope: null,
        },
        status: 'ANNULLED',
      },
    ];

    const issues = validateDocumentExtractionSemantics({
      ...extraction,
      answerKeys: [{
        ...answerKey,
        entries,
      }],
    });

    expectIssue(
      issues,
      'INCONSISTENT_STATE',
      'ERROR',
      ['answerKeys', 0, 'entries', 0, 'status'],
    );

    expectIssue(
      issues,
      'INCONSISTENT_STATE',
      'ERROR',
      ['answerKeys', 0, 'entries', 1, 'answer'],
    );

    expect(validateDocumentExtractionSemantics({
      ...extraction,
      answerKeys: [{
        ...answerKey,
        entries: [{
          ...entry,
          status: 'ANNULLED',
          answer: null,
          previousAnswer: entry.answer,
        }],
      }],
    })).toEqual([]);
  });

  it('IN-20: preserva entradas ambiguas e identidades repetidas', () => {
    const issues = validateDocumentExtractionSemantics({
      ...extraction,
      answerKeys: [{
        ...answerKey,
        entries: [
          entry,
          {
            ...entry,
            id: 'entry-2',
            status: 'NEEDS_REVIEW',
            answer: null,
          },
        ],
      }],
    });

    expectNoErrors(issues);

    expectIssue(
      issues,
      'AMBIGUOUS_ANSWER_KEY_ENTRY',
      'WARNING',
      ['answerKeys', 0, 'entries', 1],
    );

    expectIssue(
      issues,
      'DUPLICATE_IDENTITY',
      'WARNING',
      ['answerKeys', 0, 'entries', 1, 'questionIdentity'],
    );
  });
});

describe('Document Engine - integridade referencial', () => {
  it('IN-21: aceita referencias internas validas', () => {
    expect(validateDocumentExtractionReferences(extraction))
      .toEqual([]);
  });

  it('IN-22: rejeita identificadores duplicados no mesmo escopo', () => {
    const issues = validateDocumentExtractionReferences({
      ...extraction,
      questions: [question, question],
      visualAssets: [asset, asset],
    });

    expectIssue(
      issues,
      'DUPLICATE_IDENTIFIER',
      'ERROR',
      ['questions', 1, 'id'],
    );

    expectIssue(
      issues,
      'DUPLICATE_IDENTIFIER',
      'ERROR',
      ['visualAssets', 1, 'id'],
    );
  });

  it('IN-23: rejeita documento de origem inconsistente', () => {
    const issues = validateDocumentExtractionReferences({
      ...extraction,
      layout: {
        ...layout,
        sourceDocumentId: 'other-document',
      },
    });

    expectIssue(
      issues,
      'SOURCE_DOCUMENT_MISMATCH',
      'ERROR',
      ['layout', 'sourceDocumentId'],
    );
  });

  it('IN-24: rejeita blocos e regioes de paginas incorretas', () => {
    const issues = validateDocumentLayoutReferences({
      ...layout,
      pages: [{
        ...page,
        textBlocks: [{ ...block, pageNumber: 2 }],
        regions: [{ ...region, pageNumber: 2 }],
      }],
    });

    expectIssue(
      issues,
      'INVALID_REFERENCE',
      'ERROR',
      ['pages', 0, 'textBlocks', 0, 'pageNumber'],
    );

    expectIssue(
      issues,
      'INVALID_REFERENCE',
      'ERROR',
      ['pages', 0, 'regions', 0, 'pageNumber'],
    );
  });

  it('IN-25: rejeita blocos inexistentes e associacoes duplicadas', () => {
    const issues = validateDocumentLayoutReferences({
      ...layout,
      pages: [{
        ...page,
        regions: [{
          ...region,
          textBlockIds: [
            'missing-block',
            'block-1',
            'block-1',
          ],
        }],
      }],
    });

    expectIssue(
      issues,
      'INVALID_REFERENCE',
      'ERROR',
      ['pages', 0, 'regions', 0, 'textBlockIds', 0],
    );

    expectIssue(
      issues,
      'DUPLICATE_IDENTIFIER',
      'ERROR',
      ['pages', 0, 'regions', 0, 'textBlockIds', 2],
    );
  });

  it('IN-26: rejeita referencias a paginas inexistentes', () => {
    const issues = validateDocumentExtractionReferences({
      ...extraction,
      questions: [{
        ...question,
        sources: [{ ...source, pageNumber: 2 }],
      }],
    });

    expectIssue(
      issues,
      'INVALID_REFERENCE',
      'ERROR',
      ['questions', 0, 'sources', 0, 'pageNumber'],
    );
  });

  it('IN-27: rejeita referencias a regioes inexistentes', () => {
    const issues = validateDocumentExtractionReferences({
      ...extraction,
      questions: [{
        ...question,
        sources: [{
          ...source,
          regionId: 'missing-region',
        }],
      }],
    });

    expectIssue(
      issues,
      'INVALID_REFERENCE',
      'ERROR',
      ['questions', 0, 'sources', 0, 'regionId'],
    );
  });

  it('IN-28: verifica coordenadas e tolerancia geometrica', () => {
    const issues = validateDocumentExtractionReferences({
      ...extraction,
      questions: [{
        ...question,
        sources: [{
          ...source,
          boundingBox: {
            ...box,
            x: box.x + 0.01,
          },
        }],
      }],
    });

    expectIssue(
      issues,
      'INVALID_GEOMETRY',
      'ERROR',
      ['questions', 0, 'sources', 0, 'boundingBox'],
    );

    expect(validateDocumentExtractionReferences({
      ...extraction,
      questions: [{
        ...question,
        sources: [{
          ...source,
          boundingBox: {
            ...box,
            x: box.x + LIMITS.GEOMETRY_EPSILON / 2,
          },
        }],
      }],
    })).toEqual([]);
  });

  it('IN-29: rejeita elementos visuais inexistentes', () => {
    const issues = validateDocumentExtractionReferences({
      ...extraction,
      visualAssets: [],
    });

    expectIssue(
      issues,
      'INVALID_REFERENCE',
      'ERROR',
      ['layout', 'pages', 0, 'regions', 0, 'visualAssetIds', 0],
    );

    expectIssue(
      issues,
      'INVALID_REFERENCE',
      'ERROR',
      ['questions', 0, 'alternatives', 0, 'content', 0, 'visualAssetId'],
    );
  });

  it('IN-30: verifica contextos compartilhados', () => {
    const invalid = {
      ...extraction,
      questions: [{
        ...question,
        sharedContextIds: ['context-1'],
      }],
    };

    expectIssue(
      validateDocumentExtractionReferences(invalid),
      'INVALID_REFERENCE',
      'ERROR',
      ['questions', 0, 'sharedContextIds', 0],
    );

    expect(validateDocumentExtractionReferences({
      ...invalid,
      sharedContexts: [{
        id: 'context-1',
        sourceDocumentId: extraction.sourceDocumentId,
        title: null,
        content: [textFragment],
        sources: [source],
      }],
    })).toEqual([]);
  });

  it('IN-31: rejeita inconsistencias vinculadas a questoes inexistentes', () => {
    const issues = validateDocumentExtractionReferences({
      ...extraction,
      issues: [{
        id: 'issue-1',
        code: 'INCOMPLETE_QUESTION',
        severity: 'WARNING',
        message: 'Questao incompleta.',
        questionId: 'missing-question',
        sources: [source],
        requiresHumanReview: true,
      }],
    });

    expectIssue(
      issues,
      'INVALID_REFERENCE',
      'ERROR',
      ['issues', 0, 'questionId'],
    );
  });

  it('IN-32: sinaliza referencias externas sem confirma-las', () => {
    const issues = validateDocumentExtractionReferences({
      ...extraction,
      questions: [{
        ...question,
        sources: [{
          ...source,
          sourceDocumentId: 'external-document',
        }],
      }],
    });

    expectNoErrors(issues);

    expectIssue(
      issues,
      'UNVERIFIED_EXTERNAL_REFERENCE',
      'WARNING',
      ['questions', 0, 'sources', 0, 'sourceDocumentId'],
    );
  });

  it('IN-33: valida perfil, extrator e limites de execucao', () => {
    expect(validateDocumentExtractionReferences(
      extraction,
      {
        profile,
        options,
        expectedSourceDocumentId: extraction.sourceDocumentId,
        expectedExtractorId: extraction.extractorId,
        expectedExtractorVersion: extraction.extractorVersion,
      },
    )).toEqual([]);

    const issues = validateDocumentExtractionReferences(
      extraction,
      {
        profile: {
          ...profile,
          version: '2.0.0',
        },
        options: {
          ...options,
          profileId: 'other-profile',
        },
        expectedExtractorId: 'other-extractor',
        expectedExtractorVersion: '2.0.0',
      },
    );

    expectIssue(
      issues,
      'PROFILE_MISMATCH',
      'ERROR',
      ['profileId'],
    );

    expectIssue(
      issues,
      'EXTRACTOR_MISMATCH',
      'ERROR',
      ['extractorId'],
    );

    expectIssue(
      issues,
      'EXTRACTOR_MISMATCH',
      'ERROR',
      ['extractorVersion'],
    );

    const limited = validateDocumentExtractionReferences(
      {
        ...extraction,
        questions: [
          question,
          { ...question, id: 'question-2' },
        ],
      },
      {
        options: {
          ...options,
          maxQuestions: 1,
        },
      },
    );

    expectIssue(
      limited,
      'LIMIT_EXCEEDED',
      'ERROR',
      ['questions'],
    );
  });

  it('IN-34: valida evidencias de deteccao e layout isolado', () => {
    const valid = validateDocumentDetectionReferences(
      detection,
      layout,
    );

    expectNoErrors(valid);

    expectIssue(
      valid,
      'UNVERIFIED_EXTERNAL_REFERENCE',
      'WARNING',
      ['layout', 'pages', 0, 'regions', 0, 'visualAssetIds'],
    );

    const invalid = validateDocumentDetectionReferences(
      {
        ...detection,
        sources: [{
          ...source,
          regionId: 'missing-region',
        }],
      },
      layout,
    );

    expectIssue(
      invalid,
      'INVALID_REFERENCE',
      'ERROR',
      ['sources', 0, 'regionId'],
    );
  });

  it('IN-35: permite extracao isolada de gabaritos sem mutacao', () => {
    const input: DocumentExtractionResult = {
      ...extraction,
      questions: [],
    };

    const original = structuredClone(input);

    expect(validateDocumentExtractionSemantics(input))
      .toEqual([]);

    expect(validateDocumentExtractionReferences(input))
      .toEqual([]);

    expect(input).toEqual(original);
  });

  it.each([
    ['asset-1', false],
    ['missing-asset', true],
  ] as const)('verifica referencias visuais duplicadas para %s', (id, missing) => {
    const duplicatedLayout: DocumentLayout = {
      ...layout,
      pages: [{
        ...page,
        regions: [{ ...region, visualAssetIds: [id, id] }],
      }],
    };
    const path = ['pages', 0, 'regions', 0, 'visualAssetIds'];

    const isolated = validateDocumentLayoutReferences(duplicatedLayout);
    expect(isolated).toHaveLength(2);
    expectIssue(isolated, 'DUPLICATE_IDENTIFIER', 'ERROR', [...path, 1]);
    expectIssue(isolated, 'UNVERIFIED_EXTERNAL_REFERENCE', 'WARNING', path);

    const complete = validateDocumentExtractionReferences({
      ...extraction,
      layout: duplicatedLayout,
    });
    expect(complete).toHaveLength(missing ? 2 : 1);
    expectIssue(complete, 'DUPLICATE_IDENTIFIER', 'ERROR', ['layout', ...path, 1]);
    if (missing) {
      expectIssue(complete, 'INVALID_REFERENCE', 'ERROR', ['layout', ...path, 0]);
    }
  });
});
