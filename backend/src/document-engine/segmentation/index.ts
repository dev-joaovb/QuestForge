export { segmentPdfQuestions } from './question-segmentation.ts';
export { recognizeMinimalQuestionMarker } from './question-marker-recognizer.ts';
export { QuestionSegmentationError } from './question-segmentation.types.ts';
export type {
  AmbiguousQuestionContent, AmbiguousQuestionLineReason, QuestionCandidateSegment,
  QuestionLineUnit, QuestionMarker, QuestionMarkerContext, QuestionMarkerEvidence, QuestionMarkerRecognition,
  QuestionMarkerRecognizer, QuestionSegmentationDiagnostic, QuestionSegmentationPage, QuestionSegmentEnd,
  QuestionTextRange,
} from './question-segmentation.types.ts';
export { recognizeMinimalAlternativeMarker } from './alternative-marker-recognizer.ts';
export { reconstructPdfAlternatives, reconstructQuestionAlternatives } from './alternative-reconstruction.ts';
export { AlternativeReconstructionError } from './alternative-reconstruction.types.ts';
export type {
  AlternativeCandidate, AlternativeDiagnostic, AlternativeMarker, AlternativeMarkerContext, AlternativeMarkerMatch,
  AlternativeMarkerRecognizer, AlternativeRecognition, AlternativeReconstruction, AlternativeReconstructionPage,
  AlternativeTextPiece,
} from './alternative-reconstruction.types.ts';
export { reconstructPdfCrossPageQuestions } from './cross-page-reconstruction.ts';
export { recognizeCrossPageContinuity } from './cross-page-policy.ts';
export { CrossPageReconstructionError } from './cross-page.types.ts';
export type {
  CrossPageAlternativeAnchor, CrossPageBoundary, CrossPageContinuityStrategy, CrossPageDiagnostic, CrossPageEvidence,
  CrossPageInput, CrossPageLine, CrossPageOwner, CrossPagePage, CrossPageProvenance, CrossPageQuestion, CrossPageQuestionAnchor,
  CrossPageReconstruction, CrossPageStrategyContext, CrossPageTextPiece,
} from './cross-page.types.ts';
export { consolidatePdfSharedContexts } from './shared-context-consolidation.ts';
export { recognizeSharedContext } from './shared-context-recognizer.ts';
export { SharedContextError } from './shared-context.types.ts';
export type {
  SharedContextBoundary, SharedContextCandidate, SharedContextConsolidation, SharedContextDiagnostic,
  SharedContextLine, SharedContextLocation, SharedContextOptions, SharedContextOwner, SharedContextPage,
  SharedContextRecognition, SharedContextRecognitionInput, SharedContextRecognizer, SharedContextReferenceTerm,
  SharedContextTarget,
} from './shared-context.types.ts';
