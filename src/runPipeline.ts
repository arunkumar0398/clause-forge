import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { extractDocument } from './extractor';
import type { Extractor } from './extractor';
import { opaqueDocumentId } from './ids';
import { pdfToPages } from './pdfToPages';
import type { OcrFunction } from './pdfToPages';
import { sha256 } from './provenance';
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
  /**
   * Exact input file names to process, from a dataset manifest. When absent the
   * run takes every PDF in inputDir (directory mode).
   */
  inputs?: string[];
  /** Logical path of the manifest that named the inputs. Safe to share. */
  manifestSource?: string;
  /** Fixed clock for tests. */
  now?: () => Date;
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

/** The final status of one input in this run. */
export type RunStatus = 'successful' | 'failed' | 'rejected';

/** One manifest entry and how the run ended for it. */
export interface ManifestStatus {
  documentId: string;
  status: RunStatus;
  /** Why an entry was rejected before processing, e.g. duplicate-id. */
  reason?: string;
}

/** A record this run wrote, with the hash of the bytes it wrote. */
export interface RunOutput {
  documentId: string;
  file: string;
  bytes: number;
  sha256: string;
}

/** An input problem found before any model call. */
export interface PreflightIssue {
  kind: 'duplicate-id' | 'output-collision' | 'missing-input' | 'not-a-pdf';
  /** Normalised id or lower-cased id that is not unique. */
  key: string;
  /** The input file names that clash. Local only. */
  inputs: string[];
}

export interface PipelineResult {
  records: DocumentRecord[];
  failures: DocumentFailure[];
  report: RunReport;
}

/** Name of the report file that sits next to the records. */
export const REPORT_FILE = 'run-report.json';
export const REPORT_SCHEMA_VERSION = 2;

export interface RunReport {
  schemaVersion: number;
  /** Identifies this run and its input set. */
  runId: string;
  startedAt: string;
  finishedAt: string;
  /** How the input set was chosen. */
  inputMode: 'directory' | 'manifest';
  /** Logical manifest path when inputMode is 'manifest'. */
  manifestSource?: string;
  /** The hash of the sorted manifest; ties the report to one input set. */
  manifestSha256: string;
  /** Local working paths. Never copied into a shareable report. */
  inputDir: string;
  outputDir: string;
  /** Document ids the run was asked to process, sorted. */
  manifest: string[];
  /** One status per manifest id, in manifest order. */
  statuses: ManifestStatus[];
  /** Input clashes found before processing. */
  preflight: PreflightIssue[];
  documents: number;
  records: number;
  failed: number;
  rejected: number;
  failures: DocumentFailure[];
  outputs: RunOutput[];
  runInfo?: RunInfo;
  /** Opaque prompt id -> document id. Local only, never sent to a model. */
  promptIds?: Record<string, string>;
}

/** The source file name without its extension, e.g. "clean.pdf" -> "clean". */
export function documentIdFromName(name: string): string {
  return name.replace(/\.pdf$/i, '');
}

interface PlannedInput {
  name: string;
  documentId: string;
}

/**
 * Find input problems before any work starts. Two files can share an id
 * ("foo.pdf" and "foo.PDF"), and two ids can share an output file name on a
 * case-insensitive disk ("A" and "a"). Every clashing entry is rejected, so no
 * record is ever overwritten by a later document.
 */
export function preflight(inputs: PlannedInput[]): {
  issues: PreflightIssue[];
  rejected: Map<string, string>;
} {
  const issues: PreflightIssue[] = [];
  const byId = new Map<string, string[]>();
  const byFile = new Map<string, string[]>();

  for (const input of inputs) {
    (byId.get(input.documentId) ?? byId.set(input.documentId, []).get(input.documentId)!).push(
      input.name,
    );
    const file = `${input.documentId}.json`.toLowerCase();
    (byFile.get(file) ?? byFile.set(file, []).get(file)!).push(input.documentId);
  }

  const rejected = new Map<string, string>();

  for (const [documentId, names] of byId) {
    if (names.length < 2) continue;
    issues.push({ kind: 'duplicate-id', key: documentId, inputs: [...names].sort() });
    rejected.set(documentId, 'duplicate-id');
  }
  for (const [file, ids] of byFile) {
    const unique = [...new Set(ids)];
    if (unique.length < 2) continue;
    issues.push({ kind: 'output-collision', key: file, inputs: unique.sort() });
    for (const id of unique) rejected.set(id, 'output-collision');
  }

  return { issues, rejected };
}

/**
 * Read the chosen PDFs, ask the model for each, and write one JSON record per
 * document. A bad document is recorded and skipped, so one failure never stops
 * the run. Every input gets an explicit status, and every record is listed with
 * the hash of the bytes written, so a later evaluator can tell this run's
 * records from an older run's records.
 */
export async function runPipeline(options: PipelineOptions): Promise<PipelineResult> {
  const startedAt = (options.now?.() ?? new Date()).toISOString();
  const found = (await readdir(options.inputDir))
    .filter((name) => name.toLowerCase().endsWith('.pdf'))
    .sort();

  const manifestMode = options.inputs !== undefined;
  const requested = options.inputs ?? found;
  const present = new Set(found);

  const planned: PlannedInput[] = [];
  const issues: PreflightIssue[] = [];
  const rejected = new Map<string, string>();

  for (const name of requested) {
    if (!present.has(name)) {
      issues.push({ kind: 'missing-input', key: documentIdFromName(name), inputs: [name] });
      rejected.set(documentIdFromName(name), 'missing-input');
      continue;
    }
    if (!name.toLowerCase().endsWith('.pdf')) {
      issues.push({ kind: 'not-a-pdf', key: documentIdFromName(name), inputs: [name] });
      rejected.set(documentIdFromName(name), 'not-a-pdf');
      continue;
    }
    planned.push({ name, documentId: documentIdFromName(name) });
  }

  const clash = preflight(planned);
  issues.push(...clash.issues);
  for (const [documentId, reason] of clash.rejected) rejected.set(documentId, reason);

  // Unique ids: two input files that share an id are one manifest entry, and
  // the preflight issue names both of them.
  const manifest = [
    ...new Set((manifestMode ? requested : found).map((name) => documentIdFromName(name))),
  ].sort();

  await mkdir(options.outputDir, { recursive: true });

  const promptIds: Record<string, string> = {};
  for (const documentId of manifest) promptIds[opaqueDocumentId(documentId)] = documentId;

  const records: DocumentRecord[] = [];
  const failures: DocumentFailure[] = [];
  const outputs: RunOutput[] = [];
  const statusById = new Map<string, ManifestStatus>();
  const manifestSha256 = sha256(Buffer.from(manifest.join('\n'), 'utf8'));

  for (const input of planned) {
    const { name, documentId } = input;
    if (rejected.has(documentId)) continue;

    const sourcePath = join(options.inputDir, name);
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
      const body = `${JSON.stringify(record, null, 2)}\n`;
      const bytes = Buffer.from(body, 'utf8');
      await writeFile(join(options.outputDir, `${documentId}.json`), bytes);
      records.push(record);
      outputs.push({
        documentId,
        file: `${documentId}.json`,
        bytes: bytes.length,
        sha256: sha256(bytes),
      });
      statusById.set(documentId, { documentId, status: 'successful' });
    } catch (error) {
      failures.push({
        documentId,
        sourcePath,
        error: error instanceof Error ? error.name : 'Error',
        message: error instanceof Error ? error.message : String(error),
      });
      statusById.set(documentId, { documentId, status: 'failed' });
    }
  }

  for (const [documentId, reason] of rejected) {
    statusById.set(documentId, { documentId, status: 'rejected', reason });
  }

  const runId = sha256(
    Buffer.from(JSON.stringify({ v: REPORT_SCHEMA_VERSION, manifest, startedAt }), 'utf8'),
  );
  const statuses = manifest.map(
    (documentId) =>
      statusById.get(documentId) ?? { documentId, status: 'rejected' as const, reason: 'no-status' },
  );
  const finishedAt = (options.now?.() ?? new Date()).toISOString();

  const report: RunReport = {
    schemaVersion: REPORT_SCHEMA_VERSION,
    runId,
    startedAt,
    finishedAt,
    inputMode: manifestMode ? 'manifest' : 'directory',
    manifestSource: options.manifestSource,
    manifestSha256,
    inputDir: options.inputDir,
    outputDir: options.outputDir,
    manifest,
    statuses,
    preflight: issues.sort((a, b) => a.kind.localeCompare(b.kind) || a.key.localeCompare(b.key)),
    documents: manifest.length,
    records: records.length,
    failed: statuses.filter((entry) => entry.status === 'failed').length,
    rejected: statuses.filter((entry) => entry.status === 'rejected').length,
    failures,
    outputs: outputs.sort((a, b) => a.documentId.localeCompare(b.documentId)),
    runInfo: options.runInfo,
    promptIds,
  };
  await writeFile(join(options.outputDir, REPORT_FILE), `${JSON.stringify(report, null, 2)}\n`);

  return { records, failures, report };
}
