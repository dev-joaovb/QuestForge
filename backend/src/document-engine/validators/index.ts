/**
 * Interface pública da validação documental.
 *
 * Os consumidores devem utilizar o serviço,
 * garantindo a execução das proteções preventivas
 * antes dos schemas e das verificações de integridade.
 */

export {
  DOCUMENT_VALIDATION_LIMITS,
} from './document-validation-limits.ts';

export type * from './document-validation.types.ts';

export {
  validateDocumentProfile,
  validateDocumentLayout,
  validateDocumentDetectionResult,
  validateDocumentExtractionOptions,
  validateDocumentExtractionResult,
} from './document-validation.service.ts';
