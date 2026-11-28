import { types as nodeTypes } from 'node:util';
import { z } from 'zod';
import {
  DOCUMENT_VALIDATION_LIMITS as LIMITS,
} from './document-validation-limits.ts';

/**
 * Validação sem coerção, preenchimento automático
 * ou transformação destrutiva dos valores originais.
 */
export const documentIdentifierSchema = z
  .string()
  .min(1)
  .max(LIMITS.MAX_IDENTIFIER_LENGTH)
  .refine(
    (value) => value.trim().length > 0,
    'O identificador não pode estar vazio.',
  );

export const documentVersionSchema = z
  .string()
  .min(1)
  .max(LIMITS.MAX_VERSION_LENGTH)
  .refine(
    (value) => value.trim().length > 0,
    'A versão não pode estar vazia.',
  );

export const documentTextSchema = z
  .string()
  .max(LIMITS.MAX_TEXT_LENGTH);

export const documentNonEmptyTextSchema =
  documentTextSchema.refine(
    (value) => value.trim().length > 0,
    'O conteúdo textual não pode estar vazio.',
  );

export const documentNullableTextSchema =
  documentTextSchema.nullable();

export const documentFiniteNumberSchema = z
  .number()
  .finite();

export const documentPositiveNumberSchema =
  documentFiniteNumberSchema.positive();

export const documentPositiveIntegerSchema = z
  .number()
  .int()
  .positive();

export const documentNonNegativeIntegerSchema = z
  .number()
  .int()
  .nonnegative();

export const documentPageNumberSchema =
  documentPositiveIntegerSchema.max(LIMITS.MAX_PAGES);

export const documentNormalizedCoordinateSchema =
  documentFiniteNumberSchema.min(0).max(1);

export const documentNormalizedExtentSchema =
  documentFiniteNumberSchema.gt(0).max(1);

export const documentConfidenceSchema =
  documentFiniteNumberSchema.min(0).max(1).nullable();

export const documentChecksumSha256Schema = z
  .string()
  .regex(
    /^[a-fA-F0-9]{64}$/,
    'O checksum deve representar um SHA-256 hexadecimal.',
  );

export function isDocumentDate(value: unknown): value is Date {
  return (
    nodeTypes.isDate(value) &&
    Object.getPrototypeOf(value) === Date.prototype &&
    Reflect.ownKeys(value).length === 0 &&
    Number.isFinite(Date.prototype.getTime.call(value))
  );
}

export const documentDateSchema = z.custom<Date>(isDocumentDate);

export const documentHumanReviewSchema = z.literal(true);

export const documentReviewWarningsSchema = z
  .array(documentNonEmptyTextSchema)
  .max(LIMITS.MAX_WARNINGS_PER_ENTITY);

const getSignalAborted = Object.getOwnPropertyDescriptor(
  AbortSignal.prototype,
  'aborted',
)!.get!;

/**
 * O sinal pertence ao contexto operacional interno e confiável.
 * Dados documentais recebidos por HTTP não devem fornecer esse valor.
 * A sondagem nativa rejeita falsificações simples, mas não autentica
 * objetos que reproduzam o estado interno de um sinal.
 */
export function isDocumentAbortSignal(value: unknown): value is AbortSignal {
  if (
    typeof value !== 'object' ||
    value === null ||
    nodeTypes.isProxy(value) ||
    Object.getPrototypeOf(value) !== AbortSignal.prototype
  ) {
    return false;
  }

  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (typeof key === 'string' || !descriptor || !('value' in descriptor)) {
      return false;
    }
  }

  try {
    return typeof getSignalAborted.call(value) === 'boolean';
  } catch {
    return false;
  }
}

export const documentAbortSignalSchema =
  z.custom<AbortSignal>(isDocumentAbortSignal);
