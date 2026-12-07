export { PdfSpatialCapture } from './pdf-spatial-capture.ts';
export { PdfVisualPageCapture, PdfVisualCaptureError, PDF_VISUAL_CAPTURE_LIMITS } from './pdf-visual-page-capture.ts';
export type { CapturedPdfVisualAsset, PdfVisualPageCaptureOptions, PdfVisualPageCaptureResult } from './pdf-visual-page-capture.ts';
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
export { reconstructPdfSpatialTextPage } from './pdf-text-reconstruction.ts';
export { PdfTextReconstructionError } from './pdf-text-reconstruction.types.ts';
export type {
  PdfTextReconstructionDiagnostic,
  PdfTextReconstructionDiagnosticCode,
  PdfTextSeparator,
  ReconstructedPdfTextBlock,
  ReconstructedPdfTextGeometry,
  ReconstructedPdfTextLine,
  ReconstructedPdfTextPage,
  RepresentedPdfTextItem,
  UnassignedPdfTextReason,
} from './pdf-text-reconstruction.types.ts';
export { reconstructPdfReadingOrder } from './pdf-reading-order.ts';
export { PdfReadingLayoutError } from './pdf-reading-layout.types.ts';
export type {
  OrderedPdfReadingBlock, PdfReadingBand, PdfReadingColumn, PdfReadingDiagnostic,
  PdfReadingIssue, PdfReadingPage, UnresolvedPdfReadingBlock,
} from './pdf-reading-layout.types.ts';
export { adaptPdfReadingLayout } from './pdf-reading-contract-adapter.ts';
export type { PdfReadingLayoutAdaptation, PdfReadingLayoutInput } from './pdf-reading-contract-adapter.ts';
