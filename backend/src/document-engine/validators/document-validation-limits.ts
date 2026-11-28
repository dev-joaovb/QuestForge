/**
 * Tetos técnicos iniciais do Document Engine.
 *
 * Estes limites não representam metas de desempenho.
 * Sua adequação deverá ser avaliada com documentos reais.
 */
export const DOCUMENT_VALIDATION_LIMITS = Object.freeze({
  MAX_PAGES: 1_000,
  MAX_QUESTIONS: 500,
  MAX_ANSWER_KEY_ITEMS: 500,
  MAX_ANSWER_KEYS: 500,
  MAX_ALTERNATIVES_PER_QUESTION: 20,
  MAX_TEXT_BLOCKS_PER_PAGE: 5_000,
  MAX_REGIONS_PER_PAGE: 5_000,
  MAX_VISUAL_ASSETS: 2_000,
  MAX_SHARED_CONTEXTS: 500,
  MAX_FRAGMENTS_PER_ENTITY: 1_000,
  MAX_SOURCE_REFERENCES_PER_ENTITY: 1_000,
  MAX_TEXT_LENGTH: 100_000,
  MAX_IDENTIFIER_LENGTH: 128,
  MAX_VERSION_LENGTH: 64,
  MAX_WARNINGS_PER_ENTITY: 100,
  MAX_EXTRACTION_ISSUES: 5_000,
  MAX_TIMEOUT_MS: 300_000,

  // Limites agregados aplicados antes do parsing completo.
  MAX_AGGREGATE_NODES: 250_000,
  MAX_AGGREGATE_TEXT_CHARS: 10_000_000,
  MAX_NESTING_DEPTH: 32,

  // Limita a quantidade de diagnósticos retornados.
  MAX_VALIDATION_DIAGNOSTICS: 500,

  // Tolerância absoluta para coordenadas normalizadas.
  GEOMETRY_EPSILON: 0.000001,
} as const);
