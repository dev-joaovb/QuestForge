/**
 * Helper utilitário para construção de buffers PDF binários reais em memória nos testes.
 *
 * Desacopla a geração de payloads PDF das suítes de teste executáveis,
 * impedindo a execução colateral de testes (ACH-TEST-01 corrigido na Sprint 10.5).
 */

export interface BuildRealPdfBufferOptions {
  pageTexts: string[];
}

/**
 * Constrói um buffer PDF 1.4 binário real e válido (com cabeçalho %PDF-1.4, objetos, xref e %%EOF)
 * para exercitar validadores de magic bytes, extratores PdfJsTextExtractor e pipelines multipart.
 */
export function buildRealPdfBuffer(options: BuildRealPdfBufferOptions): Buffer {
  const streams = options.pageTexts.map(text => {
    const escapedText = text.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
    return escapedText.length > 0 ? `BT /F1 12 Tf 50 700 Td (${escapedText}) Tj ET` : '';
  });
  return buildPdfFromTextStreams(streams);
}

/** Monta páginas Letter com fluxos sintéticos de operadores PDF e fonte /F1 Helvetica. */
export function buildPdfFromTextStreams(streams: readonly string[]): Buffer {
  const objects: string[] = [];
  const pageCount = streams.length;

  // Obj 1: Catalog
  objects.push('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n');

  // Obj 2: Pages
  const kidsRefs = streams.map((_, i) => `${4 + i * 2} 0 R`).join(' ');
  objects.push(
    `2 0 obj\n<< /Type /Pages /Kids [${kidsRefs}] /Count ${pageCount} >>\nendobj\n`
  );

  // Obj 3: Font
  objects.push(
    '3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n'
  );

  // Para cada página, cria Page obj (4 + i*2) e Content stream obj (5 + i*2)
  streams.forEach((streamContent, i) => {
    const pageObjNum = 4 + i * 2;
    const contentObjNum = 5 + i * 2;
    objects.push(
      `${pageObjNum} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${contentObjNum} 0 R >>\nendobj\n`
    );
    objects.push(
      `${contentObjNum} 0 obj\n<< /Length ${Buffer.byteLength(streamContent, 'latin1')} >>\nstream\n${streamContent}\nendstream\nendobj\n`
    );
  });

  let pdfContent = '%PDF-1.4\n';
  const offsets: number[] = [0];

  for (const obj of objects) {
    offsets.push(Buffer.byteLength(pdfContent, 'latin1'));
    pdfContent += obj;
  }

  const xrefStart = Buffer.byteLength(pdfContent, 'latin1');
  const totalEntries = objects.length + 1;
  pdfContent += `xref\n0 ${totalEntries}\n0000000000 65535 f \n`;

  for (let idx = 1; idx < offsets.length; idx++) {
    const padded = String(offsets[idx]).padStart(10, '0');
    pdfContent += `${padded} 00000 n \n`;
  }

  pdfContent += `trailer\n<< /Size ${totalEntries} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;

  return Buffer.from(pdfContent, 'latin1');
}

/** PDF 1.7 em memória, com recorte deslocado e /UserUnit em uma página rotacionada. */
export function buildRotatedCroppedPdf(rotation: 0 | 90 | 180 | 270 = 90): Buffer {
  const stream = 'BT /F1 12 Tf 50 60 Td (Texto digital) Tj ET';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [10 20 410 210] /CropBox [30 45 385 190] ' +
      `/Rotate ${rotation} /UserUnit 2 /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>`,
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
