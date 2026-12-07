import { z } from 'zod';

import type {
  DocumentTextBlock,
  DocumentRegion,
  DocumentPage,
  DocumentLayout,
} from '../contracts/index.ts';

import {
  DOCUMENT_VALIDATION_LIMITS as LIMITS,
} from './document-validation-limits.ts';

import {
  documentIdentifierSchema,
  documentTextSchema,
  documentPositiveIntegerSchema,
  documentNonNegativeIntegerSchema,
  documentPageNumberSchema,
  documentConfidenceSchema,
  documentChecksumSha256Schema,
} from './document-primitives.schema.ts';

import {
  boundingBoxSchema,
  documentPageGeometrySchema,
} from './document-geometry.schema.ts';

export const documentContentClassificationSchema = z.enum([
  'DIGITAL',
  'SCANNED',
  'MIXED',
  'UNKNOWN',
]);

export const documentTextSourceSchema = z.enum([
  'PDF_TEXT',
  'OCR',
]);

export const documentRegionTypeSchema = z.enum([
  'HEADER',
  'FOOTER',
  'INSTRUCTIONS',
  'QUESTION_STATEMENT',
  'ALTERNATIVE',
  'SHARED_CONTEXT',
  'IMAGE',
  'ILLUSTRATION',
  'GRAPH',
  'CHART',
  'TABLE',
  'FORMULA',
  'MAP',
  'DIAGRAM',
  'CARTOON',
  'CAPTION',
  'UNKNOWN',
]);

export const documentTextBlockSchema = z
  .object({
    id: documentIdentifierSchema,
    pageNumber: documentPageNumberSchema,
    boundingBox: boundingBoxSchema,
    text: documentTextSchema,
    source: documentTextSourceSchema,
    readingOrder: documentNonNegativeIntegerSchema,
    columnIndex: documentNonNegativeIntegerSchema.nullable(),
    confidence: documentConfidenceSchema,
  })
  .strict() satisfies z.ZodType<DocumentTextBlock>;

export const documentRegionSchema = z
  .object({
    id: documentIdentifierSchema,
    pageNumber: documentPageNumberSchema,
    type: documentRegionTypeSchema,
    boundingBox: boundingBoxSchema,
    readingOrder: documentNonNegativeIntegerSchema,
    columnIndex: documentNonNegativeIntegerSchema.nullable(),
    textBlockIds: z
      .array(documentIdentifierSchema)
      .max(LIMITS.MAX_TEXT_BLOCKS_PER_PAGE),
    visualAssetIds: z
      .array(documentIdentifierSchema)
      .max(LIMITS.MAX_VISUAL_ASSETS),
  })
  .strict() satisfies z.ZodType<DocumentRegion>;

export const documentPageSchema = z
  .object({
    pageNumber: documentPageNumberSchema,
    geometry: documentPageGeometrySchema,
    classification: documentContentClassificationSchema,
    requiresOcr: z.boolean(),
    columnCount: documentPositiveIntegerSchema.nullable(),
    textBlocks: z
      .array(documentTextBlockSchema)
      .max(LIMITS.MAX_TEXT_BLOCKS_PER_PAGE),
    regions: z
      .array(documentRegionSchema)
      .max(LIMITS.MAX_REGIONS_PER_PAGE),
  })
  .strict() satisfies z.ZodType<DocumentPage>;

export const documentLayoutSchema = z
  .object({
    sourceDocumentId: documentIdentifierSchema,
    checksumSha256: documentChecksumSha256Schema,
    pageCount: documentPageNumberSchema,
    classification: documentContentClassificationSchema,
    pages: z
      .array(documentPageSchema)
      .min(1)
      .max(LIMITS.MAX_PAGES),
  })
  .strict() satisfies z.ZodType<DocumentLayout>;
