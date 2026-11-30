import type { NormalizedPdfTextItem, SpatialPoint, UnclippedSpatialBounds } from './pdf-spatial-normalization.types.ts';
import type { ReconstructedPdfTextGeometry } from './pdf-text-reconstruction.types.ts';

// Faixas provisórias de 3° mantêm as buscas pequenas e evitam misturar eixos
// incompatíveis. O enquadramento angular não substitui a linha de base.
const ANGLE_STEP = Math.PI / 60;
const ANGLE_BUCKETS = 120;
const MAX_CANDIDATES = 24;

export interface MetricFrame {
  readonly along: SpatialPoint;
  readonly across: SpatialPoint;
}

export interface MeasuredBaseline {
  readonly item: NormalizedPdfTextItem;
  readonly start: SpatialPoint;
  readonly end: SpatialPoint;
  readonly angle: number;
  readonly frame: MetricFrame;
}

export interface MeasuredTextItem extends MeasuredBaseline {
  readonly height: number;
  readonly vertices: readonly SpatialPoint[] | null;
  readonly direction: 'ltr' | 'rtl';
}

export function angleBucket(angle: number): number {
  return (Math.round(angle / ANGLE_STEP) + ANGLE_BUCKETS) % ANGLE_BUCKETS;
}

export function frameAt(angle: number): MetricFrame {
  const x = Math.cos(angle);
  const y = Math.sin(angle);
  return { along: { x, y }, across: { x: -y, y: x } };
}

export function bucketFrame(bucket: number): MetricFrame {
  return frameAt(bucket * ANGLE_STEP);
}

export function dot(point: SpatialPoint, axis: SpatialPoint): number {
  return point.x * axis.x + point.y * axis.y;
}

export function offset(point: SpatialPoint, origin: SpatialPoint, axis: SpatialPoint): number {
  return (point.x - origin.x) * axis.x + (point.y - origin.y) * axis.y;
}

export function overlapsAcross(first: MeasuredTextItem, second: MeasuredTextItem, axis: SpatialPoint): boolean {
  if (!first.vertices || !second.vertices) {
    return true;
  }
  const firstOffsets = first.vertices.map(point => offset(point, first.start, axis));
  const secondOffsets = second.vertices.map(point => offset(point, first.start, axis));
  const minFirst = Math.min(...firstOffsets);
  const maxFirst = Math.max(...firstOffsets);
  const minSecond = Math.min(...secondOffsets);
  const maxSecond = Math.max(...secondOffsets);
  const overlap = Math.min(maxFirst, maxSecond) - Math.max(minFirst, minSecond);
  return overlap > 0 && overlap >= 0.45 * Math.min(maxFirst - minFirst, maxSecond - minSecond);
}

/** Grade por potências de dois da altura local. Uma consulta saturada não retorna resultado parcial. */
export class MetricCandidateIndex<T> {
  readonly #cells = new Map<string, Set<T>>();

  insert(value: T, height: number, points: readonly SpatialPoint[]): string[] {
    const level = Math.floor(Math.log2(height));
    const step = 2 ** level;
    const keys = new Set<string>();
    for (const point of points) {
      const key = `${level}:${Math.floor(point.x / step)}:${Math.floor(point.y / step)}`;
      let cell = this.#cells.get(key);
      if (!cell) {
        cell = new Set();
        this.#cells.set(key, cell);
      }
      cell.add(value);
      keys.add(key);
    }
    return [...keys];
  }

  remove(value: T, keys: readonly string[]): void {
    for (const key of keys) {
      const cell = this.#cells.get(key);
      cell?.delete(value);
      if (cell?.size === 0) {
        this.#cells.delete(key);
      }
    }
  }

  find(point: SpatialPoint, height: number, xRadius: number, yRadius: number): readonly T[] | null {
    const level = Math.floor(Math.log2(height));
    const found = new Set<T>();
    // As razões de altura admitidas nos agrupamentos são menores que dois.
    for (const band of [level - 1, level, level + 1]) {
      const step = 2 ** band;
      const minX = Math.floor((point.x - xRadius) / step);
      const maxX = Math.floor((point.x + xRadius) / step);
      const minY = Math.floor((point.y - yRadius) / step);
      const maxY = Math.floor((point.y + yRadius) / step);
      if (![minX, maxX, minY, maxY].every(Number.isSafeInteger)) {
        return null;
      }
      for (let x = minX; x <= maxX; x++) {
        for (let y = minY; y <= maxY; y++) {
          const cell = this.#cells.get(`${band}:${x}:${y}`);
          if (cell && cell.size > MAX_CANDIDATES) {
            return null;
          }
          if (cell) {
            for (const candidate of cell) {
              found.add(candidate);
              if (found.size > MAX_CANDIDATES) {
                return null;
              }
            }
          }
        }
      }
    }
    return [...found];
  }
}

function union(first: UnclippedSpatialBounds | null, second: UnclippedSpatialBounds): UnclippedSpatialBounds {
  return first ? {
    minX: Math.min(first.minX, second.minX), minY: Math.min(first.minY, second.minY),
    maxX: Math.max(first.maxX, second.maxX), maxY: Math.max(first.maxY, second.maxY),
  } : second;
}

export function itemGeometry(item: NormalizedPdfTextItem): ReconstructedPdfTextGeometry {
  const bounds = item.bounds;
  return bounds.kind === 'APPROXIMATE'
    ? { availability: 'COMPLETE', originalBounds: bounds.unclippedBounds, visibleBounds: bounds.visibleBounds }
    : { availability: 'UNAVAILABLE', originalBounds: null, visibleBounds: null };
}

export function aggregateGeometry<T>(
  parts: readonly T[],
  getGeometry: (part: T) => ReconstructedPdfTextGeometry,
): ReconstructedPdfTextGeometry {
  let originalBounds: UnclippedSpatialBounds | null = null;
  let visible: UnclippedSpatialBounds | null = null;
  let complete = true;
  for (const part of parts) {
    const geometry = getGeometry(part);
    complete &&= geometry.availability === 'COMPLETE';
    if (geometry.originalBounds) {
      originalBounds = union(originalBounds, geometry.originalBounds);
    }
    const box = geometry.visibleBounds;
    if (box) {
      visible = union(visible, { minX: box.x, minY: box.y, maxX: box.x + box.width, maxY: box.y + box.height });
    }
  }
  return {
    availability: originalBounds === null ? 'UNAVAILABLE' : complete ? 'COMPLETE' : 'PARTIAL',
    originalBounds,
    visibleBounds: visible && {
      x: visible.minX, y: visible.minY, width: visible.maxX - visible.minX, height: visible.maxY - visible.minY,
    },
  };
}
