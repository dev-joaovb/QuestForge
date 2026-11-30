export { PdfSpatialCapture } from './pdf-spatial-capture.ts';
export type { PdfSpatialDocumentLoader, PdfSpatialLoadingTask } from './pdf-spatial-capture.ts';
export { PdfSpatialCaptureError } from './pdf-spatial.types.ts';
export type {
  PdfSpatialCaptureErrorCode,
  PdfSpatialCaptureOptions,
  PdfSpatialDocument,
  PdfSpatialFontStyle,
  PdfSpatialPage,
  PdfSpatialTextItem,
  PdfUserSpace,
  PdfViewportSnapshot,
} from './pdf-spatial.types.ts';
export { normalizePdfSpatialDocument, normalizePdfSpatialPage } from './pdf-spatial-normalization.ts';
export { PdfSpatialNormalizationError } from './pdf-spatial-normalization.types.ts';
export type {
  NormalizedPdfSpatialDocument,
  NormalizedPdfSpatialPage,
  NormalizedPdfTextBounds,
  NormalizedPdfTextItem,
  PdfSpatialNormalizationErrorCode,
  SpatialPoint,
  SpatialQuadrilateral,
  UnclippedSpatialBounds,
} from './pdf-spatial-normalization.types.ts';
