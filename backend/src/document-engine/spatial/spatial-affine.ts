import type { DocumentAffineTransform } from '../contracts/index.ts';
import { PdfSpatialNormalizationError, type SpatialPoint } from './pdf-spatial-normalization.types.ts';

export function isFiniteAffine(value: DocumentAffineTransform): boolean {
  if (!Array.isArray(value) || value.length !== 6) {
    return false;
  }
  // O iterador de arrays inclui posições ausentes como undefined.
  for (const coefficient of value) {
    if (!Number.isFinite(coefficient)) {
      return false;
    }
  }
  return true;
}

export function finitePoint(x: number, y: number): SpatialPoint {
  if (!Number.isFinite(x) || !Number.isFinite(y)) {
    throw new PdfSpatialNormalizationError('NUMERIC_GEOMETRY_ERROR');
  }
  return { x, y };
}

export function transformVector(
  [a, b, c, d]: DocumentAffineTransform,
  { x, y }: SpatialPoint,
): SpatialPoint {
  return finitePoint(a * x + c * y, b * x + d * y);
}

/** x' = ax + cy + e e y' = bx + dy + f. */
export function transformPoint(
  [a, b, c, d, e, f]: DocumentAffineTransform,
  { x, y }: SpatialPoint,
): SpatialPoint {
  return finitePoint(a * x + c * y + e, b * x + d * y + f);
}

/** Compõe outer ∘ inner, aplicando inner primeiro a um ponto. */
export function composeAffine(
  outer: DocumentAffineTransform,
  [a, b, c, d, e, f]: DocumentAffineTransform,
): DocumentAffineTransform {
  const xAxis = transformVector(outer, { x: a, y: b });
  const yAxis = transformVector(outer, { x: c, y: d });
  const origin = transformPoint(outer, { x: e, y: f });
  return [xAxis.x, xAxis.y, yAxis.x, yAxis.y, origin.x, origin.y];
}

export function unitVector({ x, y }: SpatialPoint): SpatialPoint | null {
  const scale = Math.max(Math.abs(x), Math.abs(y));
  if (scale === 0) {
    return null;
  }
  const scaledX = x / scale;
  const scaledY = y / scale;
  const length = Math.hypot(scaledX, scaledY);
  return finitePoint(scaledX / length, scaledY / length);
}

/** Aceita vetores unitários para evitar overflow e tolerância absoluta na área. */
export function determinant(first: SpatialPoint, second: SpatialPoint): number {
  return first.x * second.y - first.y * second.x;
}
