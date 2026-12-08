import { z } from 'zod';

import type {
  DocumentVisualAsset,
  DocumentContentFragment,
  DocumentSharedContext,
} from '../contracts/index.ts';

import {
  DOCUMENT_VALIDATION_LIMITS as LIMITS,
} from './document-validation-limits.ts';

import {
  documentIdentifierSchema,
  documentNonEmptyTextSchema,
  documentNullableTextSchema,
  documentPositiveIntegerSchema,
  documentChecksumSha256Schema,
} from './document-primitives.schema.ts';

import {
  documentRegionReferenceSchema,
  documentRegionReferencesSchema,
  documentAffineTransformSchema,
} from './document-geometry.schema.ts';

export const documentVisualAssetTypeSchema = z.enum([
  'IMAGE',
  'ILLUSTRATION',
  'GRAPH',
  'CHART',
  'TABLE',
  'FORMULA',
  'MAP',
  'DIAGRAM',
  'COMIC',
  'CARTOON',
  'UNKNOWN',
]);

export const documentVisualExtractionMethodSchema = z.enum([
  'EMBEDDED_IMAGE',
  'REGION_RENDER',
  'FULL_PAGE_RENDER',
]);

export const documentVisualMimeTypeSchema = z.enum([
  'image/png',
  'image/jpeg',
]);

/**
 * Representa exclusivamente os metadados do elemento visual.
 * Buffers, credenciais e caminhos de armazenamento não fazem
 * parte deste contrato.
 */
export const documentVisualAssetSchema = z
  .object({
    id: documentIdentifierSchema,
    source: documentRegionReferenceSchema,
    sourceToAssetTransform: documentAffineTransformSchema.optional(),
    type: documentVisualAssetTypeSchema,
    extractionMethod: documentVisualExtractionMethodSchema,
    mimeType: documentVisualMimeTypeSchema,
    width: documentPositiveIntegerSchema,
    height: documentPositiveIntegerSchema,
    sizeBytes: documentPositiveIntegerSchema,
    checksumSha256: documentChecksumSha256Schema,
    caption: documentNullableTextSchema,
    textRepresentation: documentNullableTextSchema,
  })
  .strict() satisfies z.ZodType<DocumentVisualAsset>;

export const documentTextFragmentSchema = z
  .object({
    kind: z.literal('TEXT'),
    position: documentPositiveIntegerSchema,
    text: documentNonEmptyTextSchema,
    sources: documentRegionReferencesSchema,
  })
  .strict();

export const documentVisualFragmentSchema = z
  .object({
    kind: z.literal('VISUAL'),
    position: documentPositiveIntegerSchema,
    visualAssetId: documentIdentifierSchema,
    sources: documentRegionReferencesSchema,
  })
  .strict();

/**
 * Mantém a distinção entre conteúdo textual e visual.
 * Um fragmento visual não exige representação textual.
 */
export const documentContentFragmentSchema = z
  .discriminatedUnion('kind', [
    documentTextFragmentSchema,
    documentVisualFragmentSchema,
  ]) satisfies z.ZodType<DocumentContentFragment>;

export const documentContentFragmentsSchema = z
  .array(documentContentFragmentSchema)
  .max(LIMITS.MAX_FRAGMENTS_PER_ENTITY);

export const documentSharedContextSchema = z
  .object({
    id: documentIdentifierSchema,
    sourceDocumentId: documentIdentifierSchema,
    title: documentNullableTextSchema,
    content: documentContentFragmentsSchema,
    sources: documentRegionReferencesSchema,
  })
  .strict() satisfies z.ZodType<DocumentSharedContext>;
