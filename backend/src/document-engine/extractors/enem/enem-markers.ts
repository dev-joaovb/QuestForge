import {
  recognizeMinimalAlternativeMarker, recognizeMinimalQuestionMarker,
  type AlternativeMarkerRecognizer, type QuestionMarkerRecognizer,
} from '../../segmentation/index.ts';

/** Um número avulso permanece disponível como texto da página ou do caderno. */
export const recognizeEnemQuestionMarker: QuestionMarkerRecognizer = context => {
  const marker = recognizeMinimalQuestionMarker(context);
  if (marker.kind === 'NONE' || marker.kind === 'END' || marker.evidence === 'EXPLICIT_END') return marker;
  return marker.evidence === 'NUMERIC_PATTERN' ? { kind: 'NONE' } : marker;
};

/** A política genérica ainda decide se as propostas alinhadas pertencem a uma questão. */
export const recognizeEnemAlternativeMarker: AlternativeMarkerRecognizer = context => {
  const marker = recognizeMinimalAlternativeMarker(context);
  if (!('markers' in marker)) {
    const bare = /^[\t\p{Zs}]*([A-E])[\t\p{Zs}]*$/u.exec(context.text);
    if (marker.kind !== 'NONE' || !bare || context.left === null || context.direction !== 'ltr' ||
        !Number.isFinite(context.viewportAngle) || Math.abs(context.viewportAngle) > Math.PI / 36) return marker;
    const start = context.range.start + bare[0].indexOf(bare[1]);
    const range = { start, end: start + 1 };
    return { kind: 'CANDIDATE', evidence: 'LINE_LABEL',
      markers: [{ range, labelRange: range, format: 'CUSTOM' }] };
  }
  const eligible = marker.markers.filter(({ labelRange }) =>
    /^[A-E]$/iu.test(context.text.slice(labelRange.start - context.range.start, labelRange.end - context.range.start)));
  if (!eligible.length) return { kind: 'NONE' };
  return eligible.length === marker.markers.length ? marker : { kind: 'AMBIGUOUS' };
};
