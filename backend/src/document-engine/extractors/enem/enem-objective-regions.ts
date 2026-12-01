import type { DocumentLayout, DocumentRegionReference } from '../../contracts/index.ts';
import { validateDocumentLayout } from '../../validators/index.ts';
import type { SharedContextLine } from '../../segmentation/index.ts';
import { EnemDetectionError } from './enem-detection.types.ts';

const visualTypes = new Set(['IMAGE', 'CHART', 'TABLE', 'FORMULA']);

export interface EnemRegionLink {
  readonly reference: DocumentRegionReference;
  readonly visual: boolean;
}

interface BlockRegions {
  readonly requiresOcr: boolean;
  readonly visual: boolean;
  readonly regions: readonly EnemRegionLink[];
}

export function indexObjectiveRegions(documentId: string, layout: DocumentLayout | undefined) {
  const pages = new Map<number, {
    readonly blocks: ReadonlyMap<string, string>;
    readonly regions: ReadonlyMap<string, readonly EnemRegionLink[]>;
    readonly visualBlocks: ReadonlySet<string>;
    readonly requiresOcr: boolean;
  }>();
  if (layout) {
    const result = validateDocumentLayout(layout);
    if (!result.success || result.data.sourceDocumentId !== documentId) throw new EnemDetectionError('INVALID_LAYOUT');
    for (const page of result.data.pages) {
      const regions = new Map<string, EnemRegionLink[]>();
      const visualBlocks = new Set<string>();
      for (const region of page.regions) {
        const reference = { sourceDocumentId: documentId, pageNumber: page.pageNumber, regionId: region.id,
          boundingBox: region.boundingBox };
        const visual = visualTypes.has(region.type) || region.visualAssetIds.length > 0;
        for (const id of region.textBlockIds) {
          const attached = regions.get(id) ?? [];
          attached.push({ reference, visual });
          regions.set(id, attached);
          if (visual) visualBlocks.add(id);
        }
      }
      pages.set(page.pageNumber, { regions, visualBlocks, requiresOcr: page.requiresOcr,
        blocks: new Map(page.textBlocks.map(block => [block.id, block.text])) });
    }
  }
  const cache = new WeakMap<SharedContextLine['unit']['entry']['block'], BlockRegions>();
  return (line: SharedContextLine): BlockRegions => {
    const block = line.unit.entry.block;
    const cached = cache.get(block);
    if (cached) return cached;
    const page = pages.get(block.pageNumber);
    const matches = page !== undefined && page.blocks.get(block.id) === block.text;
    const found = {
      requiresOcr: page?.requiresOcr ?? false,
      visual: matches && page.visualBlocks.has(block.id),
      regions: matches ? page.regions.get(block.id) ?? [] : [],
    };
    cache.set(block, found);
    return found;
  };
}
