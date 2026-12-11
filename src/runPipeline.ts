import { mkdir, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { extractDocument } from './extractor';
import type { Extractor } from './extractor';
import { opaqueDocumentId } from './ids';
import { pdfToPages } from './pdfToPages';
import type { OcrFunction } from './pdfToPages';
import { readAndHash, sha256 } from './provenance';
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
  /**
   * The dataset manifest that selected the inputs, with the SHA-256 of its exact
   * bytes. Its presence is what makes the run manifest mode.
   */
  manifest?: RunManifestBinding;
  /** Local path of the manifest. Local-only provenance; never in a shareable report. */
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
export const REPORT_SCHEMA_VERSION = 3;

/**
 * What a digest comparison against one input actually establishes. The three
 * values are mutually exclusive.
 *
 * - verified-against-upstream-digest: the bytes matched a digest from the
 *   dataset host, so the file is the object the host published at that revision.
 * - matched-recorded-metadata: the bytes matched only the downloader's own
 *   record (size and SHA-256). This proves the file is the same local bytes as
 *   before, not that the host still serves them.
 * - not-compared: no digest was available or no comparison was made. Nothing
 *   about the file's identity is established beyond its bytes at run time.
 */
export type DigestCheckStatus =
  | 'verified-against-upstream-digest'
  | 'matched-recorded-metadata'
  | 'not-compared';

/**
 * One input the run was asked to process, with the facts that identify it.
 * `file` is a local file name: keep it in local-only provenance.
 */
export interface RunInputIdentity {
  documentId: string;
  /** Logical path inside the dataset, when the input came from a manifest. */
  datasetPath?: string;
  /** Local file name in the input folder. Local-only provenance. */
  file?: string;
  bytes?: number;
  /** SHA-256 of the local bytes at run time. */
  sha256?: string;
  digestCheck: DigestCheckStatus;
}

/** One selected manifest document. Local file name; never in a shareable report. */
export interface RunManifestDocument {
  datasetPath: string;
  file: string;
  bytes: number;
  sha256: string;
  digestCheck: DigestCheckStatus;
}

/** What the run report keeps about the exact manifest bytes it used. */
export interface RunManifestBinding {
  /** SHA-256 over the exact manifest bytes. */
  sha256: string;
  source: string;
  revision: string;
  labelsSha256?: string;
  documents: RunManifestDocument[];
}

export interface RunReport {
  schemaVersion: number;
  /** Identifies this run and its input set. See computeRunId(). */
  runId: string;
  startedAt: string;
  finishedAt: string;
  /** How the input set was chosen. */
  inputMode: 'directory' | 'manifest';
  /** Local manifest path when inputMode is 'manifest'. Local only. */
  manifestSource?: string;
  /**
   * SHA-256 over the exact manifest bytes in manifest mode; empty string in
   * directory mode. This is a byte hash, not a hash of the id list.
   */
  manifestSha256: string;
  /** Dataset source and revision recorded from the manifest. */
  dataset?: { source: string; revision: string; labelsSha256?: string };
  /** SHA-256 of the documented input identity list, for both modes. */
  inputSetSha256: string;
  /** One identity per manifest id, sorted by documentId. */
  inputs: RunInputIdentity[];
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

/** The stable input facts a run id is built from. No time, no outcome. */
export interface RunIdFacts {
  schemaVersion: number;
  inputMode: 'directory' | 'manifest';
  manifestSha256: string;
  source?: string;
  revision?: string;
  inputs: Array<{
    documentId: string;
    datasetPath?: string;
    bytes?: number;
    sha256?: string;
  }>;
}

function canonicalInputs(inputs: RunIdFacts['inputs']): string[] {
  return [...inputs]
    .map((input) =>
      [
        input.documentId,
        input.datasetPath ?? '',
        input.bytes === undefined ? '' : String(input.bytes),
        input.sha256 ?? '',
      ].join('\t'),
    )
    .sort();
}

/**
 * Deterministic run id: SHA-256 over the report schema, the input mode, the
 * exact manifest-byte hash (empty in directory mode), the dataset source and
 * revision, and the sorted input identities (document id, logical dataset path,
 * byte count, local SHA-256). It never uses a clock, a status, a failure or a
 * score, so scoring cannot change it.
 */
export function computeRunId(facts: RunIdFacts): string {
  return sha256(
    Buffer.from(
      JSON.stringify({
        v: facts.schemaVersion,
        inputMode: facts.inputMode,
        manifestSha256: facts.manifestSha256,
        source: facts.source ?? null,
        revision: facts.revision ?? null,
        inputs: canonicalInputs(facts.inputs),
      }),
      'utf8',
    ),
  );
}

/** SHA-256 over the same sorted input identity lines, without run-level facts. */
export function computeInputSetSha256(inputs: RunIdFacts['inputs']): string {
  return sha256(Buffer.from(canonicalInputs(inputs).join('\n'), 'utf8'));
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

  const manifestMode = options.inputs !== undefined || options.manifest !== undefined;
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

  // Identity per manifest id. Manifest mode takes the hash the selection
  // checked; directory mode hashes the local bytes under a documented scheme
  // (file name, byte count, SHA-256) and never claims an upstream digest.
  const boundById = new Map(
    (options.manifest?.documents ?? []).map((doc) => [documentIdFromName(doc.file), doc] as const),
  );
  const inputs: RunInputIdentity[] = [];
  for (const documentId of manifest) {
    const bound = boundById.get(documentId);
    if (bound) {
      inputs.push({
        documentId,
        datasetPath: bound.datasetPath,
        file: bound.file,
        bytes: bound.bytes,
        sha256: bound.sha256,
        digestCheck: bound.digestCheck,
      });
      continue;
    }
    const names = planned.filter((input) => input.documentId === documentId);
    const name = names.length === 1 ? names[0]!.name : undefined;
    const local = name
      ? await readAndHash(join(options.inputDir, name)).catch(() => undefined)
      : undefined;
    inputs.push({
      documentId,
      ...(name ? { file: name } : {}),
      ...(local ? { bytes: local.bytes.length, sha256: local.sha256 } : {}),
      digestCheck: 'not-compared',
    });
  }

  const records: DocumentRecord[] = [];
  const failures: DocumentFailure[] = [];
  const outputs: RunOutput[] = [];
  const statusById = new Map<string, ManifestStatus>();
  const manifestSha256 = options.manifest?.sha256 ?? '';
  const inputSetSha256 = computeInputSetSha256(inputs);
  const source = options.manifest?.source;
  const revision = options.manifest?.revision;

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

  const runId = computeRunId({
    schemaVersion: REPORT_SCHEMA_VERSION,
    inputMode: manifestMode ? 'manifest' : 'directory',
    manifestSha256,
    source,
    revision,
    inputs,
  });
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
    dataset:
      options.manifest === undefined
        ? undefined
        : {
            source: options.manifest.source,
            revision: options.manifest.revision,
            labelsSha256: options.manifest.labelsSha256,
          },
    inputSetSha256,
    inputs,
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
