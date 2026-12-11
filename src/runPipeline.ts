import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { extractDocument } from './extractor';
import type { Extractor } from './extractor';
import { opaqueDocumentId } from './ids';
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
  /** Model and settings to record in the run report. */
  runInfo?: RunInfo;
}

export interface RunInfo {
  provider?: string;
  model?: string;
  promptHash?: string;
  parameters?: Record<string, string | number>;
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
  schemaVersion: number;
  inputDir: string;
  outputDir: string;
  /** Document ids the run was asked to process, sorted. */
  manifest?: string[];
  /** PDFs found in the input folder. */
  documents: number;
  records: number;
  failed: number;
  failures: DocumentFailure[];
  runInfo?: RunInfo;
  /** Opaque prompt id -> document id. Local only, never sent to a model. */
  promptIds?: Record<string, string>;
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

  const manifest = names.map(documentIdFromName);
  const promptIds: Record<string, string> = {};
  for (const documentId of manifest) promptIds[opaqueDocumentId(documentId)] = documentId;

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
        {
          documentId,
          sourcePath,
          text,
          // The model sees a hash, not the file name of the contract.
          promptDocumentId: opaqueDocumentId(documentId),
        },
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
    schemaVersion: 1,
    inputDir: options.inputDir,
    outputDir: options.outputDir,
    manifest,
    documents: names.length,
    records: records.length,
    failed: failures.length,
    failures,
    runInfo: options.runInfo,
    promptIds,
  };
  await writeFile(join(options.outputDir, REPORT_FILE), `${JSON.stringify(report, null, 2)}\n`);

  return { records, failures };
}
