import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { extractDocument } from './extractor';
import type { Extractor } from './extractor';
import { pdfToPages } from './pdfToPages';
import type { OcrFunction } from './pdfToPages';
import type { DocumentRecord } from './types';

export interface PipelineOptions {
  /** Folder of PDFs to read. */
  inputDir: string;
  /** Folder for the JSON records. Created when missing. */
  outputDir: string;
  extractor: Extractor;
  /** Passed to pdfToPages, for pages with no text layer. */
  ocr?: OcrFunction;
  timeoutMs?: number;
  retries?: number;
}

/** One document that did not produce a record. The run continues after it. */
export interface DocumentFailure {
  documentId: string;
  sourcePath: string;
  /** Error class name, e.g. CorruptFile or BadModelOutput. */
  error: string;
  message: string;
}

export interface PipelineResult {
  records: DocumentRecord[];
  failures: DocumentFailure[];
}

/** Name of the report file that sits next to the records. */
export const REPORT_FILE = 'run-report.json';

export interface RunReport {
  inputDir: string;
  outputDir: string;
  /** PDFs found in the input folder. */
  documents: number;
  records: number;
  failed: number;
  failures: DocumentFailure[];
}

/** The source file name without its extension, e.g. "clean.pdf" -> "clean". */
export function documentIdFromName(name: string): string {
  return name.replace(/\.pdf$/i, '');
}

/**
 * Read every PDF in one folder, ask the model for each, and write one JSON record
 * per document into the output folder. A bad document is recorded and skipped, so
 * one failure never stops the run.
 */
export async function runPipeline(options: PipelineOptions): Promise<PipelineResult> {
  const names = (await readdir(options.inputDir))
    .filter((name) => name.toLowerCase().endsWith('.pdf'))
    .sort();

  await mkdir(options.outputDir, { recursive: true });

  const records: DocumentRecord[] = [];
  const failures: DocumentFailure[] = [];

  for (const name of names) {
    const sourcePath = join(options.inputDir, name);
    const documentId = documentIdFromName(name);

    try {
      const pages = await pdfToPages(sourcePath, { ocr: options.ocr });
      const text = pages.map((page) => page.text).join('\n\n');
      const record = await extractDocument(
        options.extractor,
        { documentId, sourcePath, text },
        { timeoutMs: options.timeoutMs, retries: options.retries },
      );
      await writeFile(
        join(options.outputDir, `${documentId}.json`),
        `${JSON.stringify(record, null, 2)}\n`,
      );
      records.push(record);
    } catch (error) {
      failures.push({
        documentId,
        sourcePath,
        error: error instanceof Error ? error.name : 'Error',
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  const report: RunReport = {
    inputDir: options.inputDir,
    outputDir: options.outputDir,
    documents: names.length,
    records: records.length,
    failed: failures.length,
    failures,
  };
  await writeFile(join(options.outputDir, REPORT_FILE), `${JSON.stringify(report, null, 2)}\n`);

  return { records, failures };
}
