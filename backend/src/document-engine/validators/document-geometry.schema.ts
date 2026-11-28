import { z } from 'zod';

import {
  DOCUMENT_VALIDATION_LIMITS as LIMITS,
} from './document-validation-limits.ts';

import {
  documentIdentifierSchema,
  documentFiniteNumberSchema,
  documentPositiveNumberSchema,
  documentPageNumberSchema,
  documentNormalizedCoordinateSchema,
  documentNormalizedExtentSchema,
} from './document-primitives.schema.ts';

/**
 * Coordenadas normalizadas com origem no canto superior esquerdo.
 * A tolerância contempla pequenas imprecisões de ponto flutuante.
 */
export const boundingBoxSchema = z
  .object({
    x: documentNormalizedCoordinateSchema,
    y: documentNormalizedCoordinateSchema,
    width: documentNormalizedExtentSchema,
    height: documentNormalizedExtentSchema,
  })
  .strict()
  .superRefine((box, ctx) => {
    const epsilon = LIMITS.GEOMETRY_EPSILON;

    if (box.x + box.width > 1 + epsilon) {
      ctx.addIssue({
        code: 'custom',
        path: ['width'],
        message: 'A região ultrapassa o limite horizontal da página.',
      });
    }

    if (box.y + box.height > 1 + epsilon) {
      ctx.addIssue({
        code: 'custom',
        path: ['height'],
        message: 'A região ultrapassa o limite vertical da página.',
      });
    }
  });

export const documentRotationSchema = z.union([
  z.literal(0),
  z.literal(90),
  z.literal(180),
  z.literal(270),
]);

export const documentMeasurementUnitSchema = z.enum([
  'PDF_POINT',
  'PIXEL',
]);

export const documentDimensionsSchema = z
  .object({
    width: documentPositiveNumberSchema,
    height: documentPositiveNumberSchema,
    unit: documentMeasurementUnitSchema,
  })
  .strict();

/**
 * Matriz afim [a, b, c, d, e, f].
 *
 * O determinante normalizado evita utilizar uma tolerância
 * absoluta inadequada para escalas muito pequenas.
 */
export const documentAffineTransformSchema = z
  .tuple([
    documentFiniteNumberSchema,
    documentFiniteNumberSchema,
    documentFiniteNumberSchema,
    documentFiniteNumberSchema,
    documentFiniteNumberSchema,
    documentFiniteNumberSchema,
  ])
  .superRefine(([a, b, c, d], ctx) => {
    const scale = Math.max(
      Math.abs(a),
      Math.abs(b),
      Math.abs(c),
      Math.abs(d),
    );

    if (scale === 0) {
      ctx.addIssue({
        code: 'custom',
        message: 'A transformação afim não pode ser degenerada.',
      });
      return;
    }

    const determinant =
      (a / scale) * (d / scale) -
      (b / scale) * (c / scale);

    if (!Number.isFinite(determinant) || determinant === 0) {
      ctx.addIssue({
        code: 'custom',
        message: 'A transformação afim deve ser não degenerada.',
      });
    }
  });

function dimensionsMatch(
  actual: number,
  expected: number,
): boolean {
  const scale = Math.max(
    Math.abs(actual),
    Math.abs(expected),
  );

  return Math.abs(actual - expected) / scale
    <= LIMITS.GEOMETRY_EPSILON;
}

export const documentPageGeometrySchema = z
  .object({
    originalDimensions: documentDimensionsSchema,
    orientedDimensions: documentDimensionsSchema,
    rotation: documentRotationSchema,
    sourceToNormalizedTransform: documentAffineTransformSchema,
  })
  .strict()
  .superRefine((geometry, ctx) => {
    const original = geometry.originalDimensions;
    const oriented = geometry.orientedDimensions;

    if (original.unit !== oriented.unit) {
      ctx.addIssue({
        code: 'custom',
        path: ['orientedDimensions', 'unit'],
        message: 'As dimensões devem utilizar a mesma unidade.',
      });
    }

    const swapsAxes =
      geometry.rotation === 90 ||
      geometry.rotation === 270;

    const expectedWidth =
      swapsAxes ? original.height : original.width;

    const expectedHeight =
      swapsAxes ? original.width : original.height;

    if (!dimensionsMatch(oriented.width, expectedWidth)) {
      ctx.addIssue({
        code: 'custom',
        path: ['orientedDimensions', 'width'],
        message: 'A largura orientada é incompatível com a rotação.',
      });
    }

    if (!dimensionsMatch(oriented.height, expectedHeight)) {
      ctx.addIssue({
        code: 'custom',
        path: ['orientedDimensions', 'height'],
        message: 'A altura orientada é incompatível com a rotação.',
      });
    }
  });

export const documentRegionReferenceSchema = z
  .object({
    sourceDocumentId: documentIdentifierSchema,
    pageNumber: documentPageNumberSchema,
    regionId: documentIdentifierSchema,
    boundingBox: boundingBoxSchema,
  })
  .strict();

export const documentRegionReferencesSchema = z
  .array(documentRegionReferenceSchema)
  .max(LIMITS.MAX_SOURCE_REFERENCES_PER_ENTITY);
