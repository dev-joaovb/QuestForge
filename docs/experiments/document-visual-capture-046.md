# PR 04.6 — Captura visual espacial

## Implementação nesta fase

`PdfSpatialCapture` aceita uma instância opcional de `PdfVisualPageCapture`. Essa integração usa o mesmo `PDFPageProxy` e o mesmo ciclo sequencial da captura espacial. A configuração sem captura visual mantém o comportamento anterior.

O capturador renderiza uma página por vez, limita a imagem a 2.400 px por dimensão e 4 milhões de pixels, inspeciona posições de imagens e limites vetoriais registrados pelo PDF.js e produz recortes PNG. Imagens incorporadas permanecem classificadas como `IMAGE`; regiões vetoriais recebem `UNKNOWN`, pois a geometria, por si só, não comprova sua semântica. Sem outras regiões observáveis em uma página sem texto digital, a página inteira é preservada como fallback visual.

Em páginas sem texto PDF, a mesma renderização pode ser entregue a um reconhecedor OCR espacial. O adaptador Tesseract lê TSV palavra a palavra, valida as caixas e converte os retângulos do viewport para coordenadas do espaço de usuário PDF usando a transformação inversa da página. A ausência ou falha de OCR mantém a página visual e produz estado parcial no registro de extração; não cria palavras ou coordenadas substitutas.

O ativo conserva também a transformação afim que mapeia o espaço de usuário PDF diretamente para os pixels do recorte, incluindo a rotação/crop do viewport, escala de renderização e deslocamento da região. O adaptador de layout pode receber os ativos capturados e criar regiões com geometria e referência ao ativo. Blocos originados exclusivamente de OCR são identificados como `OCR` e recebem a média das confianças disponíveis. Regiões visuais não recebem associação textual inferida.

## Persistência e limites

`DocumentVisualAssetService` grava os bytes no armazenamento privado MinIO e apenas os metadados no PostgreSQL. Antes da gravação, verifica o checksum do documento contra `PdfDocument`, o checksum e tamanho do ativo, a assinatura e dimensões PNG, a caixa normalizada e os limites de pixels e bytes.

A chave de objeto é determinística por documento, execução, versão de processamento e checksum do ativo. A execução tem identidade composta por documento, perfil, extrator, versões e checksum original. Uma execução concluída é reutilizada. Uma execução concorrente é recusada; uma execução falha ou cancelada pode ser retomada. Os metadados são gravados em transação depois do upload. Se a transação falhar, a execução é marcada como falha e os objetos do próprio run são removidos; a quantidade de objetos cuja remoção falhou fica registrada no resultado.

Os tetos são 128 ativos por página, 2.000 por documento, 8 MiB por ativo, 64 MiB totais, 4 milhões de pixels por ativo, 100.000 operações vetoriais observadas por página e 150 páginas, alinhados aos limites existentes de extração PDF. A execução é sequencial. A memória inclui a imagem temporária da página e, no coordenador de persistência, até 64 MiB de bytes de ativos em espera pela confirmação transacional.

Uma relação com contexto só é persistida quando a referência coincide exatamente com uma região do `DocumentLayout` canônico do mesmo documento. Fontes ausentes, conflitantes ou sem geometria correspondente deixam a relação vazia.

## Limites atuais

Os tipos `UNKNOWN` não distinguem semanticamente gráficos, fórmulas, mapas ou ilustrações. O OCR espacial depende de Tesseract e dos idiomas instalados; sem o provedor, a evidência visual permanece disponível e o run não é declarado completo para páginas digitalizadas sem palavras reconhecidas.

A PR ainda precisa concluir a composição operacional do perfil/extrator ENEM no `DocumentExtractorRegistry` e conectar a extração visual ao ponto de composição usado pela aplicação. Os reconhecedores ENEM existentes consomem a representação de linhas, segmentos e contextos, enquanto `DocumentExtractor` recebe um `DocumentLayout` já adaptado, que não transporta todos esses intermediários nem um campo de variante linguística. Esta implementação não replica essa gramática nem declara a integração especializada completa sem uma ponte arquitetural que preserve essas evidências.
