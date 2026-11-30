import { DOCUMENT_VALIDATION_LIMITS as LIMITS } from '../validators/document-validation-limits.ts';
import type {
  NormalizedPdfTextBounds,
  SpatialPoint,
  SpatialQuadrilateral,
  UnclippedSpatialBounds,
} from './pdf-spatial-normalization.types.ts';
import { determinant, finitePoint, unitVector } from './spatial-affine.ts';

function boundsOf(points: readonly SpatialPoint[]): UnclippedSpatialBounds {
  const [first] = points;
  let minX = first.x;
  let minY = first.y;
  let maxX = first.x;
  let maxY = first.y;
  for (let index = 1; index < points.length; index++) {
    const { x, y } = points[index];
    minX = Math.min(minX, x);
    minY = Math.min(minY, y);
    maxX = Math.max(maxX, x);
    maxY = Math.max(maxY, y);
  }
  finitePoint(maxX - minX, maxY - minY);
  return { minX, minY, maxX, maxY };
}

function hasArea(points: readonly SpatialPoint[]): boolean {
  if (points.length < 3) {
    return false;
  }
  const origin = points[0];
  let axis: SpatialPoint | null = null;
  for (let index = 1; index < points.length; index++) {
    const point = points[index];
    const vector = unitVector(finitePoint(point.x - origin.x, point.y - origin.y));
    if (vector) {
      if (axis && determinant(axis, vector) !== 0) {
        return true;
      }
      axis ??= vector;
    }
  }
  return false;
}

/** Recorta um polígono convexo contra os quatro lados da região visível. */
function clipToPage(vertices: SpatialQuadrilateral): readonly SpatialPoint[] {
  const edges = [['x', 0], ['x', 1], ['y', 0], ['y', 1]] as const;
  let polygon: readonly SpatialPoint[] = vertices;
  for (const [axis, limit] of edges) {
    if (polygon.length === 0) {
      break;
    }
    const clipped: SpatialPoint[] = [];
    const inside = (point: SpatialPoint) => limit === 0 ? point[axis] >= 0 : point[axis] <= 1;
    let start = polygon[polygon.length - 1];
    let startInside = inside(start);
    for (const end of polygon) {
      const endInside = inside(end);
      if (startInside !== endInside) {
        // Interpola a partir do vértice mais próximo da borda para preservar
        // pequenos deslocamentos quando o outro extremo estiver distante.
        const from = Math.abs(start[axis] - limit) < Math.abs(end[axis] - limit) ? start : end;
        const to = from === start ? end : start;
        const fraction = (limit - from[axis]) / (to[axis] - from[axis]);
        clipped.push(axis === 'x'
          ? finitePoint(limit, from.y + (to.y - from.y) * fraction)
          : finitePoint(from.x + (to.x - from.x) * fraction, limit));
      }
      if (endInside) {
        clipped.push(end);
      }
      start = end;
      startInside = endInside;
    }
    polygon = clipped;
  }
  return polygon;
}

export function getTextVisibility(vertices: SpatialQuadrilateral): NormalizedPdfTextBounds {
  const unclippedBounds = boundsOf(vertices);
  if (!hasArea(vertices)) {
    return { kind: 'DEGENERATE' };
  }

  const { minX, minY, maxX, maxY } = unclippedBounds;
  const inside = minX >= 0 && minY >= 0 && maxX <= 1 && maxY <= 1;
  const visible = inside ? vertices : clipToPage(vertices);
  if (!hasArea(visible)) {
    return {
      kind: 'APPROXIMATE',
      vertices,
      unclippedBounds,
      visibility: visible.length === 0 ? 'OUTSIDE' : 'TOUCHING',
      visibleBounds: null,
      withinBoundaryTolerance: false,
    };
  }

  const epsilon = LIMITS.GEOMETRY_EPSILON;
  const withinBoundaryTolerance = !inside &&
    minX >= -epsilon && minY >= -epsilon && maxX <= 1 + epsilon && maxY <= 1 + epsilon;
  const clipped = inside ? unclippedBounds : boundsOf(visible);
  return {
    kind: 'APPROXIMATE',
    vertices,
    unclippedBounds,
    visibility: inside || withinBoundaryTolerance ? 'INSIDE' : 'PARTIAL',
    visibleBounds: {
      x: clipped.minX,
      y: clipped.minY,
      width: clipped.maxX - clipped.minX,
      height: clipped.maxY - clipped.minY,
    },
    withinBoundaryTolerance,
  };
}
