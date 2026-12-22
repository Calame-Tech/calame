// SPDX-License-Identifier: BUSL-1.1
// Copyright (c) 2026 Calame Tech inc. Licensed under the Business Source License 1.1.
// See ee/LICENSE.BUSL at the root of the ee/ directory for terms.

import { describe, expect, it } from 'vitest';
import { parse as parsePdf } from '../pdf.js';

/** Build a minimal, valid PDF with one Helvetica text line per page. */
function buildPdf(pages: string[]): Buffer {
  const pageId = (i: number): number => 4 + i * 2;
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${pages.map((_, i) => `${pageId(i)} 0 R`).join(' ')}] /Count ${pages.length} >>`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
    ...pages.flatMap((text, i) => {
      const stream = text ? `BT /F1 24 Tf 72 700 Td (${text}) Tj ET` : '';
      return [
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${pageId(i) + 1} 0 R >>`,
        `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
      ];
    }),
  ];

  let out = '%PDF-1.4\n';
  const offsets = objects.map((body, i) => {
    const offset = out.length;
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return offset;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  out += offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('');
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

// pdf.test.ts mocks `unpdf`; this suite runs the real library so that an
// upgrade changing its API or its PDF.js build is caught.
describe('parsers/pdf (real unpdf)', () => {
  it('extracts the text of each page of a real PDF', async () => {
    const parsed = await parsePdf(buildPdf(['Budget validé', '', 'Troisième page']));

    expect(parsed.text).toBe('## Page 1\n\nBudget validé\n\n## Page 3\n\nTroisième page');
    expect(parsed.metadata?.['pageCount']).toBe(3);
  });

  it('rejects a file that is not a PDF', async () => {
    await expect(parsePdf(Buffer.from('not a pdf'))).rejects.toThrow();
  });
});
