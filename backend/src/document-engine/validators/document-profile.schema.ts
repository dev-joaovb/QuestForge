import { z } from 'zod';

import {
  documentIdentifierSchema,
  documentVersionSchema,
  documentNonEmptyTextSchema,
  documentNullableTextSchema,
} from './document-primitives.schema.ts';

export const documentQuestionTypeSchema = z.enum([
  'MULTIPLE_CHOICE',
  'TRUE_FALSE',
  'NUMERIC',
  'DISCURSIVE',
  'MULTIPLE_SELECT',
  'UNKNOWN',
]);

/**
 * UNKNOWN representa uma classificação ainda não resolvida.
 * Não constitui uma capacidade suportada pelo perfil.
 */
export const documentSupportedQuestionTypeSchema = z.enum([
  'MULTIPLE_CHOICE',
  'TRUE_FALSE',
  'NUMERIC',
  'DISCURSIVE',
  'MULTIPLE_SELECT',
]);

export const documentProfileKindSchema = z.enum([
  'SPECIALIZED',
  'CONFIGURABLE',
  'GENERIC',
]);

export const documentProfileStatusSchema = z.enum([
  'DRAFT',
  'ACTIVE',
  'DISABLED',
]);

export const documentProfileSelectionModeSchema = z.enum([
  'AUTO',
  'MANUAL',
]);

export const documentProfileCapabilitiesSchema = z
  .object({
    supportedQuestionTypes: z
      .array(documentSupportedQuestionTypeSchema)
      .max(5),
    supportsSharedContexts: z.boolean(),
    supportsVisualContent: z.boolean(),
    supportsCrossPageQuestions: z.boolean(),
    supportsOfficialAnswerKeys: z.boolean(),
    supportsRepeatedQuestionNumbers: z.boolean(),
  })
  .strict()
  .superRefine((capabilities, ctx) => {
    const seen = new Set<string>();

    capabilities.supportedQuestionTypes.forEach(
      (questionType, index) => {
        if (seen.has(questionType)) {
          ctx.addIssue({
            code: 'custom',
            path: ['supportedQuestionTypes', index],
            message: 'O tipo de questão suportado está duplicado.',
          });
        }

        seen.add(questionType);
      },
    );
  });

export const documentProfileSchema = z
  .object({
    id: documentIdentifierSchema,
    name: documentNonEmptyTextSchema,
    version: documentVersionSchema,
    description: documentNullableTextSchema,
    kind: documentProfileKindSchema,
    status: documentProfileStatusSchema,
    extractorId: documentIdentifierSchema,
    capabilities: documentProfileCapabilitiesSchema,
  })
  .strict();
