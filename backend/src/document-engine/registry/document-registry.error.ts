const messages = {
  INVALID_IDENTITY: 'A identidade documental informada é inválida.',
  INVALID_EXTRACTOR: 'Os metadados ou as operações do extrator são inválidos.',
  INVALID_PROFILE: 'O perfil documental é inválido.',
  DUPLICATE_EXTRACTOR: 'Já existe um extrator com essa identidade e versão.',
  DUPLICATE_PROFILE: 'Já existe um perfil com essa identidade e versão.',
  EXTRACTOR_NOT_FOUND: 'O extrator documental não está registrado.',
  EXTRACTOR_VERSION_NOT_FOUND: 'A versão solicitada do extrator não está registrada.',
  AMBIGUOUS_EXTRACTOR_VERSION: 'O extrator possui múltiplas versões registradas.',
  PROFILE_NOT_FOUND: 'O perfil documental não está registrado.',
  PROFILE_VERSION_NOT_FOUND: 'A versão solicitada do perfil não está registrada.',
  PROFILE_DRAFT: 'O perfil documental está em rascunho.',
  PROFILE_DISABLED: 'O perfil documental está desativado.',
  INVALID_EXTRACTION_OPTIONS: 'As opções de extração são inválidas para o modo de seleção.',
  INVALID_DETECTION: 'O resultado de detecção documental é inválido.',
  INCOMPATIBLE_EXTRACTOR: 'O extrator da detecção não corresponde ao perfil documental.',
  DUPLICATE_DETECTION: 'Há mais de um resultado de detecção para o mesmo perfil e versão.',
  AMBIGUOUS_SELECTION: 'As detecções não permitem selecionar um único perfil.',
  NO_COMPATIBLE_CANDIDATES: 'Nenhum candidato operacional apresentou uma detecção de formato confirmada.',
} as const;

export type DocumentRegistryErrorCode = keyof typeof messages;

export class DocumentRegistryError extends Error {
  constructor(readonly code: DocumentRegistryErrorCode) {
    super(messages[code]);
    this.name = 'DocumentRegistryError';
  }
}
