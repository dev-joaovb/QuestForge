import { spawn } from 'node:child_process';
import type { OcrSpatialPageRecognizerFn } from '../services/ocr.service.ts';
import { MAX_TESSERACT_ERROR_BYTES, MAX_TESSERACT_OUTPUT_BYTES } from './tesseract-page-recognizer.ts';

const SUPPORTED_LANGUAGES = new Set(['por', 'eng', 'por+eng', 'eng+por']);

export function parseTesseractSpatialTsv(output: string, pageNumber: number, width: number, height: number) {
  const lines = output.split(/\r?\n/u);
  const header = lines.shift()?.split('\t') ?? [];
  const expected = ['level', 'page_num', 'block_num', 'par_num', 'line_num', 'word_num',
    'left', 'top', 'width', 'height', 'conf', 'text'];
  if (header.length < expected.length || expected.some((column, index) => header[index] !== column)) {
    throw new Error('TESSERACT_INVALID_TSV');
  }
  const words = [];
  for (const line of lines) {
    if (!line) continue;
    const columns = line.split('\t');
    if (columns.length < expected.length || columns[0] !== '5') continue;
    const [left, top, wordWidth, wordHeight, rawConfidence] = columns.slice(6, 11).map(Number);
    const text = columns.slice(11).join('\t').trim();
    if (!text) continue;
    if (![left, top, wordWidth, wordHeight, rawConfidence].every(Number.isFinite) ||
        left < 0 || top < 0 || wordWidth <= 0 || wordHeight <= 0 || left + wordWidth > width + 1 ||
        top + wordHeight > height + 1) {
      throw new Error('TESSERACT_INVALID_TSV');
    }
    words.push({ text, boundingBox: {
      x: left / width, y: top / height, width: wordWidth / width, height: wordHeight / height,
    }, confidence: rawConfidence < 0 ? null : Math.max(0, Math.min(1, rawConfidence / 100)) });
  }
  return { pageNumber, width, height, words };
}

export const tesseractSpatialPageRecognizer: OcrSpatialPageRecognizerFn = async (page, { signal, language }) => {
  if (page.mimeType !== 'image/png' || !Buffer.isBuffer(page.contentBuffer) || !page.contentBuffer.length ||
      !page.width || !page.height || !SUPPORTED_LANGUAGES.has(language) || signal.aborted) {
    throw new Error('TESSERACT_SPATIAL_INPUT_INVALID');
  }
  return new Promise((resolve, reject) => {
    const child = spawn('tesseract', ['stdin', 'stdout', '-l', language, 'tsv'], {
      stdio: ['pipe', 'pipe', 'pipe'], shell: false,
    });
    const chunks: Buffer[] = [];
    let total = 0;
    let stderr = '';
    let settled = false;
    let failure: Error | undefined;
    const fail = (error: Error) => {
      if (settled || failure) return;
      failure = error;
      child.kill('SIGTERM');
      child.stdin.destroy();
    };
    const onAbort = () => fail(new Error('TESSERACT_ABORTED'));
    signal.addEventListener('abort', onAbort, { once: true });
    child.stdout.on('data', (chunk: Buffer) => {
      if (failure) return;
      total += chunk.length;
      if (total > MAX_TESSERACT_OUTPUT_BYTES) return fail(new Error('TESSERACT_OUTPUT_TOO_LARGE'));
      chunks.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_TESSERACT_ERROR_BYTES) {
        stderr += chunk.toString('utf8').slice(0, MAX_TESSERACT_ERROR_BYTES - stderr.length);
      }
    });
    child.stdin.on('error', error => { if ((error as NodeJS.ErrnoException).code !== 'EPIPE') fail(error); });
    child.on('error', error => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      reject(failure ?? error);
    });
    child.on('close', code => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      if (failure) return reject(failure);
      if (code !== 0) return reject(new Error(`TESSERACT_EXECUTION_FAILED: ${stderr.slice(0, 512)}`));
      try {
        resolve(parseTesseractSpatialTsv(Buffer.concat(chunks, total).toString('utf8'), page.pageNumber, page.width!, page.height!));
      } catch (error) {
        reject(error);
      }
    });
    if (signal.aborted) onAbort();
    if (!failure) child.stdin.end(page.contentBuffer);
  });
};
