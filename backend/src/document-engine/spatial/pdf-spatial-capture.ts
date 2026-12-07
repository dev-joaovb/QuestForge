import { types as nodeTypes } from 'node:util';

import {
  DEFAULT_MAX_PDF_PAGES,
  DEFAULT_PDF_EXTRACTION_TIMEOUT_MS,
} from '../../utils/pdf-extractor.ts';
import { DEFAULT_MAX_PDF_SIZE_BYTES } from '../../validators/pdf-document.validator.ts';
import { isDocumentAbortSignal } from '../validators/document-primitives.schema.ts';
import { DOCUMENT_VALIDATION_LIMITS as LIMITS } from '../validators/index.ts';
import { MAX_PDF_SPATIAL_RECORDS } from './pdf-spatial-limits.ts';
import {
  capturePageGeometry,
  captureTextChunk,
  type PdfSpatialBudget,
  type PdfSpatialPageSource,
} from './pdf-spatial-page.ts';
import {
  PdfSpatialCaptureError,
  type PdfSpatialCaptureOptions,
  type PdfSpatialDocument,
  type PdfSpatialFontStyle,
  type PdfSpatialPage,
  type PdfSpatialTextItem,
} from './pdf-spatial.types.ts';
import { PdfVisualPageCapture } from './pdf-visual-page-capture.ts';

// Tetos de tamanho e prazo do processamento de PDFs já adotados pelo backend.
const MAX_PDF_BYTES = 100 * 1024 * 1024;
const MAX_PDF_TIMEOUT_MS = 120_000;

export interface PdfSpatialLoadingTask {
  readonly promise: Promise<{
    readonly numPages: number;
    getPage(pageNumber: number): Promise<PdfSpatialPageSource>;
  }>;
  /** Encerra o carregamento, o documento associado e o worker. */
  destroy(): Promise<void>;
}

export type PdfSpatialDocumentLoader = (data: Uint8Array) => PdfSpatialLoadingTask;

async function getPdfJsLoader(): Promise<PdfSpatialDocumentLoader> {
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  return data => getDocument({
    data,
    disableFontFace: true,
    useSystemFonts: false,
    stopAtErrors: true,
    verbosity: 0,
  });
}

function limit(option: number | undefined, fallback: number, maximum: number): number {
  const value = option === undefined ? fallback : option;
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) {
    throw new PdfSpatialCaptureError('INVALID_OPTIONS');
  }
  return value;
}

function createBudget(maxRecords: number, maxCharacters: number): PdfSpatialBudget {
  let records = 0;
  let characters = 0;
  return {
    addRecords(count) {
      records += count;
      if (records > maxRecords) {
        throw new PdfSpatialCaptureError('RECORD_LIMIT');
      }
    },
    addCharacters(count) {
      characters += count;
      if (characters > maxCharacters) {
        throw new PdfSpatialCaptureError('TEXT_LIMIT');
      }
    },
  };
}

function waitForPdf<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort: () => void;
  return new Promise<T>((resolve, reject) => {
    onAbort = () => reject(signal.reason);
    // A operação do PDF.js pode rejeitar depois de o cancelamento ganhar a corrida.
    operation.then(resolve, reject);
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
    }
  }).finally(() => signal.removeEventListener('abort', onAbort));
}

function cleanPage(page: PdfSpatialPageSource): void {
  try {
    page.cleanup();
  } catch {
    // O encerramento da tarefa também libera os recursos das páginas.
  }
}

async function capturePage(
  page: PdfSpatialPageSource,
  pageNumber: number,
  budget: PdfSpatialBudget,
  signal: AbortSignal,
): Promise<PdfSpatialPage> {
  const geometry = capturePageGeometry(page, pageNumber);
  const reader = page.streamTextContent({
    includeMarkedContent: true,
    disableNormalization: true,
  }).getReader();

  const textItems: PdfSpatialTextItem[] = [];
  const fontStyles = new Map<string, PdfSpatialFontStyle>();
  let sourceIndex = 0;
  let finished = false;
  try {
    while (true) {
      signal.throwIfAborted();
      const { done, value } = await waitForPdf(reader.read(), signal);
      signal.throwIfAborted();
      if (done) {
        finished = true;
        return { ...geometry, textItems, fontStyles: [...fontStyles.values()] };
      }
      sourceIndex = captureTextChunk(value, pageNumber, sourceIndex, textItems, fontStyles, budget);
    }
  } finally {
    if (!finished) {
      // Solicita o cancelamento antes da destruição da tarefa, que encerra o transporte.
      void reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
}

/** Captura espacial isolada para PDF digital, com um único leitor de página ativo. */
export class PdfSpatialCapture {
  constructor(
    private readonly loadDocument?: PdfSpatialDocumentLoader,
    private readonly visualCapture?: PdfVisualPageCapture,
  ) {}

  async capture(data: Uint8Array, options: PdfSpatialCaptureOptions = {}): Promise<PdfSpatialDocument> {
    const maxBytes = limit(options.maxBytes, DEFAULT_MAX_PDF_SIZE_BYTES, MAX_PDF_BYTES);
    const maxPages = limit(options.maxPages, DEFAULT_MAX_PDF_PAGES, LIMITS.MAX_PAGES);
    const timeoutMs = limit(options.timeoutMs, DEFAULT_PDF_EXTRACTION_TIMEOUT_MS, MAX_PDF_TIMEOUT_MS);
    const maxRecords = limit(options.maxRecords, MAX_PDF_SPATIAL_RECORDS, MAX_PDF_SPATIAL_RECORDS);
    const maxCharacters = limit(
      options.maxTextCharacters, LIMITS.MAX_AGGREGATE_TEXT_CHARS, LIMITS.MAX_AGGREGATE_TEXT_CHARS,
    );
    const externalSignal = options.signal;
    if (externalSignal !== undefined && !isDocumentAbortSignal(externalSignal)) {
      throw new PdfSpatialCaptureError('INVALID_OPTIONS');
    }
    if (!nodeTypes.isUint8Array(data) || data.byteLength === 0) {
      throw new PdfSpatialCaptureError('INVALID_PDF');
    }
    if (data.byteLength > maxBytes) {
      throw new PdfSpatialCaptureError('FILE_SIZE_LIMIT');
    }
    if (externalSignal?.aborted) {
      throw new PdfSpatialCaptureError('CANCELLED');
    }

    const timeout = new AbortController();
    const timeoutError = new PdfSpatialCaptureError('TIMEOUT');
    const signal = externalSignal ? AbortSignal.any([externalSignal, timeout.signal]) : timeout.signal;
    const deadline = performance.now() + timeoutMs;
    const timer = setTimeout(() => timeout.abort(timeoutError), timeoutMs);
    const budget = createBudget(maxRecords, maxCharacters);
    let task: PdfSpatialLoadingTask | undefined;
    let completed = false;

    function checkDeadline(): void {
      if (performance.now() >= deadline) {
        timeout.abort(timeoutError);
      }
      signal.throwIfAborted();
    }

    try {
      const load = this.loadDocument ?? await waitForPdf(getPdfJsLoader(), signal);
      checkDeadline();
      // O PDF.js pode transferir o buffer ao worker. A entrada permanece com o chamador.
      task = load(new Uint8Array(data));
      const document = await waitForPdf(task.promise, signal);
      checkDeadline();
      const pageCount = document.numPages;
      if (!Number.isSafeInteger(pageCount) || pageCount < 1) {
        throw new PdfSpatialCaptureError('INVALID_PAGE_COUNT');
      }
      if (pageCount > maxPages) {
        throw new PdfSpatialCaptureError('PAGE_LIMIT');
      }

      const pages: PdfSpatialPage[] = [];
      for (let pageNumber = 1; pageNumber <= pageCount; pageNumber++) {
        checkDeadline();
        const request = document.getPage(pageNumber);
        let page: PdfSpatialPageSource;
        try {
          page = await waitForPdf(request, signal);
        } catch (error) {
          if (signal.aborted) {
            void request.then(cleanPage, () => {});
          }
          throw error;
        }
        try {
          checkDeadline();
          const spatialPage = await capturePage(page, pageNumber, budget, signal);
          if (this.visualCapture) {
            try {
              const visual = await this.visualCapture.capturePage(page, spatialPage, signal);
              pages.push({ ...spatialPage, textItems: [...spatialPage.textItems, ...visual.ocrTextItems],
                visualAssets: visual.assets });
              budget.addRecords(visual.ocrTextItems.length + visual.assets.length);
              budget.addCharacters(visual.ocrTextItems.reduce((sum, item) => sum + item.text.length, 0));
            } catch (error) {
              if (signal.aborted || (error instanceof Error && error.name === 'PdfVisualCaptureError' &&
                  'code' in error && error.code === 'CANCELLED')) throw error;
              const code = error instanceof Error && 'code' in error &&
                (error.code === 'RENDER_UNAVAILABLE' || error.code === 'VISUAL_LIMIT')
                ? error.code : 'RENDER_FAILED';
              pages.push({ ...spatialPage, visualAssets: [], visualCaptureIssues: [code] });
            }
          } else {
            pages.push(spatialPage);
          }
        } finally {
          cleanPage(page);
        }
      }
      checkDeadline();
      completed = true;
      return { pageCount, pages };
    } catch (error) {
      if (signal.aborted) {
        throw signal.reason === timeoutError ? timeoutError : new PdfSpatialCaptureError('CANCELLED');
      }
      if (error instanceof PdfSpatialCaptureError) {
        throw error;
      }
      if (error instanceof Error && (error.name === 'InvalidPDFException' || error.name === 'PasswordException')) {
        throw new PdfSpatialCaptureError('INVALID_PDF');
      }
      throw new PdfSpatialCaptureError('PDF_READ_FAILED');
    } finally {
      clearTimeout(timer);
      if (task) {
        try {
          await task.destroy();
        } catch {
          if (completed) {
            throw new PdfSpatialCaptureError('PDF_CLEANUP_FAILED');
          }
        }
      }
    }
  }
}
