// PDF.js logs parser warnings through console.warn — in the pi TUI that noise
// interleaves with the interface (e.g. "Warning: getHexString - ignoring
// invalid character: 109", "Warning: Indexing all PDF objects"). Malformed
// real-world PDFs hit both; extraction still succeeds, so the only symptom is
// the leaked stderr. pdfToText must silence PDF.js below WARNINGS.

import { test } from "node:test";
import assert from "node:assert/strict";

function buildPdf(): Buffer {
  const stream = "BT /F1 12 Tf 72 720 Td (Hello) Tj ET <6m6l6h> 0 0 0 rg";
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xrefStart = pdf.length;
  pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) pdf += `${String(off).padStart(10, "0")} 00000 n \n`;
  // Corrupt startxref forces PDF.js's "Indexing all PDF objects" recovery path.
  pdf += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart + 999}\n%%EOF\n`;
  return Buffer.from(pdf, "latin1");
}

test("pdf: malformed PDFs extract text without leaking PDF.js warnings to console", async () => {
  const { pdfToText } = await import("../fetch/handlers/handler.ts");
  const buf = buildPdf();
  const arrayBuffer = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
  const warnings: unknown[][] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args);
  };
  let text: string;
  try {
    text = await pdfToText(arrayBuffer);
  } finally {
    console.warn = origWarn;
  }
  assert.match(text, /Hello/);
  assert.deepEqual(warnings, []);
});
