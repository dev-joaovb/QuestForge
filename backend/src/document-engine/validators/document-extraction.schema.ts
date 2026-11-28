import { z } from 'zod';

import type {
  DocumentDetectionResult,
  DocumentMetadataDraft,
  DocumentExtractionIssue,
  DocumentExtractionOptions,
  DocumentExtractionResult,
} from '../contracts/index.ts';

import {
  DOCUMENT_VALIDATION_LIMITS as LIMITS,
} from './document-validation-limits.ts';

import {
  documentIdentifierSchema,
  documentVersionSchema,
  documentNonEmptyTextSchema,
  documentNullableTextSchema,
  documentPositiveIntegerSchema,
  documentConfidenceSchema,
  documentHumanReviewSchema,
  documentDateSchema,
  documentAbortSignalSchema,
} from './document-primitives.schema.ts';

import {
  documentRegionReferencesSchema,
} from './document-geometry.schema.ts';

import {
  documentProfileSelectionModeSchema,
} from './document-profile.schema.ts';

import {
  documentLayoutSchema,
} from './document-layout.schema.ts';

import {
  documentVisualAssetSchema,
  documentSharedContextSchema,
} from './document-content.schema.ts';

import {
  documentQuestionDraftSchema,
} from './document-question.schema.ts';

import {
  documentAnswerKeyDraftSchema,
} from './document-answer-key.schema.ts';

export const documentDetectionStatusSchema = z.enum([
  'MATCH',
  'POSSIBLE_MATCH',
  'NO_MATCH',
]);

/**
 * Resultado individual de detecção de um extrator.
 * Não representa a resolução global entre múltiplos perfis.
 */
export const documentDetectionResultSchema = z
  .object({
    profileId: documentIdentifierSchema,
    profileVersion: documentVersionSchema,
    extractorId: documentIdentifierSchema,
    extractorVersion: documentVersionSchema,
    status: documentDetectionStatusSchema,
    confidence: documentConfidenceSchema,
    reasons: z
      .array(documentNonEmptyTextSchema)
      .max(LIMITS.MAX_WARNINGS_PER_ENTITY),
    sources: documentRegionReferencesSchema,
  })
  .strict() satisfies z.ZodType<DocumentDetectionResult>;

/**
 * Metadados desconhecidos permanecem nulos.
 * Ano, cor e identificação do caderno não são requisitos
 * obrigatórios para reconhecer um formato documental.
 */
export const documentMetadataDraftSchema = z
  .object({
    title: documentNullableTextSchema,
    institution: documentNullableTextSchema,
    board: documentNullableTextSchema,
    year: documentPositiveIntegerSchema.nullable(),
    position: documentNullableTextSchema,
    description: documentNullableTextSchema,
    bookletColor: documentNullableTextSchema,
    bookletNumber: documentNullableTextSchema,
    examDay: documentPositiveIntegerSchema.nullable(),
    sources: documentRegionReferencesSchema,
  })
  .strict() satisfies z.ZodType<DocumentMetadataDraft>;

export const documentExtractionIssueSeveritySchema = z.enum([
  'INFO',
  'WARNING',
  'ERROR',
]);

export const documentExtractionIssueCodeSchema = z.enum([
  'UNKNOWN_DOCUMENT_FORMAT',
  'AMBIGUOUS_DOCUMENT_FORMAT',
  'UNSUPPORTED_QUESTION_TYPE',
  'MISSING_QUESTION_NUMBER',
  'DUPLICATE_QUESTION_IDENTITY',
  'QUESTION_NUMBER_GAP',
  'INCOMPLETE_QUESTION',
  'AMBIGUOUS_CONTINUATION',
  'MISSING_ALTERNATIVE',
  'AMBIGUOUS_SHARED_CONTEXT',
  'UNRESOLVED_VISUAL_ASSET',
  'INVALID_REGION_REFERENCE',
  'OCR_REQUIRED',
  'LOW_OCR_CONFIDENCE',
  'ANSWER_KEY_MISMATCH',
  'AMBIGUOUS_ANSWER_KEY_ENTRY',
  'EXTRACTION_LIMIT_EXCEEDED',
  'UNCLASSIFIED_CONTENT',
]);

/**
 * Inconsistências produzidas pelo extrator são preservadas.
 * Elas não se confundem com os diagnósticos do validador.
 */
export const documentExtractionIssueSchema = z
  .object({
    id: documentIdentifierSchema,
    code: documentExtractionIssueCodeSchema,
    severity: documentExtractionIssueSeveritySchema,
    message: documentNonEmptyTextSchema,
    questionId: documentIdentifierSchema.nullable(),
    sources: documentRegionReferencesSchema,
    requiresHumanReview: z.boolean(),
  })
  .strict() satisfies z.ZodType<DocumentExtractionIssue>;

export const documentExtractionOutcomeSchema = z.enum([
  'COMPLETED',
  'PARTIAL',
  'FAILED',
  'CANCELLED',
]);

/**
 * Configurações internas de execução.
 * Não realiza coerção de números nem recria sinais de cancelamento.
 */
export const documentExtractionOptionsSchema = z
  .object({
    profileId: documentIdentifierSchema,
    profileVersion: documentVersionSchema,
    selectionMode: documentProfileSelectionModeSchema,
    maxQuestions: documentPositiveIntegerSchema
      .max(LIMITS.MAX_QUESTIONS),
    timeoutMs: documentPositiveIntegerSchema
      .max(LIMITS.MAX_TIMEOUT_MS),
    signal: documentAbortSignalSchema.optional(),
  })
  .strict() satisfies z.ZodType<DocumentExtractionOptions>;

/**
 * Resultado documental independente de provedores de IA,
 * persistência, armazenamento e transporte HTTP.
 *
 * COMPLETED representa o término da extração, não aprovação
 * para publicação ou comprovação de fidelidade documental.
 */
export const documentExtractionResultSchema = z
  .object({
    sourceDocumentId: documentIdentifierSchema,
    profileId: documentIdentifierSchema,
    profileVersion: documentVersionSchema,
    extractorId: documentIdentifierSchema,
    extractorVersion: documentVersionSchema,
    outcome: documentExtractionOutcomeSchema,
    layout: documentLayoutSchema,
    metadata: documentMetadataDraftSchema.nullable(),
    questions: z
      .array(documentQuestionDraftSchema)
      .max(LIMITS.MAX_QUESTIONS),
    answerKeys: z
      .array(documentAnswerKeyDraftSchema)
      .max(LIMITS.MAX_ANSWER_KEYS),
    sharedContexts: z
      .array(documentSharedContextSchema)
      .max(LIMITS.MAX_SHARED_CONTEXTS),
    visualAssets: z
      .array(documentVisualAssetSchema)
      .max(LIMITS.MAX_VISUAL_ASSETS),
    issues: z
      .array(documentExtractionIssueSchema)
      .max(LIMITS.MAX_EXTRACTION_ISSUES),
    requiresHumanReview: documentHumanReviewSchema,
    extractedAt: documentDateSchema,
  })
  .strict() satisfies z.ZodType<DocumentExtractionResult>;
