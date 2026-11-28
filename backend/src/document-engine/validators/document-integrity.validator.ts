import type {
  BoundingBox,
  DocumentRegion,
  DocumentRegionReference,
  DocumentDetectionResult,
  DocumentLayout,
  DocumentContentFragment,
  DocumentQuestionDraft,
  DocumentQuestionIdentity,
  DocumentAnswerKeyDraft,
  DocumentExtractionResult,
} from '../contracts/index.ts';

import type {
  DocumentValidationCategory,
  DocumentValidationContext,
  DocumentValidationIssue,
  DocumentValidationCode,
  DocumentValidationSeverity,
} from './document-validation.types.ts';

import {
  DOCUMENT_VALIDATION_LIMITS as LIMITS,
} from './document-validation-limits.ts';

type ValidationPath = readonly (string | number)[];

type ReportIssue = (
  code: DocumentValidationCode,
  severity: DocumentValidationSeverity,
  path: ValidationPath,
  message: string,
) => void;

/**
 * Coletor limitado de diagnósticos sem reprodução
 * de valores documentais recebidos.
 *
 * Erros possuem prioridade sobre avisos quando
 * a capacidade de armazenamento é atingida.
 */
function createSemanticDiagnostics(
  category: DocumentValidationCategory = 'SEMANTIC',
) {
  const errors: DocumentValidationIssue[] = [];
  const warnings: DocumentValidationIssue[] = [];

  let truncated = false;

  // Reserva uma posição para o aviso de truncamento.
  const capacity = LIMITS.MAX_VALIDATION_DIAGNOSTICS - 1;

  const report: ReportIssue = (
    code,
    severity,
    path,
    message,
  ) => {
    const issue: DocumentValidationIssue = {
      code,
      category,
      severity,
      path,
      message,
    };

    if (errors.length + warnings.length < capacity) {
      if (severity === 'ERROR') {
        errors.push(issue);
      } else {
        warnings.push(issue);
      }

      return;
    }

    truncated = true;

    if (severity === 'ERROR' && warnings.length > 0) {
      warnings.pop();
      errors.push(issue);
    }
  };

  function finish(): readonly DocumentValidationIssue[] {
    const diagnostics = [...errors, ...warnings];

    if (truncated) {
      diagnostics.push({
        code: 'DIAGNOSTICS_TRUNCATED',
        category: 'LIMIT',
        severity: 'WARNING',
        path: [],
        message: 'O limite de diagnósticos retornados foi atingido.',
      });
    }

    return diagnostics;
  }

  return { report, finish };
}

/**
 * Identidades contextuais são comparadas sem normalização.
 * A serialização da tupla evita colisões entre delimitadores.
 */
function identityKey(
  identity: DocumentQuestionIdentity,
): string | null {
  if (identity.originalNumber === null) {
    return null;
  }

  return JSON.stringify([
    identity.originalNumber,
    identity.scope,
  ]);
}

function hasText(value: string | null): boolean {
  return value !== null && value.trim().length > 0;
}

/**
 * A sequência é validada sem ordenar ou modificar
 * os fragmentos recebidos.
 *
 * Lacunas de posição são permitidas em rascunhos.
 */
function validateFragmentOrder(
  fragments: readonly DocumentContentFragment[],
  path: ValidationPath,
  report: ReportIssue,
): void {
  const positions = new Set<number>();
  let previousPosition = 0;

  fragments.forEach((fragment, index) => {
    const positionPath = [...path, index, 'position'];

    if (positions.has(fragment.position)) {
      report(
        'DUPLICATE_POSITION',
        'ERROR',
        positionPath,
        'A posição do fragmento está duplicada.',
      );
    } else if (fragment.position < previousPosition) {
      report(
        'INVALID_ORDER',
        'ERROR',
        positionPath,
        'Os fragmentos devem preservar a ordem crescente.',
      );
    }

    positions.add(fragment.position);
    previousPosition = fragment.position;
  });
}

function validateLayout(
  layout: DocumentLayout,
  path: ValidationPath,
  report: ReportIssue,
): void {
  if (layout.pageCount !== layout.pages.length) {
    report(
      'INCONSISTENT_STATE',
      'ERROR',
      [...path, 'pageCount'],
      'A quantidade declarada de páginas não corresponde ao layout.',
    );
  }

  layout.pages.forEach((page, pageIndex) => {
    const pagePath = [...path, 'pages', pageIndex];

    if (page.pageNumber !== pageIndex + 1) {
      report(
        'INVALID_ORDER',
        'ERROR',
        [...pagePath, 'pageNumber'],
        'As páginas devem possuir numeração sequencial iniciada em um.',
      );
    }

    const collections = [
      {
        name: 'textBlocks',
        items: page.textBlocks,
      },
      {
        name: 'regions',
        items: page.regions,
      },
    ] as const;

    for (const collection of collections) {
      const readingOrders = new Set<number>();

      collection.items.forEach((item, itemIndex) => {
        const itemPath = [
          ...pagePath,
          collection.name,
          itemIndex,
        ];

        if (readingOrders.has(item.readingOrder)) {
          report(
            'DUPLICATE_POSITION',
            'ERROR',
            [...itemPath, 'readingOrder'],
            'A ordem de leitura está duplicada no escopo da página.',
          );
        }

        readingOrders.add(item.readingOrder);

        if (
          page.columnCount !== null &&
          item.columnIndex !== null &&
          item.columnIndex >= page.columnCount
        ) {
          report(
            'INVALID_VALUE',
            'ERROR',
            [...itemPath, 'columnIndex'],
            'O índice de coluna excede a quantidade declarada.',
          );
        }
      });
    }
  });
}

function validateQuestion(
  question: DocumentQuestionDraft,
  path: ValidationPath,
  report: ReportIssue,
): void {
  validateFragmentOrder(
    question.content,
    [...path, 'content'],
    report,
  );

  const complete = question.structureStatus === 'COMPLETE';

  if (question.identity.originalNumber === null) {
    report(
      'MISSING_QUESTION_NUMBER',
      'WARNING',
      [...path, 'identity', 'originalNumber'],
      'A numeração da questão requer revisão humana.',
    );
  }

  if (question.structureStatus === 'INCOMPLETE') {
    report(
      'INCOMPLETE_QUESTION',
      'WARNING',
      [...path, 'structureStatus'],
      'A questão possui estrutura incompleta.',
    );
  }

  if (question.structureStatus === 'AMBIGUOUS') {
    report(
      'AMBIGUOUS_QUESTION',
      'WARNING',
      [...path, 'structureStatus'],
      'A estrutura da questão requer revisão humana.',
    );
  }

  if (complete && question.type === 'UNKNOWN') {
    report(
      'INCONSISTENT_STATE',
      'ERROR',
      [...path, 'type'],
      'Uma questão de tipo desconhecido não pode ser completa.',
    );
  }

  if (
    complete &&
    !hasText(question.statement) &&
    question.content.length === 0 &&
    question.sharedContextIds.length === 0
  ) {
    report(
      'INCONSISTENT_STATE',
      'ERROR',
      [...path, 'statement'],
      'Uma questão completa deve possuir conteúdo identificável.',
    );
  }

  const requiresAlternatives =
    question.type === 'MULTIPLE_CHOICE' ||
    question.type === 'MULTIPLE_SELECT';

  if (
    complete &&
    requiresAlternatives &&
    question.alternatives.length < 2
  ) {
    report(
      'INCONSISTENT_STATE',
      'ERROR',
      [...path, 'alternatives'],
      'Uma questão de seleção completa deve possuir alternativas suficientes.',
    );
  }

  const positions = new Set<number>();
  const labels = new Set<string>();

  question.alternatives.forEach((alternative, index) => {
    const alternativePath = [...path, 'alternatives', index];

    validateFragmentOrder(
      alternative.content,
      [...alternativePath, 'content'],
      report,
    );

    if (positions.has(alternative.position)) {
      report(
        'DUPLICATE_POSITION',
        'ERROR',
        [...alternativePath, 'position'],
        'A posição da alternativa está duplicada.',
      );
    }

    positions.add(alternative.position);

    if (alternative.letter !== null) {
      if (labels.has(alternative.letter)) {
        report(
          'DUPLICATE_IDENTITY',
          complete ? 'ERROR' : 'WARNING',
          [...alternativePath, 'letter'],
          'O identificador da alternativa está duplicado.',
        );
      }

      labels.add(alternative.letter);
    } else if (complete && requiresAlternatives) {
      report(
        'INCONSISTENT_STATE',
        'ERROR',
        [...alternativePath, 'letter'],
        'Uma alternativa de seleção completa deve possuir identificador.',
      );
    }

    if (
      complete &&
      !hasText(alternative.text) &&
      alternative.content.length === 0
    ) {
      report(
        'INCONSISTENT_STATE',
        'ERROR',
        [...alternativePath, 'content'],
        'Uma alternativa completa deve possuir conteúdo textual ou visual.',
      );
    }
  });
}

function validateAnswerKey(
  answerKey: DocumentAnswerKeyDraft,
  path: ValidationPath,
  report: ReportIssue,
): void {
  const identities = new Set<string>();

  answerKey.entries.forEach((entry, index) => {
    const entryPath = [...path, 'entries', index];

    if (
      entry.status === 'IDENTIFIED' &&
      (
        entry.answer === null ||
        entry.questionIdentity.originalNumber === null
      )
    ) {
      report(
        'INCONSISTENT_STATE',
        'ERROR',
        [...entryPath, 'status'],
        'Uma entrada identificada exige número de questão e resposta.',
      );
    }

    if (
      entry.status === 'ANNULLED' &&
      entry.answer !== null
    ) {
      report(
        'INCONSISTENT_STATE',
        'ERROR',
        [...entryPath, 'answer'],
        'Uma entrada anulada não pode possuir resposta atual.',
      );
    }

    if (
      entry.status === 'NEEDS_REVIEW' ||
      entry.questionIdentity.originalNumber === null
    ) {
      report(
        'AMBIGUOUS_ANSWER_KEY_ENTRY',
        'WARNING',
        entryPath,
        'A entrada do gabarito requer revisão humana.',
      );
    }

    const key = identityKey(entry.questionIdentity);

    if (key !== null) {
      if (identities.has(key)) {
        report(
          'DUPLICATE_IDENTITY',
          'WARNING',
          [...entryPath, 'questionIdentity'],
          'A identidade contextual está repetida no gabarito.',
        );
      }

      identities.add(key);
    }
  });
}

/**
 * Recebe exclusivamente layouts previamente validados
 * pela camada estrutural.
 */
export function validateDocumentLayoutSemantics(
  layout: DocumentLayout,
): readonly DocumentValidationIssue[] {
  const diagnostics = createSemanticDiagnostics();

  validateLayout(layout, [], diagnostics.report);

  return diagnostics.finish();
}

/**
 * Recebe exclusivamente resultados previamente validados
 * pelos schemas estruturais.
 *
 * Avisos preservam inconsistências recuperáveis.
 * Erros representam contradições estruturais ou semânticas.
 */
export function validateDocumentExtractionSemantics(
  result: DocumentExtractionResult,
): readonly DocumentValidationIssue[] {
  const diagnostics = createSemanticDiagnostics();
  const { report } = diagnostics;

  validateLayout(result.layout, ['layout'], report);

  const identities = new Set<string>();

  result.questions.forEach((question, index) => {
    const path = ['questions', index] as const;

    validateQuestion(question, path, report);

    const key = identityKey(question.identity);

    if (key !== null) {
      if (identities.has(key)) {
        report(
          'DUPLICATE_IDENTITY',
          'WARNING',
          [...path, 'identity'],
          'A identidade contextual da questão está duplicada.',
        );
      }

      identities.add(key);
    }
  });

  result.sharedContexts.forEach((context, index) => {
    validateFragmentOrder(
      context.content,
      ['sharedContexts', index, 'content'],
      report,
    );
  });

  result.answerKeys.forEach((answerKey, index) => {
    validateAnswerKey(
      answerKey,
      ['answerKeys', index],
      report,
    );
  });

  return diagnostics.finish();
}

/**
 * Cria um índice de entidades sem sobrescrever identificadores
 * duplicados. A duplicidade é registrada como erro.
 */
function indexEntities<T extends { readonly id: string }>(
  entities: readonly T[],
  path: ValidationPath,
  report: ReportIssue,
): Map<string, T> {
  const index = new Map<string, T>();

  entities.forEach((entity, position) => {
    if (index.has(entity.id)) {
      report(
        'DUPLICATE_IDENTIFIER',
        'ERROR',
        [...path, position, 'id'],
        'O identificador da entidade está duplicado.',
      );

      return;
    }

    index.set(entity.id, entity);
  });

  return index;
}

/**
 * Verifica associações sem buscas repetitivas em arrays.
 */
function validateIdentifierLinks<T>(
  identifiers: readonly string[],
  index: ReadonlyMap<string, T> | undefined,
  path: ValidationPath,
  report: ReportIssue,
): void {
  const seen = new Set<string>();

  identifiers.forEach((identifier, position) => {
    if (seen.has(identifier)) {
      report(
        'DUPLICATE_IDENTIFIER',
        'ERROR',
        [...path, position],
        'A associação contém um identificador duplicado.',
      );
      return;
    }

    seen.add(identifier);

    if (index !== undefined && !index.has(identifier)) {
      report(
        'INVALID_REFERENCE',
        'ERROR',
        [...path, position],
        'A entidade referenciada não existe no escopo esperado.',
      );
    }
  });
}

function boundingBoxesMatch(
  first: BoundingBox,
  second: BoundingBox,
): boolean {
  const epsilon = LIMITS.GEOMETRY_EPSILON;

  return (
    Math.abs(first.x - second.x) <= epsilon &&
    Math.abs(first.y - second.y) <= epsilon &&
    Math.abs(first.width - second.width) <= epsilon &&
    Math.abs(first.height - second.height) <= epsilon
  );
}

interface DocumentReferenceIndex {
  readonly sourceDocumentId: string;
  readonly pages: ReadonlyMap<
    number,
    ReadonlyMap<string, DocumentRegion>
  >;
}

/**
 * Blocos e regiões possuem identificadores locais à página.
 * Elementos visuais são resolvidos no resultado de extração.
 */
function buildLayoutReferenceIndex(
  layout: DocumentLayout,
  path: ValidationPath,
  report: ReportIssue,
  visualAssets?: ReadonlyMap<string, unknown>,
): DocumentReferenceIndex {
  const pages = new Map<
    number,
    ReadonlyMap<string, DocumentRegion>
  >();

  layout.pages.forEach((page, pageIndex) => {
    const pagePath = [...path, 'pages', pageIndex];

    const blocks = indexEntities(
      page.textBlocks,
      [...pagePath, 'textBlocks'],
      report,
    );

    const regions = indexEntities(
      page.regions,
      [...pagePath, 'regions'],
      report,
    );

    if (pages.has(page.pageNumber)) {
      report(
        'DUPLICATE_IDENTIFIER',
        'ERROR',
        [...pagePath, 'pageNumber'],
        'A numeração da página está duplicada.',
      );
    } else {
      pages.set(page.pageNumber, regions);
    }

    page.textBlocks.forEach((block, blockIndex) => {
      if (block.pageNumber !== page.pageNumber) {
        report(
          'INVALID_REFERENCE',
          'ERROR',
          [...pagePath, 'textBlocks', blockIndex, 'pageNumber'],
          'O bloco textual pertence a uma página diferente.',
        );
      }
    });

    page.regions.forEach((region, regionIndex) => {
      const regionPath = [
        ...pagePath,
        'regions',
        regionIndex,
      ];

      if (region.pageNumber !== page.pageNumber) {
        report(
          'INVALID_REFERENCE',
          'ERROR',
          [...regionPath, 'pageNumber'],
          'A região pertence a uma página diferente.',
        );
      }

      validateIdentifierLinks(
        region.textBlockIds,
        blocks,
        [...regionPath, 'textBlockIds'],
        report,
      );

      const visualAssetPath = [...regionPath, 'visualAssetIds'];
      validateIdentifierLinks(
        region.visualAssetIds,
        visualAssets,
        visualAssetPath,
        report,
      );

      if (visualAssets === undefined && region.visualAssetIds.length > 0) {
        report(
          'UNVERIFIED_EXTERNAL_REFERENCE',
          'WARNING',
          visualAssetPath,
          'Os elementos visuais exigem o resultado completo para validação.',
        );
      }
    });
  });

  return {
    sourceDocumentId: layout.sourceDocumentId,
    pages,
  };
}

function validateRegionReference(
  reference: DocumentRegionReference,
  index: DocumentReferenceIndex,
  path: ValidationPath,
  report: ReportIssue,
): void {
  if (reference.sourceDocumentId !== index.sourceDocumentId) {
    report(
      'UNVERIFIED_EXTERNAL_REFERENCE',
      'WARNING',
      [...path, 'sourceDocumentId'],
      'A referência pertence a um documento não disponível para validação.',
    );

    return;
  }

  const regions = index.pages.get(reference.pageNumber);

  if (regions === undefined) {
    report(
      'INVALID_REFERENCE',
      'ERROR',
      [...path, 'pageNumber'],
      'A página referenciada não existe no documento.',
    );

    return;
  }

  const region = regions.get(reference.regionId);

  if (region === undefined) {
    report(
      'INVALID_REFERENCE',
      'ERROR',
      [...path, 'regionId'],
      'A região referenciada não existe na página.',
    );

    return;
  }

  if (!boundingBoxesMatch(
    reference.boundingBox,
    region.boundingBox,
  )) {
    report(
      'INVALID_GEOMETRY',
      'ERROR',
      [...path, 'boundingBox'],
      'As coordenadas não correspondem à região referenciada.',
    );
  }
}

function validateRegionReferences(
  references: readonly DocumentRegionReference[],
  index: DocumentReferenceIndex,
  path: ValidationPath,
  report: ReportIssue,
): void {
  references.forEach((reference, position) => {
    validateRegionReference(
      reference,
      index,
      [...path, position],
      report,
    );
  });
}

function validateSourceDocument(
  sourceDocumentId: string,
  expectedSourceDocumentId: string,
  path: ValidationPath,
  report: ReportIssue,
): void {
  if (sourceDocumentId !== expectedSourceDocumentId) {
    report(
      'SOURCE_DOCUMENT_MISMATCH',
      'ERROR',
      path,
      'A entidade pertence a um documento diferente do resultado.',
    );
  }
}

function validateFragmentReferences(
  fragments: readonly DocumentContentFragment[],
  index: DocumentReferenceIndex,
  visualAssets: ReadonlyMap<string, unknown>,
  path: ValidationPath,
  report: ReportIssue,
): void {
  fragments.forEach((fragment, position) => {
    const fragmentPath = [...path, position];

    validateRegionReferences(
      fragment.sources,
      index,
      [...fragmentPath, 'sources'],
      report,
    );

    if (
      fragment.kind === 'VISUAL' &&
      !visualAssets.has(fragment.visualAssetId)
    ) {
      report(
        'INVALID_REFERENCE',
        'ERROR',
        [...fragmentPath, 'visualAssetId'],
        'O elemento visual do fragmento não existe no resultado.',
      );
    }
  });
}

/**
 * O contexto deve ser fornecido por um chamador confiável.
 * A correspondência não constitui autorização de acesso.
 */
function validateExtractionContext(
  result: DocumentExtractionResult,
  context: DocumentValidationContext,
  report: ReportIssue,
): void {
  if (context.expectedSourceDocumentId !== undefined) {
    validateSourceDocument(
      result.sourceDocumentId,
      context.expectedSourceDocumentId,
      ['sourceDocumentId'],
      report,
    );
  }

  if (context.profile !== undefined) {
    const profile = context.profile;

    if (
      result.profileId !== profile.id ||
      result.profileVersion !== profile.version
    ) {
      report(
        'PROFILE_MISMATCH',
        'ERROR',
        ['profileId'],
        'O resultado não corresponde ao perfil informado.',
      );
    }

    if (result.extractorId !== profile.extractorId) {
      report(
        'EXTRACTOR_MISMATCH',
        'ERROR',
        ['extractorId'],
        'O extrator não corresponde ao perfil informado.',
      );
    }
  }

  if (context.options !== undefined) {
    const options = context.options;

    if (
      result.profileId !== options.profileId ||
      result.profileVersion !== options.profileVersion
    ) {
      report(
        'PROFILE_MISMATCH',
        'ERROR',
        ['profileId'],
        'O perfil não corresponde às configurações de extração.',
      );
    }

    if (result.questions.length > options.maxQuestions) {
      report(
        'LIMIT_EXCEEDED',
        'ERROR',
        ['questions'],
        'A quantidade de questões excede o limite da execução.',
      );
    }
  }

  if (
    context.expectedExtractorId !== undefined &&
    result.extractorId !== context.expectedExtractorId
  ) {
    report(
      'EXTRACTOR_MISMATCH',
      'ERROR',
      ['extractorId'],
      'O resultado não corresponde ao extrator esperado.',
    );
  }

  if (
    context.expectedExtractorVersion !== undefined &&
    result.extractorVersion !== context.expectedExtractorVersion
  ) {
    report(
      'EXTRACTOR_MISMATCH',
      'ERROR',
      ['extractorVersion'],
      'A versão do extrator não corresponde à versão esperada.',
    );
  }
}

/**
 * Validação referencial de um layout isolado.
 * Associações visuais não podem ser confirmadas sem os assets.
 */
export function validateDocumentLayoutReferences(
  layout: DocumentLayout,
): readonly DocumentValidationIssue[] {
  const diagnostics = createSemanticDiagnostics('REFERENTIAL');

  buildLayoutReferenceIndex(
    layout,
    [],
    diagnostics.report,
  );

  return diagnostics.finish();
}

/**
 * Valida evidências de detecção contra um layout conhecido.
 */
export function validateDocumentDetectionReferences(
  detection: DocumentDetectionResult,
  layout: DocumentLayout,
): readonly DocumentValidationIssue[] {
  const diagnostics = createSemanticDiagnostics('REFERENTIAL');

  const index = buildLayoutReferenceIndex(
    layout,
    ['layout'],
    diagnostics.report,
  );

  validateRegionReferences(
    detection.sources,
    index,
    ['sources'],
    diagnostics.report,
  );

  return diagnostics.finish();
}

/**
 * Verifica os relacionamentos internos do resultado.
 * Referências externas não são consideradas verificadas.
 *
 * Recebe dados previamente validados pelos schemas.
 */
export function validateDocumentExtractionReferences(
  result: DocumentExtractionResult,
  context?: DocumentValidationContext,
): readonly DocumentValidationIssue[] {
  const diagnostics = createSemanticDiagnostics('REFERENTIAL');
  const { report } = diagnostics;

  validateSourceDocument(
    result.layout.sourceDocumentId,
    result.sourceDocumentId,
    ['layout', 'sourceDocumentId'],
    report,
  );

  const visualAssets = indexEntities(
    result.visualAssets,
    ['visualAssets'],
    report,
  );

  const sharedContexts = indexEntities(
    result.sharedContexts,
    ['sharedContexts'],
    report,
  );

  const questions = indexEntities(
    result.questions,
    ['questions'],
    report,
  );

  indexEntities(
    result.answerKeys,
    ['answerKeys'],
    report,
  );

  indexEntities(
    result.issues,
    ['issues'],
    report,
  );

  const index = buildLayoutReferenceIndex(
    result.layout,
    ['layout'],
    report,
    visualAssets,
  );

  if (result.metadata !== null) {
    validateRegionReferences(
      result.metadata.sources,
      index,
      ['metadata', 'sources'],
      report,
    );
  }

  result.visualAssets.forEach((asset, position) => {
    validateSourceDocument(
      asset.source.sourceDocumentId,
      result.sourceDocumentId,
      ['visualAssets', position, 'source', 'sourceDocumentId'],
      report,
    );

    validateRegionReference(
      asset.source,
      index,
      ['visualAssets', position, 'source'],
      report,
    );
  });

  result.sharedContexts.forEach((sharedContext, position) => {
    const path = ['sharedContexts', position] as const;

    validateSourceDocument(
      sharedContext.sourceDocumentId,
      result.sourceDocumentId,
      [...path, 'sourceDocumentId'],
      report,
    );

    validateRegionReferences(
      sharedContext.sources,
      index,
      [...path, 'sources'],
      report,
    );

    validateFragmentReferences(
      sharedContext.content,
      index,
      visualAssets,
      [...path, 'content'],
      report,
    );
  });

  result.questions.forEach((question, position) => {
    const path = ['questions', position] as const;

    validateSourceDocument(
      question.sourceDocumentId,
      result.sourceDocumentId,
      [...path, 'sourceDocumentId'],
      report,
    );

    validateRegionReferences(
      question.sources,
      index,
      [...path, 'sources'],
      report,
    );

    validateIdentifierLinks(
      question.sharedContextIds,
      sharedContexts,
      [...path, 'sharedContextIds'],
      report,
    );

    validateFragmentReferences(
      question.content,
      index,
      visualAssets,
      [...path, 'content'],
      report,
    );

    indexEntities(
      question.alternatives,
      [...path, 'alternatives'],
      report,
    );

    question.alternatives.forEach((alternative, alternativeIndex) => {
      const alternativePath = [
        ...path,
        'alternatives',
        alternativeIndex,
      ];

      validateRegionReferences(
        alternative.sources,
        index,
        [...alternativePath, 'sources'],
        report,
      );

      validateFragmentReferences(
        alternative.content,
        index,
        visualAssets,
        [...alternativePath, 'content'],
        report,
      );
    });
  });

  result.answerKeys.forEach((answerKey, position) => {
    const path = ['answerKeys', position] as const;

    validateSourceDocument(
      answerKey.sourceDocumentId,
      result.sourceDocumentId,
      [...path, 'sourceDocumentId'],
      report,
    );

    validateRegionReferences(
      answerKey.sources,
      index,
      [...path, 'sources'],
      report,
    );

    indexEntities(
      answerKey.entries,
      [...path, 'entries'],
      report,
    );

    answerKey.entries.forEach((entry, entryIndex) => {
      validateRegionReferences(
        entry.sources,
        index,
        [...path, 'entries', entryIndex, 'sources'],
        report,
      );
    });
  });

  result.issues.forEach((issue, position) => {
    const path = ['issues', position] as const;

    if (
      issue.questionId !== null &&
      !questions.has(issue.questionId)
    ) {
      report(
        'INVALID_REFERENCE',
        'ERROR',
        [...path, 'questionId'],
        'A questão vinculada à inconsistência não existe.',
      );
    }

    validateRegionReferences(
      issue.sources,
      index,
      [...path, 'sources'],
      report,
    );
  });

  if (context !== undefined) {
    validateExtractionContext(
      result,
      context,
      report,
    );
  }

  return diagnostics.finish();
}
