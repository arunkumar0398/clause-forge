/**
 * Run the real model over a few CUAD contracts and print what it found.
 * This is the only place that calls Gemini. No test imports this file.
 *
 *   GEMINI_API_KEY=... npm run eval -- data/raw 3
 *
 * Needs the CUAD PDFs from `npm run fetch:data`. The first OCR run downloads
 * the English model into data/models.
 */
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createTesseractOcr, pdfToPages } from '../src/pdfToPages';
import { extractDocument } from '../src/extractor';
import { GeminiExtractor } from '../src/geminiExtractor';
import { opaqueDocumentId } from '../src/ids';
import type { DocumentRecord } from '../src/types';

const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) {
  console.error('Set GEMINI_API_KEY first. Nothing is sent without it.');
  process.exit(1);
}

const folder = process.argv[2] ?? 'data/raw';
const limit = Number(process.argv[3] ?? 3);
const model = process.env.GEMINI_MODEL ?? 'gemini-3.8-flash';

const extractor = new GeminiExtractor({ apiKey, model, timeoutMs: 120_000 });
const ocr = createTesseractOcr();

const names = (await readdir(folder))
  .filter((name) => name.toLowerCase().endsWith('.pdf'))
  .sort()
  .slice(0, limit);

console.log(`${model}: ${names.length} documents from ${folder}`);

const records: DocumentRecord[] = [];
const failures: Array<{ document: string; error: string }> = [];

for (const name of names) {
  const path = join(folder, name);
  const documentId = name.replace(/\.pdf$/i, '');
  try {
    const pages = await pdfToPages(path, { ocr });
    const text = pages.map((page) => page.text).join('\n\n');
    const record = await extractDocument(
      extractor,
      { documentId, sourcePath: path, text, promptDocumentId: opaqueDocumentId(documentId) },
      { timeoutMs: 120_000 },
    );
    records.push(record);
    console.log(`${documentId}: ${Object.keys(record.clauses).length} clauses`);
  } catch (error) {
    // One bad document must not stop the run.
    const label = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    failures.push({ document: documentId, error: label });
    console.log(`${documentId}: FAILED ${label}`);
  }
}

console.log(JSON.stringify({ records, failures }, null, 2));
