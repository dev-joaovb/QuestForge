import { z } from 'zod';

import type {
  DocumentQuestionIdentity,
  DocumentAlternativeDraft,
  DocumentQuestionDraft,
} from '../contracts/index.ts';

import {
  DOCUMENT_VALIDATION_LIMITS as LIMITS,
} from './document-validation-limits.ts';

import {
  documentIdentifierSchema,
  documentNullableTextSchema,
  documentPositiveIntegerSchema,
  documentHumanReviewSchema,
  documentReviewWarningsSchema,
} from './document-primitives.schema.ts';

import {
  documentRegionReferencesSchema,
} from './document-geometry.schema.ts';

import {
  documentQuestionTypeSchema,
} from './document-profile.schema.ts';

import {
  documentContentFragmentsSchema,
} from './document-content.schema.ts';

/**
 * Preserva os identificadores originais das questões.
 * Não gera números ou escopos quando a fonte é ambígua.
 */
export const documentQuestionIdentitySchema = z
  .object({
    originalNumber: documentPositiveIntegerSchema.nullable(),
    scope: documentIdentifierSchema.nullable(),
  })
  .strict() satisfies z.ZodType<DocumentQuestionIdentity>;

/**
 * Preserva a representação original do rótulo.
 * Não converte automaticamente letras, números ou símbolos.
 */
export const documentAlternativeLabelSchema = z
  .string()
  .min(1)
  .max(LIMITS.MAX_IDENTIFIER_LENGTH)
  .refine(
    (value) => value.trim().length > 0,
    'O identificador da alternativa não pode estar vazio.',
  );

export const documentQuestionStructureStatusSchema = z.enum([
  'COMPLETE',
  'INCOMPLETE',
  'AMBIGUOUS',
]);

export const documentQuestionReviewStatusSchema = z.enum([
  'DRAFT',
  'NEEDS_REVIEW',
]);

/**
 * Alternativas exclusivamente visuais são permitidas.
 * A ausência de texto não implica invalidade estrutural.
 */
export const documentAlternativeDraftSchema = z
  .object({
    id: documentIdentifierSchema,
    letter: documentAlternativeLabelSchema.nullable(),
    position: documentPositiveIntegerSchema,
    text: documentNullableTextSchema,
    content: documentContentFragmentsSchema,
    sources: documentRegionReferencesSchema,
  })
  .strict() satisfies z.ZodType<DocumentAlternativeDraft>;

/**
 * Uma questão extraída permanece sujeita à revisão humana.
 * A validação não representa autorização para publicação.
 */
export const documentQuestionDraftSchema = z
  .object({
    id: documentIdentifierSchema,
    sourceDocumentId: documentIdentifierSchema,
    identity: documentQuestionIdentitySchema,
    type: documentQuestionTypeSchema,
    statement: documentNullableTextSchema,
    content: documentContentFragmentsSchema,
    alternatives: z
      .array(documentAlternativeDraftSchema)
      .max(LIMITS.MAX_ALTERNATIVES_PER_QUESTION),
    sharedContextIds: z
      .array(documentIdentifierSchema)
      .max(LIMITS.MAX_SHARED_CONTEXTS),
    sources: documentRegionReferencesSchema,
    structureStatus: documentQuestionStructureStatusSchema,
    status: documentQuestionReviewStatusSchema,
    requiresHumanReview: documentHumanReviewSchema,
    reviewWarnings: documentReviewWarningsSchema,
  })
  .strict() satisfies z.ZodType<DocumentQuestionDraft>;
