import type { DocumentDetectionStatus, DocumentLayout, DocumentRegionReference } from '../../contracts/index.ts';
import { validateDocumentDetectionResult, validateDocumentLayout } from '../../validators/index.ts';
import { DOCUMENT_VALIDATION_LIMITS as LIMITS } from '../../validators/document-validation-limits.ts';
import { ENEM_DETECTION_IDENTITY, EnemDetectionError, type EnemEvidence } from './enem-detection.types.ts';

export function buildEnemDetectionContract(
  documentId: string, status: DocumentDetectionStatus, reasons: readonly string[],
  evidence: readonly EnemEvidence[], layout?: DocumentLayout,
) {
  const sources: DocumentRegionReference[] = [];
  let omittedContractSourceCount = 0;
  let validatedLayout: DocumentLayout | undefined;
  if (layout !== undefined) {
    const result = validateDocumentLayout(layout);
    if (!result.success || result.data.sourceDocumentId !== documentId) throw new EnemDetectionError('INVALID_LAYOUT');
    validatedLayout = result.data;

    const locations = new Map<number, Map<string, string>>();
    for (const item of evidence) {
      for (const { pageNumber, blockId, source } of item.locations) {
        const blocks = locations.get(pageNumber) ?? new Map<string, string>();
        blocks.set(blockId, source.unit.entry.block.text);
        locations.set(pageNumber, blocks);
      }
    }
    for (const page of validatedLayout.pages) {
      const blocks = locations.get(page.pageNumber);
      if (!blocks) continue;
      const matching = new Set(page.textBlocks
        .filter(block => blocks.get(block.id) === block.text).map(block => block.id));
      for (const region of page.regions) {
        if (!region.textBlockIds.some(id => matching.has(id))) continue;
        if (sources.length >= LIMITS.MAX_SOURCE_REFERENCES_PER_ENTITY) {
          omittedContractSourceCount++;
        } else {
          sources.push({ sourceDocumentId: documentId, pageNumber: page.pageNumber, regionId: region.id,
            boundingBox: region.boundingBox });
        }
      }
    }
  }
  const result = validateDocumentDetectionResult({ ...ENEM_DETECTION_IDENTITY, status, confidence: null, reasons, sources },
    validatedLayout);
  if (!result.success) throw new EnemDetectionError('INVALID_DETECTION');
  return { detection: result.data, omittedContractSourceCount };
}
