import { z } from 'zod';

import type {
  DocumentAnswerValue,
  DocumentAnswerKeyEntryDraft,
  DocumentAnswerKeyDraft,
} from '../contracts/index.ts';

import {
  DOCUMENT_VALIDATION_LIMITS as LIMITS,
} from './document-validation-limits.ts';

import {
  documentIdentifierSchema,
  documentNonEmptyTextSchema,
  documentNullableTextSchema,
  documentHumanReviewSchema,
  documentReviewWarningsSchema,
} from './document-primitives.schema.ts';

import {
  documentRegionReferencesSchema,
} from './document-geometry.schema.ts';

import {
  documentQuestionIdentitySchema,
  documentAlternativeLabelSchema,
} from './document-question.schema.ts';

export const documentMultipleChoiceAnswerSchema = z
  .object({
    kind: z.literal('MULTIPLE_CHOICE'),
    letter: documentAlternativeLabelSchema,
  })
  .strict();

export const documentTrueFalseAnswerSchema = z
  .object({
    kind: z.literal('TRUE_FALSE'),
    value: z.boolean(),
  })
  .strict();

/**
 * Preserva a representação numérica original.
 * A interpretação de formatos específicos pertence ao extrator.
 */
export const documentNumericAnswerSchema = z
  .object({
    kind: z.literal('NUMERIC'),
    value: documentNonEmptyTextSchema,
  })
  .strict();

export const documentMultipleSelectAnswerSchema = z
  .object({
    kind: z.literal('MULTIPLE_SELECT'),
    letters: z
      .array(documentAlternativeLabelSchema)
      .min(1)
      .max(LIMITS.MAX_ALTERNATIVES_PER_QUESTION),
  })
  .strict()
  .superRefine((answer, ctx) => {
    const seen = new Set<string>();

    answer.letters.forEach((letter, index) => {
      if (seen.has(letter)) {
        ctx.addIssue({
          code: 'custom',
          path: ['letters', index],
          message: 'A alternativa selecionada está duplicada.',
        });
      }

      seen.add(letter);
    });
  });

export const documentDiscursiveAnswerSchema = z
  .object({
    kind: z.literal('DISCURSIVE'),
    expectedResponse: documentNonEmptyTextSchema,
  })
  .strict();

export const documentAnswerValueSchema = z
  .discriminatedUnion('kind', [
    documentMultipleChoiceAnswerSchema,
    documentTrueFalseAnswerSchema,
    documentNumericAnswerSchema,
    documentMultipleSelectAnswerSchema,
    documentDiscursiveAnswerSchema,
  ]) satisfies z.ZodType<DocumentAnswerValue>;

export const documentAnswerKeyEntryStatusSchema = z.enum([
  'IDENTIFIED',
  'ANNULLED',
  'NEEDS_REVIEW',
]);

/**
 * Preserva respostas anteriores, anulações e entradas ambíguas.
 * A coerência entre estado e resposta será validada na camada
 * de integridade semântica.
 */
export const documentAnswerKeyEntryDraftSchema = z
  .object({
    id: documentIdentifierSchema,
    questionIdentity: documentQuestionIdentitySchema,
    status: documentAnswerKeyEntryStatusSchema,
    answer: documentAnswerValueSchema.nullable(),
    previousAnswer: documentAnswerValueSchema.nullable(),
    rawAnswerText: documentNullableTextSchema,
    sources: documentRegionReferencesSchema,
    reviewWarnings: documentReviewWarningsSchema,
  })
  .strict() satisfies z.ZodType<DocumentAnswerKeyEntryDraft>;

/**
 * A extração de um gabarito não comprova sua autenticidade
 * nem sua compatibilidade com uma determinada prova.
 */
export const documentAnswerKeyDraftSchema = z
  .object({
    id: documentIdentifierSchema,
    sourceDocumentId: documentIdentifierSchema,
    title: documentNullableTextSchema,
    entries: z
      .array(documentAnswerKeyEntryDraftSchema)
      .max(LIMITS.MAX_ANSWER_KEY_ITEMS),
    sources: documentRegionReferencesSchema,
    requiresHumanReview: documentHumanReviewSchema,
    reviewWarnings: documentReviewWarningsSchema,
  })
  .strict() satisfies z.ZodType<DocumentAnswerKeyDraft>;
