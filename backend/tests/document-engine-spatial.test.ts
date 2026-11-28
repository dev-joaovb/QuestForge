// @vitest-environment node

import { describe, expect, it, vi } from 'vitest';

import {
  PdfSpatialCapture,
  PdfSpatialCaptureError,
  type PdfSpatialCaptureErrorCode,
  type PdfSpatialCaptureOptions,
  type PdfSpatialLoadingTask,
} from '../src/document-engine/spatial/index.ts';
import type { PdfSpatialPageSource } from '../src/document-engine/spatial/pdf-spatial-page.ts';
import { buildRealPdfBuffer } from './helpers/pdf-test.helper.ts';

function textItem(overrides: Record<string, unknown> = {}) {
  return {
    str: '  Ação e café — €  ',
    transform: [10, 2, -3, 11, 45, 680],
    width: 85.25,
    height: 11,
    dir: 'ltr',
    hasEOL: false,
    fontName: 'f1',
    ...overrides,
  };
}

function chunk(items: unknown[] = [], styles: Record<string, unknown> = {}) {
  return { items, styles };
}

function createPage(pageNumber = 1, chunks: unknown[] = []) {
  return {
    pageNumber,
    rotate: 0,
    userUnit: 1,
    view: [0, 0, 612, 792],
    getViewport: vi.fn((_options: { scale: number }) => ({
      width: 612,
      height: 792,
      transform: [1, 0, 0, -1, 0, 792],
    })),
    streamTextContent: vi.fn<PdfSpatialPageSource['streamTextContent']>(() => {
      const remaining = chunks[Symbol.iterator]();
      return new ReadableStream<unknown>({
        pull(controller) {
          const { value, done } = remaining.next();
          if (done) {
            controller.close();
          } else {
            controller.enqueue(value);
          }
        },
      });
    }),
    cleanup: vi.fn(() => true),
  } satisfies PdfSpatialPageSource;
}

function createCapture(pages: PdfSpatialPageSource[], pageCount = pages.length) {
  const getPage = vi.fn(async (pageNumber: number) => pages[pageNumber - 1]);
  const destroy = vi.fn(async () => {});
  const task = { promise: Promise.resolve({ numPages: pageCount, getPage }), destroy };
  const load = vi.fn((_data: Uint8Array) => task);
  return { capture: new PdfSpatialCapture(load), task, destroy, getPage, load };
}

async function expectCaptureError(action: Promise<unknown>, code: PdfSpatialCaptureErrorCode) {
  await expect(action).rejects.toMatchObject({
    constructor: PdfSpatialCaptureError,
    code,
    message: new PdfSpatialCaptureError(code).message,
  });
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

const input = Uint8Array.of(1, 2, 3);

describe('captura espacial — geometria da página', () => {
  it('preserva as dimensões de uma página padrão em espaços distintos', async () => {
    const page = createPage();
    const { capture, destroy } = createCapture([page]);
    const result = await capture.capture(input);

    expect(result).toEqual({
      pageCount: 1,
      pages: [{
        pageNumber: 1,
        rotation: 0,
        userSpace: { unit: 'PDF_USER_UNIT', bounds: [0, 0, 612, 792], width: 612, height: 792, userUnit: 1 },
        physicalDimensions: { unit: 'PDF_POINT', width: 612, height: 792 },
        viewport: { unit: 'PDFJS_VIEWPORT_UNIT', scale: 1, width: 612, height: 792, transform: [1, 0, 0, -1, 0, 792] },
        textItems: [],
        fontStyles: [],
      }],
    });
    expect(page.getViewport).toHaveBeenCalledWith({ scale: 1 });
    expect(page.cleanup).toHaveBeenCalledOnce();
    expect(destroy).toHaveBeenCalledOnce();
  });

  it.each([
    [0, 640, 300, [2, 0, 0, -2, 20, 330]],
    [90, 300, 640, [0, 2, 2, 0, -30, 20]],
    [180, 640, 300, [-2, 0, 0, 2, 620, -30]],
    [270, 300, 640, [0, -2, -2, 0, 330, 620]],
  ] as const)('preserva origem deslocada, escala e rotação de %s graus', async (rotation, width, height, matrix) => {
    const page = createPage();
    page.view = [-10, 15, 310, 165];
    page.rotate = rotation;
    page.userUnit = 2;
    page.getViewport.mockReturnValue({ width, height, transform: [...matrix] });
    const { capture } = createCapture([page]);
    const [result] = (await capture.capture(input)).pages;

    expect(result.rotation).toBe(rotation);
    expect(result.userSpace).toEqual({
      unit: 'PDF_USER_UNIT', bounds: [-10, 15, 310, 165], width: 320, height: 150, userUnit: 2,
    });
    expect(result.physicalDimensions).toEqual({ unit: 'PDF_POINT', width: 640, height: 300 });
    expect(result.viewport).toEqual({ unit: 'PDFJS_VIEWPORT_UNIT', scale: 1, width, height, transform: matrix });
  });

  it.each([
    ['largura zero', { view: [10, 0, 10, 792] }],
    ['altura invertida', { view: [0, 800, 612, 792] }],
    ['limites incompletos', { view: [0, 0, 612] }],
    ['limites não finitos', { view: [0, 0, Infinity, 792] }],
    ['extensão física não finita', { userUnit: Number.MAX_VALUE }],
    ['UserUnit inválida', { userUnit: NaN }],
    ['rotação inválida', { rotate: 45 }],
    ['número da página inconsistente', { pageNumber: 2 }],
  ])('rejeita %s e encerra a tarefa', async (_label, overrides) => {
    const page = { ...createPage(), ...overrides };
    const { capture, destroy } = createCapture([page]);
    await expectCaptureError(capture.capture(input), 'INVALID_PAGE_GEOMETRY');
    expect(page.streamTextContent).not.toHaveBeenCalled();
    expect(page.cleanup).toHaveBeenCalledOnce();
    expect(destroy).toHaveBeenCalledOnce();
  });

  it.each([
    { width: NaN, height: 1, transform: [1, 0, 0, -1, 0, 1] },
    { width: 1, height: 1, transform: [1, 0, 0, -1, Infinity, 1] },
  ])('rejeita viewport inválido ou com transformação não finita', async (viewport) => {
    const page = createPage();
    page.getViewport.mockReturnValue(viewport);
    const { capture } = createCapture([page]);
    await expectCaptureError(capture.capture(input), 'INVALID_PAGE_GEOMETRY');
  });
});

describe('captura espacial — elementos textuais', () => {
  it('preserva conteúdo, ordem, posições, métricas, direção e estilos entre blocos do fluxo', async () => {
    const first = textItem();
    const rotation = [0, 12, -12, 0, -4.5, 200];
    const blank = textItem({ str: '', dir: 'rtl', hasEOL: true, width: 0, height: 0, transform: rotation });
    const space = textItem({ str: ' ', dir: 'ttb', width: 0, height: 9.5 });
    const page = createPage(1, [
      chunk([{ type: 'beginMarkedContentProps', id: 'tag' }, first], {
        f1: { fontFamily: 'serif', ascent: 0.8, descent: -0.2, vertical: false },
      }),
      chunk([blank, { type: 'endMarkedContent' }, space, { type: 'beginMarkedContent' }], {
        vertical: { fontFamily: 'sans-serif', vertical: true, ascent: NaN },
      }),
    ]);
    const { capture } = createCapture([page]);

    const [result] = (await capture.capture(input)).pages;
    expect(page.streamTextContent).toHaveBeenCalledWith({ includeMarkedContent: true, disableNormalization: true });
    expect(result.textItems).toEqual([
      {
        pageNumber: 1, sourceIndex: 1, text: first.str, direction: 'ltr', hasEOL: false,
        width: 85.25, height: 11, origin: [45, 680], transform: [10, 2, -3, 11, 45, 680], fontName: 'f1',
      },
      {
        pageNumber: 1, sourceIndex: 2, text: '', direction: 'rtl', hasEOL: true,
        width: 0, height: 0, origin: [-4.5, 200], transform: rotation, fontName: 'f1',
      },
      {
        pageNumber: 1, sourceIndex: 4, text: ' ', direction: 'ttb', hasEOL: false,
        width: 0, height: 9.5, origin: [45, 680], transform: [10, 2, -3, 11, 45, 680], fontName: 'f1',
      },
    ]);
    expect(result.fontStyles).toEqual([
      { fontName: 'f1', fontFamily: 'serif', ascent: 0.8, descent: -0.2, vertical: false },
      { fontName: 'vertical', fontFamily: 'sans-serif', ascent: null, descent: null, vertical: true },
    ]);
  });

  it.each([
    { transform: [1, 2, 3, 4, 5, NaN] },
    { transform: [1, 2, 3, 4, 5] },
    { transform: undefined },
    { width: Infinity },
    { height: -1 },
    { dir: 'unknown' },
    { str: null },
  ])('rejeita item textual inválido sem retornar dados parciais', async (overrides) => {
    const page = createPage(1, [chunk([textItem(), textItem(overrides)])]);
    const { capture, destroy } = createCapture([page]);
    await expectCaptureError(capture.capture(input), 'INVALID_TEXT_CONTENT');
    expect(page.cleanup).toHaveBeenCalledOnce();
    expect(destroy).toHaveBeenCalledOnce();
  });

  it('distingue marcadores conhecidos de registros inesperados', async () => {
    const page = createPage(1, [chunk([null, { type: 'unknown' }])]);
    const { capture } = createCapture([page]);
    await expectCaptureError(capture.capture(input), 'INVALID_TEXT_CONTENT');
    const unexpected = createCapture([createPage(1, [chunk([{ type: 'unknown' }])])]);
    await expectCaptureError(unexpected.capture.capture(input), 'INVALID_TEXT_CONTENT');
  });

  it('gera uma cópia dos dados sem modificar os buffers ou os objetos recebidos', async () => {
    const bounds = [0, 0, 612, 792];
    const viewportMatrix = [1, 0, 0, -1, 0, 792];
    const matrix = [0, 0, 0, 0, -2, 100];
    const style = { fontFamily: 'serif', ascent: 0.8, descent: -0.2, vertical: false };
    const page = createPage(1, [chunk([textItem({ transform: matrix })], { f1: style })]);
    page.view = bounds;
    page.getViewport.mockReturnValue({ width: 612, height: 792, transform: viewportMatrix });
    const { capture, load, task } = createCapture([page]);
    load.mockImplementationOnce(data => { data[0] = 9; return task; });
    const buffer = Buffer.from(input);

    const [result] = (await capture.capture(buffer)).pages;
    expect(buffer).toEqual(Buffer.from([1, 2, 3]));
    expect(matrix[4]).toBe(-2);
    bounds[0] = 500;
    viewportMatrix[0] = 500;
    matrix[4] = 500;
    style.ascent = 100;
    expect(result.userSpace.bounds[0]).toBe(0);
    expect(result.viewport.transform[0]).toBe(1);
    expect(result.textItems[0].origin).toEqual([-2, 100]);
    expect(result.textItems[0].transform).toEqual([0, 0, 0, 0, -2, 100]);
    expect(result.fontStyles[0].ascent).toBe(0.8);
  });
});

describe('captura espacial — execução e limites', () => {
  it('lê e libera cada página antes de abrir a seguinte', async () => {
    const first = createPage(1, [chunk([textItem()])]);
    const second = createPage(2, [chunk([textItem()])]);
    second.view = [0, 0, 910, 400];
    second.getViewport.mockReturnValue({ width: 910, height: 400, transform: [1, 0, 0, -1, 0, 400] });
    const { capture, getPage, destroy } = createCapture([first, second]);
    getPage.mockImplementationOnce(async () => first).mockImplementationOnce(async () => {
      expect(first.cleanup).toHaveBeenCalledOnce();
      return second;
    });

    const result = await capture.capture(input);
    expect(getPage.mock.calls).toEqual([[1], [2]]);
    expect(result.pageCount).toBe(2);
    expect(result.pages.map(page => [page.pageNumber, page.userSpace.width, page.userSpace.height]))
      .toEqual([[1, 612, 792], [2, 910, 400]]);
    expect(result.pages[1].textItems[0]).toMatchObject({ pageNumber: 2, sourceIndex: 0 });
    expect(second.cleanup).toHaveBeenCalledOnce();
    expect(destroy).toHaveBeenCalledOnce();
  });

  it.each([0, -1, 0.5, Infinity])('rejeita quantidade de páginas inválida (%s)', async (pageCount) => {
    const { capture, destroy, getPage } = createCapture([], pageCount);
    await expectCaptureError(capture.capture(input), 'INVALID_PAGE_COUNT');
    expect(getPage).not.toHaveBeenCalled();
    expect(destroy).toHaveBeenCalledOnce();
  });

  it('valida limites de arquivo, páginas e opções antes de extrair conteúdo', async () => {
    const { capture, destroy, load, getPage } = createCapture([], 2);
    await expectCaptureError(capture.capture(new Uint8Array()), 'INVALID_PDF');
    await expectCaptureError(capture.capture(input, { maxBytes: 2 }), 'FILE_SIZE_LIMIT');
    await expectCaptureError(capture.capture(input, { timeoutMs: Infinity }), 'INVALID_OPTIONS');
    await expectCaptureError(capture.capture(input, { maxPages: 1001 }), 'INVALID_OPTIONS');
    expect(load).not.toHaveBeenCalled();

    await expectCaptureError(capture.capture(input, { maxPages: 1 }), 'PAGE_LIMIT');
    expect(getPage).not.toHaveBeenCalled();
    expect(destroy).toHaveBeenCalledOnce();
  });

  it.each([
    [{ maxRecords: 3 }, 'RECORD_LIMIT'],
    [{ maxTextCharacters: 8 }, 'TEXT_LIMIT'],
  ] satisfies [PdfSpatialCaptureOptions, PdfSpatialCaptureErrorCode][])(
    'aplica o limite agregado %j ao longo de várias páginas',
    async (options, code) => {
      const first = createPage(1, [chunk([textItem({ str: 'abc', fontName: 'a' }), { type: 'endMarkedContent' }])]);
      const second = createPage(2, [chunk([textItem({ str: 'abc', fontName: 'a' })], {
        a: { fontFamily: 'serif', vertical: false },
      })]);
      const { capture, destroy } = createCapture([first, second]);
      await expectCaptureError(capture.capture(input, options), code);
      expect(first.cleanup).toHaveBeenCalledOnce();
      expect(second.cleanup).toHaveBeenCalledOnce();
      expect(destroy).toHaveBeenCalledOnce();
    },
  );

  it('interrompe o fluxo quando um lote ultrapassa o limite de registros', async () => {
    const page = createPage();
    const cancel = vi.fn();
    page.streamTextContent.mockImplementationOnce(() => new ReadableStream({
      start(controller) {
        controller.enqueue(chunk([textItem(), textItem()]));
      },
      cancel,
    }));
    const { capture, destroy } = createCapture([page]);

    await expectCaptureError(capture.capture(input, { maxRecords: 1 }), 'RECORD_LIMIT');
    expect(cancel).toHaveBeenCalledOnce();
    expect(destroy).toHaveBeenCalledOnce();
  });

  it('não inicia a leitura quando o sinal já foi cancelado', async () => {
    const { capture, load } = createCapture([]);
    await expectCaptureError(capture.capture(input, { signal: AbortSignal.abort('motivo interno') }), 'CANCELLED');
    expect(load).not.toHaveBeenCalled();
  });

  it('rejeita sinal incompatível sem executar acessores', async () => {
    const { capture, load } = createCapture([]);
    const getter = vi.fn(() => { throw new Error('getter executado'); });
    const signal = Object.defineProperty(new AbortController().signal, 'aborted', { get: getter });
    await expectCaptureError(capture.capture(input, { signal }), 'INVALID_OPTIONS');
    expect(getter).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
  });

  it('cancela o leitor ativo, libera seu lock e destrói a tarefa uma vez', async () => {
    const controller = new AbortController();
    const started = deferred<void>();
    const page = createPage();
    const cancel = vi.fn();
    let stream: ReadableStream | undefined;
    page.streamTextContent.mockImplementationOnce(() => {
      stream = new ReadableStream({ pull: () => started.resolve(), cancel });
      return stream;
    });
    const { capture, destroy } = createCapture([page]);
    const result = expectCaptureError(capture.capture(input, { signal: controller.signal }), 'CANCELLED');
    await started.promise;
    controller.abort('motivo interno');
    await result;

    expect(cancel).toHaveBeenCalledOnce();
    expect(stream?.locked).toBe(false);
    expect(page.cleanup).toHaveBeenCalledOnce();
    expect(destroy).toHaveBeenCalledOnce();
  });

  it('libera uma página entregue após cancelamento durante getPage', async () => {
    const controller = new AbortController();
    const requested = deferred<void>();
    const pending = deferred<PdfSpatialPageSource>();
    const page = createPage();
    const { capture, getPage, destroy } = createCapture([page]);
    getPage.mockImplementationOnce(() => { requested.resolve(); return pending.promise; });
    const result = expectCaptureError(capture.capture(input, { signal: controller.signal }), 'CANCELLED');
    await requested.promise;
    controller.abort();
    await result;
    pending.resolve(page);
    await pending.promise;

    expect(page.streamTextContent).not.toHaveBeenCalled();
    expect(page.cleanup).toHaveBeenCalledOnce();
    expect(destroy).toHaveBeenCalledOnce();
  });

  it('distingue timeout de cancelamento e encerra uma abertura pendente', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const pending = deferred<Awaited<PdfSpatialLoadingTask['promise']>>();
      const destroy = vi.fn(async () => { pending.reject(new Error('abertura interrompida')); });
      const capture = new PdfSpatialCapture(() => ({ promise: pending.promise, destroy }));
      const result = expectCaptureError(capture.capture(input, { timeoutMs: 10 }), 'TIMEOUT');
      await vi.advanceTimersByTimeAsync(10);
      await result;
      expect(destroy).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('sanitiza falhas da biblioteca e mantém erro principal durante limpeza', async () => {
    const page = createPage();
    page.streamTextContent.mockImplementationOnce(() => new ReadableStream({
      start(controller) { controller.error(new Error('conteúdo sintético privado')); },
    }));
    const { capture, destroy } = createCapture([page]);
    destroy.mockRejectedValueOnce(new Error('detalhe privado da limpeza'));

    await expectCaptureError(capture.capture(input), 'PDF_READ_FAILED');
    expect(page.cleanup).toHaveBeenCalledOnce();
    expect(destroy).toHaveBeenCalledOnce();
  });

  it('sinaliza falha de destruição após leitura bem-sucedida', async () => {
    const { capture, destroy } = createCapture([createPage()]);
    destroy.mockRejectedValueOnce(new Error('detalhe privado da limpeza'));
    await expectCaptureError(capture.capture(input), 'PDF_CLEANUP_FAILED');
  });
});

/** PDF 1.7 em memória, com recorte deslocado e /UserUnit em uma página rotacionada. */
function buildRotatedCroppedPdf(): Buffer {
  const stream = 'BT /F1 12 Tf 50 60 Td (Texto digital) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [10 20 410 210] /CropBox [30 45 385 190] ' +
      '/Rotate 90 /UserUnit 2 /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
  ];
  let pdf = '%PDF-1.7\n';
  const offsets = objects.map((object, index) => {
    const offset = pdf.length;
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) {
    pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(pdf, 'ascii');
}

describe('captura espacial — PDF.js real', () => {
  it('captura texto e dimensões de um PDF digital padrão com a fixture existente', async () => {
    const pdf = buildRealPdfBuffer({ pageTexts: ['Coordenadas do PDF'] });
    const snapshot = Buffer.from(pdf);
    const { pages } = await new PdfSpatialCapture().capture(pdf);

    expect(pages).toHaveLength(1);
    expect(pages[0].userSpace.bounds).toEqual([0, 0, 612, 792]);
    expect(pages[0].textItems[0]).toMatchObject({
      pageNumber: 1, sourceIndex: 0, text: 'Coordenadas do PDF', direction: 'ltr',
      transform: [12, 0, 0, 12, 50, 700], origin: [50, 700], height: 12,
    });
    expect(pages[0].textItems[0].width).toBeGreaterThan(0);
    expect(pages[0].fontStyles[0].fontName).toBe(pages[0].textItems[0].fontName);
    expect(pdf).toEqual(snapshot);
  });

  it('preserva recorte deslocado, UserUnit e rotação sem alterar a matriz de texto', async () => {
    const { pages: [page] } = await new PdfSpatialCapture().capture(buildRotatedCroppedPdf());

    expect(page.rotation).toBe(90);
    expect(page.userSpace).toEqual({
      unit: 'PDF_USER_UNIT', bounds: [30, 45, 385, 190], userUnit: 2, width: 355, height: 145,
    });
    expect(page.physicalDimensions).toEqual({ unit: 'PDF_POINT', width: 710, height: 290 });
    expect(page.viewport).toEqual({
      unit: 'PDFJS_VIEWPORT_UNIT', scale: 1, width: 290, height: 710, transform: [0, 2, 2, 0, -90, -60],
    });
    expect(page.textItems[0]).toMatchObject({
      text: 'Texto digital', transform: [12, 0, 0, 12, 50, 60], origin: [50, 60], height: 12,
    });
  });

  it('rejeita PDF inválido com erro de domínio sanitizado', async () => {
    await expectCaptureError(new PdfSpatialCapture().capture(Buffer.from('%PDF inválido')), 'INVALID_PDF');
  });
});
