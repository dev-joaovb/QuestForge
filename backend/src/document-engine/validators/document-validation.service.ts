import { types as nodeTypes } from 'node:util';
import { z } from 'zod';

import type {
  DocumentProfile,
  DocumentLayout,
  DocumentDetectionResult,
  DocumentExtractionOptions,
  DocumentExtractionResult,
} from '../contracts/index.ts';

import type {
  DocumentValidationContext,
  DocumentValidationResult,
} from './document-validation.types.ts';

import {
  documentProfileSchema,
} from './document-profile.schema.ts';

import {
  documentLayoutSchema,
} from './document-layout.schema.ts';

import {
  documentDetectionResultSchema,
  documentExtractionOptionsSchema,
  documentExtractionResultSchema,
} from './document-extraction.schema.ts';

import {
  validateDocumentLayoutSemantics,
  validateDocumentLayoutReferences,
  validateDocumentDetectionReferences,
  validateDocumentExtractionSemantics,
  validateDocumentExtractionReferences,
} from './document-integrity.validator.ts';

import {
  DOCUMENT_VALIDATION_LIMITS as LIMITS,
} from './document-validation-limits.ts';

import {
  isDocumentDate,
  isDocumentAbortSignal,
} from './document-primitives.schema.ts';

import type {
  DocumentValidationIssue,
} from './document-validation.types.ts';

type ValidationPath = readonly (string | number)[];

type PreflightResult =
  | {
      readonly success: true;
    }
  | {
      readonly success: false;
      readonly issue: DocumentValidationIssue;
    };

type PreflightFrame =
  | {
      readonly kind: 'ENTER';
      readonly value: unknown;
      readonly depth: number;
      readonly path: ValidationPath;
    }
  | {
      readonly kind: 'EXIT';
      readonly value: object;
    };

function preflightFailure(
  path: ValidationPath,
  message: string,
  limitExceeded = false,
): PreflightResult {
  return {
    success: false,
    issue: {
      code: limitExceeded
        ? 'LIMIT_EXCEEDED'
        : 'INVALID_STRUCTURE',
      category: limitExceeded
        ? 'LIMIT'
        : 'STRUCTURAL',
      severity: 'ERROR',
      path,
      message,
    },
  };
}

/**
 * Evita reproduzir nomes arbitrários de propriedades
 * nos diagnósticos retornados.
 */
function safePropertyPath(
  path: ValidationPath,
): ValidationPath {
  return [...path, '<property>'];
}

/**
 * Inspeção preventiva de estruturas documentais.
 *
 * Não substitui a validação dos schemas Zod.
 * Não executa getters nem transforma valores recebidos.
 *
 * Destinada a dados internos e objetos de transporte
 * previamente desserializados.
 */
export function validateDocumentPreflight(
  input: unknown,
): PreflightResult {
  const activeObjects = new WeakSet<object>();

  const stack: PreflightFrame[] = [
    {
      kind: 'ENTER',
      value: input,
      depth: 0,
      path: [],
    },
  ];

  let visitedNodes = 0;
  let pendingNodes = 1;
  let totalTextChars = 0;

  function exceedsNodeBudget(
    additionalNodes: number,
  ): boolean {
    return (
      visitedNodes +
      pendingNodes +
      additionalNodes >
      LIMITS.MAX_AGGREGATE_NODES
    );
  }

  try {
    while (stack.length > 0) {
      const frame = stack.pop()!;

      if (frame.kind === 'EXIT') {
        activeObjects.delete(frame.value);
        continue;
      }

      pendingNodes--;
      visitedNodes++;

      const { value, depth, path } = frame;

      if (visitedNodes > LIMITS.MAX_AGGREGATE_NODES) {
        return preflightFailure(
          path,
          'O limite agregado de elementos foi excedido.',
          true,
        );
      }

      if (depth > LIMITS.MAX_NESTING_DEPTH) {
        return preflightFailure(
          path,
          'O limite de profundidade estrutural foi excedido.',
          true,
        );
      }

      if (typeof value === 'string') {
        if (value.length > LIMITS.MAX_TEXT_LENGTH) {
          return preflightFailure(
            path,
            'O limite individual de texto foi excedido.',
            true,
          );
        }

        totalTextChars += value.length;

        if (
          totalTextChars >
          LIMITS.MAX_AGGREGATE_TEXT_CHARS
        ) {
          return preflightFailure(
            path,
            'O limite agregado de texto foi excedido.',
            true,
          );
        }

        continue;
      }

      if (
        value === null ||
        value === undefined ||
        typeof value === 'boolean'
      ) {
        continue;
      }

      if (typeof value === 'number') {
        if (!Number.isFinite(value)) {
          return preflightFailure(
            path,
            'O valor numérico deve ser finito.',
          );
        }

        continue;
      }

      if (typeof value !== 'object') {
        return preflightFailure(
          path,
          'O tipo de valor não é permitido.',
        );
      }

      if (nodeTypes.isProxy(value)) {
        return preflightFailure(
          path,
          'Objetos Proxy não são permitidos.',
        );
      }

      if (activeObjects.has(value)) {
        return preflightFailure(
          path,
          'Referências circulares não são permitidas.',
        );
      }

      const prototype = Object.getPrototypeOf(value);

      if (prototype === Date.prototype || nodeTypes.isDate(value)) {
        if (!isDocumentDate(value)) {
          return preflightFailure(path, 'A data possui estrutura incompatível.');
        }
        continue;
      }

      if (prototype === AbortSignal.prototype) {
        if (!isDocumentAbortSignal(value)) {
          return preflightFailure(path, 'O sinal possui estrutura incompatível.');
        }
        continue;
      }

      if (Array.isArray(value)) {
        if (prototype !== Array.prototype) {
          return preflightFailure(
            path,
            'O protótipo do array não é permitido.',
          );
        }

        if (exceedsNodeBudget(value.length)) {
          return preflightFailure(
            path,
            'O array excede o orçamento estrutural disponível.',
            true,
          );
        }

        const keys = Reflect.ownKeys(value);

        if (keys.length !== value.length + 1) {
          return preflightFailure(
            path,
            'Arrays esparsos ou com propriedades extras não são permitidos.',
          );
        }

        activeObjects.add(value);

        stack.push({
          kind: 'EXIT',
          value,
        });

        for (
          let index = value.length - 1;
          index >= 0;
          index--
        ) {
          const descriptor =
            Object.getOwnPropertyDescriptor(value, index);

          if (
            descriptor === undefined ||
            !('value' in descriptor) ||
            !descriptor.enumerable
          ) {
            return preflightFailure(
              [...path, index],
              'O elemento do array possui estrutura incompatível.',
            );
          }

          stack.push({
            kind: 'ENTER',
            value: descriptor.value,
            depth: depth + 1,
            path: [...path, index],
          });

          pendingNodes++;
        }

        continue;
      }

      if (
        prototype !== Object.prototype &&
        prototype !== null
      ) {
        return preflightFailure(
          path,
          'O protótipo do objeto não é permitido.',
        );
      }

      const keys = Reflect.ownKeys(value);

      if (exceedsNodeBudget(keys.length)) {
        return preflightFailure(
          path,
          'O objeto excede o orçamento estrutural disponível.',
          true,
        );
      }

      activeObjects.add(value);

      stack.push({
        kind: 'EXIT',
        value,
      });

      for (let index = keys.length - 1; index >= 0; index--) {
        const key = keys[index];

        if (
          typeof key !== 'string' ||
          key === '__proto__' ||
          key === 'prototype' ||
          key === 'constructor'
        ) {
          return preflightFailure(
            safePropertyPath(path),
            'O objeto possui uma propriedade não permitida.',
          );
        }

        if (key.length > LIMITS.MAX_IDENTIFIER_LENGTH) {
          return preflightFailure(
            safePropertyPath(path),
            'O nome da propriedade excede o limite permitido.',
            true,
          );
        }

        totalTextChars += key.length;

        if (
          totalTextChars >
          LIMITS.MAX_AGGREGATE_TEXT_CHARS
        ) {
          return preflightFailure(
            safePropertyPath(path),
            'O limite agregado de texto foi excedido.',
            true,
          );
        }

        const descriptor =
          Object.getOwnPropertyDescriptor(value, key);

        if (
          descriptor === undefined ||
          !('value' in descriptor) ||
          !descriptor.enumerable
        ) {
          return preflightFailure(
            safePropertyPath(path),
            'Propriedades acessoras ou ocultas não são permitidas.',
          );
        }

        stack.push({
          kind: 'ENTER',
          value: descriptor.value,
          depth: depth + 1,
          path: safePropertyPath(path),
        });

        pendingNodes++;
      }
    }
  } catch {
    return preflightFailure(
      [],
      'Não foi possível inspecionar a estrutura documental.',
    );
  }

  return { success: true };
}

/**
 * Verifica a quantidade acumulada de entradas de gabarito
 * antes do parsing completo.
 *
 * Deve ser executada após o preflight estrutural.
 * Tipos incompatíveis serão rejeitados pelo schema Zod.
 */
function validateAggregateAnswerKeyItems(
  input: unknown,
): PreflightResult {
  if (
    typeof input !== 'object' ||
    input === null
  ) {
    return { success: true };
  }

  const answerKeys =
    Object.getOwnPropertyDescriptor(input, 'answerKeys')
      ?.value;

  if (!Array.isArray(answerKeys)) {
    return { success: true };
  }

  if (answerKeys.length > LIMITS.MAX_ANSWER_KEYS) {
    return preflightFailure(
      ['answerKeys'],
      'A quantidade de gabaritos excede o limite permitido.',
      true,
    );
  }

  let totalItems = 0;

  for (const answerKey of answerKeys) {
    if (
      typeof answerKey !== 'object' ||
      answerKey === null
    ) {
      continue;
    }

    const entries =
      Object.getOwnPropertyDescriptor(answerKey, 'entries')
        ?.value;

    if (!Array.isArray(entries)) {
      continue;
    }

    totalItems += entries.length;

    if (totalItems > LIMITS.MAX_ANSWER_KEY_ITEMS) {
      return preflightFailure(
        ['answerKeys'],
        'O limite agregado de entradas de gabarito foi excedido.',
        true,
      );
    }
  }

  return { success: true };
}

/**
 * Proteção específica para resultados de extração.
 */
export function validateDocumentExtractionPreflight(
  input: unknown,
): PreflightResult {
  const structural = validateDocumentPreflight(input);

  if (!structural.success) {
    return structural;
  }

  return validateAggregateAnswerKeyItems(input);
}

/**
 * Converte diagnósticos do Zod sem reproduzir
 * mensagens ou valores arbitrários da entrada.
 */
function mapSchemaIssue(
  issue: z.ZodIssue,
): DocumentValidationIssue {
  const path: ValidationPath = issue.path.map(
    (segment) => {
      if (typeof segment === 'number') {
        return segment;
      }

      return '<property>';
    },
  );

  switch (issue.code) {
    case 'unrecognized_keys':
      return {
        code: 'UNKNOWN_PROPERTY',
        category: 'STRUCTURAL',
        severity: 'ERROR',
        path,
        message: 'A estrutura contém propriedades não permitidas.',
      };

    case 'too_big':
      return {
        code: 'LIMIT_EXCEEDED',
        category: 'LIMIT',
        severity: 'ERROR',
        path,
        message: 'O valor excede o limite permitido pelo schema.',
      };

    case 'invalid_type':
    case 'invalid_union':
      return {
        code: 'INVALID_STRUCTURE',
        category: 'STRUCTURAL',
        severity: 'ERROR',
        path,
        message: 'A estrutura não corresponde ao contrato documental.',
      };

    default:
      return {
        code: 'INVALID_VALUE',
        category: 'STRUCTURAL',
        severity: 'ERROR',
        path,
        message: 'O valor não atende às regras do contrato documental.',
      };
  }
}

/**
 * Consolida os diagnósticos de todas as camadas.
 *
 * Erros possuem prioridade sobre avisos.
 * O limite inclui o aviso de truncamento.
 */
function consolidateDiagnostics(
  issues: readonly DocumentValidationIssue[],
): {
  readonly errors: readonly DocumentValidationIssue[];
  readonly warnings: readonly DocumentValidationIssue[];
} {
  const errors: DocumentValidationIssue[] = [];
  const warnings: DocumentValidationIssue[] = [];

  const capacity =
    LIMITS.MAX_VALIDATION_DIAGNOSTICS - 1;

  let truncated = false;

  for (const issue of issues) {
    if (issue.code === 'DIAGNOSTICS_TRUNCATED') {
      truncated = true;
      continue;
    }

    if (errors.length + warnings.length < capacity) {
      if (issue.severity === 'ERROR') {
        errors.push(issue);
      } else {
        warnings.push(issue);
      }

      continue;
    }

    truncated = true;

    if (
      issue.severity === 'ERROR' &&
      warnings.length > 0
    ) {
      warnings.pop();
      errors.push(issue);
    }
  }

  if (truncated) {
    warnings.push({
      code: 'DIAGNOSTICS_TRUNCATED',
      category: 'LIMIT',
      severity: 'WARNING',
      path: [],
      message: 'O limite global de diagnósticos foi atingido.',
    });
  }

  return { errors, warnings };
}

function validationFailure<T>(
  issue: DocumentValidationIssue,
): DocumentValidationResult<T> {
  return {
    success: false,
    errors: [issue],
    warnings: [],
  };
}

type IntegrityCheck<T> = (
  data: T,
) => readonly DocumentValidationIssue[];

/**
 * Pipeline comum:
 *
 * 1. Proteção preventiva de recursos.
 * 2. Validação estrutural.
 * 3. Validação de integridade.
 * 4. Consolidação dos diagnósticos.
 *
 * Não modifica os objetos recebidos.
 */
function validateWithSchema<T>(
  input: unknown,
  schema: z.ZodType<T>,
  integrityChecks: readonly IntegrityCheck<T>[] = [],
  preflight: (
    input: unknown,
  ) => PreflightResult = validateDocumentPreflight,
): DocumentValidationResult<T> {
  try {
    const preliminary = preflight(input);

    if (!preliminary.success) {
      return validationFailure<T>(
        preliminary.issue,
      );
    }

    const parsed = schema.safeParse(input);

    if (!parsed.success) {
      const rawIssues = parsed.error.issues;

      const issues = rawIssues
        .slice(0, LIMITS.MAX_VALIDATION_DIAGNOSTICS)
        .map(mapSchemaIssue);

      if (
        rawIssues.length >
        LIMITS.MAX_VALIDATION_DIAGNOSTICS
      ) {
        issues.push({
          code: 'DIAGNOSTICS_TRUNCATED',
          category: 'LIMIT',
          severity: 'WARNING',
          path: [],
          message: 'O limite de diagnósticos estruturais foi atingido.',
        });
      }

      const diagnostics =
        consolidateDiagnostics(issues);

      return {
        success: false,
        errors: diagnostics.errors,
        warnings: diagnostics.warnings,
      };
    }

    const issues: DocumentValidationIssue[] = [];

    for (const check of integrityChecks) {
      issues.push(...check(parsed.data));
    }

    const diagnostics =
      consolidateDiagnostics(issues);

    if (diagnostics.errors.length > 0) {
      return {
        success: false,
        errors: diagnostics.errors,
        warnings: diagnostics.warnings,
      };
    }

    return {
      success: true,
      data: parsed.data,
      warnings: diagnostics.warnings,
    };
  } catch {
    return validationFailure<T>({
      code: 'INVALID_STRUCTURE',
      category: 'STRUCTURAL',
      severity: 'ERROR',
      path: [],
      message: 'Não foi possível concluir a validação documental.',
    });
  }
}

/**
 * Valida a estrutura de um perfil documental.
 */
export function validateDocumentProfile(
  input: unknown,
): DocumentValidationResult<DocumentProfile> {
  return validateWithSchema(
    input,
    documentProfileSchema,
  );
}

/**
 * Valida o layout e seus relacionamentos locais.
 */
export function validateDocumentLayout(
  input: unknown,
): DocumentValidationResult<DocumentLayout> {
  return validateWithSchema(
    input,
    documentLayoutSchema,
    [
      validateDocumentLayoutSemantics,
      validateDocumentLayoutReferences,
    ],
  );
}

/**
 * Valida a detecção de um formato documental.
 *
 * Quando um layout previamente validado é fornecido,
 * verifica também as referências das evidências.
 */
export function validateDocumentDetectionResult(
  input: unknown,
  layout?: DocumentLayout,
): DocumentValidationResult<DocumentDetectionResult> {
  return validateWithSchema(
    input,
    documentDetectionResultSchema,
    [
      (detection) => {
        if (layout !== undefined) {
          return validateDocumentDetectionReferences(
            detection,
            layout,
          );
        }

        if (detection.sources.length === 0) {
          return [];
        }

        return [{
          code: 'UNVERIFIED_EXTERNAL_REFERENCE',
          category: 'REFERENTIAL',
          severity: 'WARNING',
          path: ['sources'],
          message: 'As evidências exigem um layout para validação referencial.',
        }];
      },
    ],
  );
}

/**
 * Valida configurações internas de extração.
 */
export function validateDocumentExtractionOptions(
  input: unknown,
): DocumentValidationResult<DocumentExtractionOptions> {
  return validateWithSchema(
    input,
    documentExtractionOptionsSchema,
  );
}

/**
 * Valida um resultado completo de extração documental.
 *
 * O contexto opcional deve ser fornecido por um
 * chamador confiável e previamente validado.
 *
 * Um resultado válido não representa autorização
 * de publicação nem comprovação de fidelidade.
 */
export function validateDocumentExtractionResult(
  input: unknown,
  context?: DocumentValidationContext,
): DocumentValidationResult<DocumentExtractionResult> {
  return validateWithSchema(
    input,
    documentExtractionResultSchema,
    [
      validateDocumentExtractionSemantics,
      (result) => validateDocumentExtractionReferences(
        result,
        context,
      ),
    ],
    validateDocumentExtractionPreflight,
  );
}
