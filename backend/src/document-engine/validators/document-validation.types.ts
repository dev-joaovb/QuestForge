import type {
  DocumentProfile,
  DocumentExtractionOptions,
} from '../contracts/index.ts';

/**
 * Categorias independentes de transporte HTTP.
 */
export type DocumentValidationCategory =
  | 'STRUCTURAL'
  | 'SEMANTIC'
  | 'REFERENTIAL'
  | 'LIMIT';

export type DocumentValidationSeverity =
  | 'ERROR'
  | 'WARNING';

export type DocumentValidationCode =
  | 'INVALID_STRUCTURE'
  | 'UNKNOWN_PROPERTY'
  | 'INVALID_VALUE'
  | 'LIMIT_EXCEEDED'
  | 'INVALID_GEOMETRY'
  | 'INCONSISTENT_STATE'
  | 'DUPLICATE_IDENTIFIER'
  | 'DUPLICATE_IDENTITY'
  | 'DUPLICATE_POSITION'
  | 'INVALID_ORDER'
  | 'INVALID_REFERENCE'
  | 'SOURCE_DOCUMENT_MISMATCH'
  | 'PROFILE_MISMATCH'
  | 'EXTRACTOR_MISMATCH'
  | 'MISSING_QUESTION_NUMBER'
  | 'INCOMPLETE_QUESTION'
  | 'AMBIGUOUS_QUESTION'
  | 'AMBIGUOUS_ANSWER_KEY_ENTRY'
  | 'UNVERIFIED_EXTERNAL_REFERENCE'
  | 'DIAGNOSTICS_TRUNCATED';

export interface DocumentValidationIssue {
  readonly code: DocumentValidationCode;
  readonly category: DocumentValidationCategory;
  readonly severity: DocumentValidationSeverity;
  readonly path: readonly (string | number)[];
  readonly message: string;
}

/**
 * O contexto é fornecido pelo chamador interno.
 * Não constitui prova de autorização ou autenticidade.
 */
export interface DocumentValidationContext {
  readonly profile?: DocumentProfile;
  readonly options?: DocumentExtractionOptions;
  readonly expectedSourceDocumentId?: string;
  readonly expectedExtractorId?: string;
  readonly expectedExtractorVersion?: string;
}

export type DocumentValidationResult<T> =
  | {
      readonly success: true;
      readonly data: T;
      readonly warnings: readonly DocumentValidationIssue[];
    }
  | {
      readonly success: false;
      readonly errors: readonly DocumentValidationIssue[];
      readonly warnings: readonly DocumentValidationIssue[];
    };
