import type { SharedContextLine } from '../../segmentation/index.ts';
import { enemLocation, enemMarkerText } from './enem-detection-input.ts';
import { headingText, readLanguage } from './enem-structure.ts';
import type { EnemLanguageEvidence } from './enem-foreign-language.types.ts';

export function languageEvidence(line: SharedContextLine): EnemLanguageEvidence | null {
  const free = line.pieces.every(({ owner }) => owner.kind === 'UNASSOCIATED');
  const owned = line.pieces.every(({ owner }) => owner.kind === 'STEM' || owner.kind === 'ALTERNATIVE_BODY');
  if (!free && !owned) return null;

  const label = headingText(line, true);
  if (!label) return null;
  const language = readLanguage(label) ??
    (label === 'LINGUA INGLESA' ? 'INGLES' : label === 'LINGUA ESPANHOLA' ? 'ESPANHOL' : null);
  const multiple = /^(?:LINGUA ESTRANGEIRA )?(?:INGLES (?:E|OU) ESPANHOL|ESPANHOL (?:E|OU) INGLES)$/u.test(label);
  if (!language && label !== 'LINGUA ESTRANGEIRA' && label !== 'QUESTOES DE LINGUA ESTRANGEIRA' && !multiple) return null;

  const original = line.unit.line.text;
  const range = { start: original.length - original.trimStart().length, end: original.trimEnd().length };
  return enemMarkerText(original, range) ? { location: enemLocation(line, range),
    kind: !free ? 'OWNED_LABEL' : multiple ? 'LANGUAGE_OPTIONS' : 'HEADING', language } : null;
}
