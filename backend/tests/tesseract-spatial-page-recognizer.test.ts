// @vitest-environment node

import { describe, expect, it } from 'vitest';
import { parseTesseractSpatialTsv } from '../src/utils/tesseract-spatial-page-recognizer.ts';

const header = 'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext';

describe('Tesseract OCR espacial TSV', () => {
  it('preserva palavra, caixa normalizada e confiança', () => {
    const result = parseTesseractSpatialTsv(`${header}\n5\t1\t1\t1\t1\t1\t10\t20\t30\t12\t91\tQuestão`, 2, 100, 80);
    expect(result).toEqual({ pageNumber: 2, width: 100, height: 80,
      words: [{ text: 'Questão', boundingBox: { x: 0.1, y: 0.25, width: 0.3, height: 0.15 }, confidence: 0.91 }] });
  });

  it('rejeita geometria que sai da página e cabeçalho incompatível', () => {
    expect(() => parseTesseractSpatialTsv(`${header}\n5\t1\t1\t1\t1\t1\t90\t20\t30\t12\t91\ttexto`, 1, 100, 80))
      .toThrow('TESSERACT_INVALID_TSV');
    expect(() => parseTesseractSpatialTsv('invalid', 1, 100, 80)).toThrow('TESSERACT_INVALID_TSV');
  });
});
