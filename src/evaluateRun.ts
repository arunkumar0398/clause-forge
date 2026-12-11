import { readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parseLabels } from './loadLabels';
import type { CuadLabels } from './loadLabels';
import { scoreRun } from './scoreRun';
import type { LabelCoverage, RunScore, StatusCounts } from './scoreRun';
import { REPORT_FILE, REPORT_SCHEMA_VERSION } from './runPipeline';
import type { RunReport } from './runPipeline';
import { opaqueDocumentId } from './ids';
import {
  checksumFor,
  fileFor,
  manifestSha256,
  readAndHash,
  readDatasetInfo,
  sha256,
} from './provenance';
import type { DatasetInfo, UpstreamDigest } from './provenance';
import {
  METRIC_LIMITATIONS,
  METRIC_REASON,
  METRIC_STATUS,
  NORMALIZATION_VERSION,
  OVERLAP_THRESHOLD,
  SCORING_VERSION,
} from './score';
import { PROMPT_HASH } from './geminiExtractor';
import { parseDatasetManifest, readDatasetManifest } from './cuadManifest';
import type { DatasetManifest } from './cuadManifest';
import type { DocumentRecord } from './types';

/**
 * The shareable report, written next to the records.
 *
 * It must stand on its own outside this machine: every document id is an opaque
 * hash, there are no absolute paths, no contract file names, no gold titles, no
 * exception messages and no prompt-id map. The local-only companion file
 * (`score-report.local.json`) holds those details for debugging.
 */
export const SCORE_REPORT_FILE = 'score-report.json';
export const LOCAL_SCORE_REPORT_FILE = 'score-report.local.json';
export const REPORT_SCHEMA_VERSION_SCORE = 2;

const LABELS_FILE = 'CUAD_v1/CUAD_v1.json';

const MODE = {
  authoritative: 'A validated run report and its matching manifest define the input set, failures and outputs.',
  legacy: 'No valid run report was used. Records on disk are scored as exploratory input; manifest coverage and end-to-end metrics are not authoritative.',
} as const;

export interface ProvenanceHash {
  what: 'labels' | 'input';
  /** Logical dataset path, never a local path. */
  path?: string;
  algorithm: 'sha256';
  value: string;
  /**
   * 'upstream-digest' means the value was checked against a digest from the
   * dataset host. 'recorded-local-hash' means it was compared with the hash the
   * downloader recorded for its own bytes. 'none' means no record to check.
   */
  verifiedAgainst: 'upstream-digest' | 'recorded-local-hash' | 'none';
  matches: boolean;
}

export interface ShareableCoverage {
  authoritative: boolean;
  endToEndAuthoritative: boolean;
  manifestKnown: boolean;
  inputDocuments: number;
  processed: number;
  failed: number;
  rejected: number;
  missingOutputs: string[];
  staleRecords: string[];
  entries: Array<{ documentId: string; status: string; reason?: string }>;
  statusCounts: StatusCounts;
  documentsWithGold: number;
  documentsWithMappedGold: number;
  matchedIdentities: number;
  unmatchedIdentities: string[];
  unmatchedGold: string[];
  unscorable: Array<{ documentId: string; reason: string }>;
  scoredDocuments: number;
  duplicateRecordKeyCount: number;
  duplicateGoldKeyCount: number;
  labelCoverage: LabelCoverage[];
}

export interface ScoreReport {
  schemaVersion: number;
  generatedAt: string;
  repository: string;
  metric: {
    status: string;
    reason: string;
    unit: string;
    limitations: string[];
  };
  scoring: {
    version: string;
    normalization: string;
    exactRule: string;
    overlapRule: string;
    overlapThreshold: number;
    aggregation: string;
    macroRule: string;
    endToEndRule: string;
    offsetRule: string;
  };
  mode: {
    authoritative: boolean;
    legacy: boolean;
    manifestKnown: boolean;
    inputMode: 'directory' | 'manifest' | 'unknown';
    manifestSource?: string;
    note: string;
  };
  run: {
    runId: string | null;
    manifestKnown: boolean;
    manifestSha256: string;
    manifestOpaque: string[];
    model: string;
    provider: string;
    promptHash: string;
    promptHashSource: string;
    parameters: Record<string, string | number>;
    startedAt?: string;
  };
  dataset: {
    source: string;
    revision: string;
    labelsPath: string;
    labelsVersion: string;
    labelsSha256: string;
    recordedLabelsSha256: string | null;
    labelsCheck: 'verified' | 'mismatch' | 'not-recorded';
    filesRecorded: number;
    manifest?: { path: string; sha256: string; selected: number };
  };
  provenance: {
    valid: boolean;
    problems: string[];
    /** Weaker but not invalid provenance, e.g. no recorded hash to compare. */
    notes: string[];
    hashes: ProvenanceHash[];
    /** Output records checked against the run report. */
    outputs: {
      claimed: number;
      verified: number;
      missing: number;
      mismatched: number;
    };
  };
  taxonomy: {
    version: string;
    mapped: Array<{ category: string; field: string; spans: number }>;
    review: Array<{ category: string; spans: number; reason?: string }>;
    unsupported: Array<{ category: string; spans: number }>;
    unknown: Array<{ category: string; spans: number }>;
    spanTotals: { mapped: number; review: number; unsupported: number; unknown: number };
    unsupportedProductFields: Array<{ field: string; reason: string }>;
  };
  coverage: ShareableCoverage;
  fields: RunScore['fields'];
  endToEnd: RunScore['endToEnd'];
  overlap: { threshold: number; fields: RunScore['fields']; macroF1: number };
  macro: { exactF1: number; overlapF1: number };
  documents: Array<{ documentId: string; goldTitle: string; exact: RunScore['documents'][number]['exact']; overlap: RunScore['documents'][number]['overlap'] }>;
  failures: Array<{ documentId: string; error: string }>;
}

/** Local-only details. Never treat this file as shareable. */
export interface LocalScoreReport {
  schemaVersion: number;
  generatedAt: string;
  runId: string | null;
  /** Real document ids, in manifest order. */
  manifest: string[];
  /** Opaque id -> real document id/gold title. Debugging only. */
  documents: Array<{ documentId: string; goldTitle: string }>;
  failures: Array<{ documentId: string; error: string; message?: string }>;
  promptIds: Record<string, string>;
  notes: string[];
}

export interface OutputVerification {
  verified: string[];
  missing: string[];
  mismatched: string[];
}

/** The report is authoritative only when every field agrees with itself. */
export function validateRunReport(report: RunReport): string[] {
  const problems: string[] = [];
  if (report.schemaVersion < REPORT_SCHEMA_VERSION) {
    problems.push(`run report schema ${report.schemaVersion} is older than ${REPORT_SCHEMA_VERSION}`);
  }
  if (typeof report.runId !== 'string' || report.runId.length === 0) {
    problems.push('run report has no runId');
  }
  if (!Array.isArray(report.manifest) || report.manifest.length !== report.documents) {
    problems.push('manifest length does not match documents');
  }
  if (!Array.isArray(report.statuses)) {
    problems.push('run report has no statuses');
    return problems;
  }

  const manifest = report.manifest ?? [];
  const statusById = new Map<string, number>();
  for (const entry of report.statuses) {
    statusById.set(entry.documentId, (statusById.get(entry.documentId) ?? 0) + 1);
  }
  if (statusById.size !== manifest.length) {
    problems.push('statuses and manifest name different inputs');
  }
  for (const documentId of manifest) {
    if (statusById.get(documentId) !== 1) {
      problems.push(`status for ${opaqueDocumentId(documentId)} is missing or repeated`);
      break;
    }
  }

  const successes = report.statuses.filter((entry) => entry.status === 'successful');
  if (!Array.isArray(report.outputs) || report.outputs.length !== successes.length) {
    problems.push('outputs do not match the successful statuses');
  }
  for (const output of report.outputs ?? []) {
    const status = report.statuses.find((entry) => entry.documentId === output.documentId);
    if (status?.status !== 'successful') {
      problems.push('an output belongs to an input the run did not mark successful');
      break;
    }
  }
  if (report.records !== successes.length) {
    problems.push('record count does not match successful statuses');
  }
  if (report.failed !== report.statuses.filter((entry) => entry.status === 'failed').length) {
    problems.push('failed count does not match failed statuses');
  }
  if (report.rejected !== report.statuses.filter((entry) => entry.status === 'rejected').length) {
    problems.push('rejected count does not match rejected statuses');
  }
  return problems;
}

/** Check each claimed output file against the hash the run wrote. */
export async function verifyOutputs(
  dir: string,
  report: RunReport,
): Promise<OutputVerification> {
  const verified: string[] = [];
  const missing: string[] = [];
  const mismatched: string[] = [];
  for (const output of report.outputs) {
    let bytes: Buffer;
    try {
      bytes = await readFile(join(dir, output.file));
    } catch {
      missing.push(output.documentId);
      continue;
    }
    if (sha256(bytes) !== output.sha256) {
      mismatched.push(output.documentId);
      continue;
    }
    try {
      const parsed = JSON.parse(bytes.toString('utf8')) as Partial<DocumentRecord>;
      if (parsed.documentId !== output.documentId) {
        mismatched.push(output.documentId);
        continue;
      }
    } catch {
      mismatched.push(output.documentId);
      continue;
    }
    verified.push(output.documentId);
  }
  return { verified: verified.sort(), missing: missing.sort(), mismatched: mismatched.sort() };
}

export interface RunReportRead {
  report?: RunReport;
  problems: string[];
}

/** Tolerate an older or partial run report; the caller decides if it is usable. */
export function parseRunReport(raw: unknown): RunReport | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const report = raw as Partial<RunReport>;
  if (typeof report.records !== 'number' || !Array.isArray(report.failures)) return undefined;

  return {
    schemaVersion: typeof report.schemaVersion === 'number' ? report.schemaVersion : 0,
    runId: typeof report.runId === 'string' ? report.runId : '',
    startedAt: typeof report.startedAt === 'string' ? report.startedAt : '',
    finishedAt: typeof report.finishedAt === 'string' ? report.finishedAt : '',
    inputMode: report.inputMode === 'manifest' ? 'manifest' : 'directory',
    manifestSource: report.manifestSource,
    manifestSha256: typeof report.manifestSha256 === 'string' ? report.manifestSha256 : '',
    inputDir: typeof report.inputDir === 'string' ? report.inputDir : '',
    outputDir: typeof report.outputDir === 'string' ? report.outputDir : '',
    // Older reports have no manifest. Keep undefined so coverage says so.
    manifest: Array.isArray(report.manifest)
      ? report.manifest.filter((id): id is string => typeof id === 'string')
      : [],
    statuses: Array.isArray(report.statuses)
      ? report.statuses
          .filter(
            (entry): entry is RunReport['statuses'][number] =>
              !!entry && typeof entry.documentId === 'string' && typeof entry.status === 'string',
          )
          .map((entry) => ({ ...entry }))
      : [],
    preflight: Array.isArray(report.preflight) ? report.preflight : [],
    documents: typeof report.documents === 'number' ? report.documents : 0,
    records: report.records,
    failed: typeof report.failed === 'number' ? report.failed : report.failures.length,
    rejected: typeof report.rejected === 'number' ? report.rejected : 0,
    failures: report.failures,
    outputs: Array.isArray(report.outputs) ? report.outputs : [],
    runInfo: report.runInfo,
    promptIds: report.promptIds,
  };
}

export async function readRunReport(dir: string): Promise<RunReportRead> {
  let text: string;
  try {
    text = await readFile(join(dir, REPORT_FILE), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { problems: [`no ${REPORT_FILE} in the records folder`] };
    }
    throw error;
  }

  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(`${REPORT_FILE} is not valid JSON`);
  }
  const report = parseRunReport(raw);
  if (!report) throw new Error(`${REPORT_FILE} is not a run report`);
  return { report, problems: validateRunReport(report) };
}

/** Record files in a folder, without the report files. */
export async function recordFileNames(dir: string): Promise<string[]> {
  const names = await readdir(dir).catch(() => [] as string[]);
  return names
    .filter(
      (name) =>
        name.endsWith('.json') &&
        name !== REPORT_FILE &&
        name !== SCORE_REPORT_FILE &&
        name !== LOCAL_SCORE_REPORT_FILE,
    )
    .sort();
}

/** Read every record in the folder. A file that is not JSON is an error, not a skip. */
export async function readRecords(dir: string): Promise<DocumentRecord[]> {
  const records: DocumentRecord[] = [];
  for (const name of await recordFileNames(dir)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(await readFile(join(dir, name), 'utf8'));
    } catch (error) {
      throw new Error(
        `record ${name} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const record = parsed as Partial<DocumentRecord>;
    if (!record || typeof record.documentId !== 'string' || !record.clauses) {
      throw new Error(`record ${name} is not a document record`);
    }
    records.push({
      documentId: record.documentId,
      sourcePath: typeof record.sourcePath === 'string' ? record.sourcePath : '',
      clauses: record.clauses,
      warnings: Array.isArray(record.warnings) ? record.warnings : [],
    });
  }
  return records;
}

export interface EvaluateOptions {
  recordsDir: string;
  labelsPath: string;
  /** Commit sha of this repository, from the caller. 'unknown' when absent. */
  repository?: string;
  /** Fixed clock for tests. */
  now?: () => Date;
  /**
   * Score records that have no valid run report. The result is labelled
   * non-authoritative and must not be presented as a current-run result.
   */
  legacy?: boolean;
  /** Score even when the labels file does not match its recorded hash. */
  allowProvenanceMismatch?: boolean;
  /** Dataset manifest that selected the inputs, e.g. data/manifest.json. */
  manifestPath?: string;
  /** Folder of selected PDFs, default: <manifest dir>/raw. */
  rawDir?: string;
  /** Dataset card, default: <labels dir>/dataset.json. */
  datasetInfoPath?: string;
}

export interface Evaluation {
  run: RunScore;
  report: ScoreReport;
  local: LocalScoreReport;
  text: string;
}

function hashNote(file: { upstream?: UpstreamDigest } | undefined): ProvenanceHash['verifiedAgainst'] {
  if (file?.upstream?.verified) return 'upstream-digest';
  if (file) return 'recorded-local-hash';
  return 'none';
}

function opaqueIds(ids: string[]): string[] {
  return [...new Set(ids.map((id) => opaqueDocumentId(id)))].sort();
}

function shareableCoverage(run: RunScore): ShareableCoverage {
  const c = run.coverage;
  return {
    authoritative: c.authoritative,
    endToEndAuthoritative: c.endToEndAuthoritative,
    manifestKnown: c.manifestKnown,
    inputDocuments: c.inputDocuments,
    processed: c.processed,
    failed: c.failed,
    rejected: c.rejected,
    missingOutputs: opaqueIds(c.missingOutputs),
    staleRecords: opaqueIds(c.staleRecords),
    entries: c.entries.map((entry) =>
      entry.reason
        ? { documentId: opaqueDocumentId(entry.documentId), status: entry.status, reason: entry.reason }
        : { documentId: opaqueDocumentId(entry.documentId), status: entry.status },
    ),
    statusCounts: c.statusCounts,
    documentsWithGold: c.documentsWithGold,
    documentsWithMappedGold: c.documentsWithMappedGold,
    matchedIdentities: c.matchedIdentities,
    unmatchedIdentities: opaqueIds(c.unmatchedIdentities),
    unmatchedGold: opaqueIds(c.unmatchedGold),
    unscorable: c.unscorable.map((entry) => ({
      documentId: opaqueDocumentId(entry.documentId),
      reason: entry.reason,
    })),
    scoredDocuments: c.scoredDocuments,
    duplicateRecordKeyCount: c.duplicateRecordKeys.length,
    duplicateGoldKeyCount: c.duplicateGoldKeys.length,
    labelCoverage: c.labelCoverage,
  };
}

export interface BuildInput {
  repository: string;
  labelsVersion: string;
  labels: { sha256: string; recorded: string | null; check: ScoreReport['dataset']['labelsCheck']; note: ProvenanceHash['verifiedAgainst'] };
  dataset: DatasetInfo | undefined;
  datasetManifest?: { manifest: DatasetManifest; sha256: string };
  runReport?: RunReport;
  outputs: { claimed: number; verified: number; missing: number; mismatched: number };
  provenanceProblems: string[];
  provenanceNotes: string[];
  generatedAt: string;
}

export function buildScoreReport(run: RunScore, input: BuildInput): ScoreReport {
  const runInfo = input.runReport?.runInfo;
  const manifest = input.runReport?.manifest ?? [];

  const hashes: ProvenanceHash[] = [
    {
      what: 'labels',
      path: LABELS_FILE,
      algorithm: 'sha256',
      value: input.labels.sha256,
      verifiedAgainst: input.labels.note,
      matches: input.labels.check !== 'mismatch',
    },
  ];
  const selected = input.datasetManifest?.manifest.documents ?? [];
  for (const doc of selected) {
    const file = fileFor(input.dataset, doc.path);
    hashes.push({
      what: 'input',
      path: doc.path,
      algorithm: 'sha256',
      value: doc.sha256,
      verifiedAgainst: file?.upstream?.verified ? 'upstream-digest' : 'recorded-local-hash',
      matches: !file || file.sha256 === doc.sha256,
    });
  }

  return {
    schemaVersion: REPORT_SCHEMA_VERSION_SCORE,
    generatedAt: input.generatedAt,
    repository: input.repository,
    metric: {
      status: METRIC_STATUS,
      reason: METRIC_REASON,
      unit: 'one CUAD answer span (no offset comparison) vs one field value from a record',
      limitations: METRIC_LIMITATIONS,
    },
    scoring: {
      version: SCORING_VERSION,
      normalization: NORMALIZATION_VERSION,
      exactRule: 'normalized equality, one-to-one, greedy in prediction order',
      overlapRule: 'token Dice >= threshold, one-to-one, reported apart from exact',
      overlapThreshold: OVERLAP_THRESHOLD,
      aggregation: 'micro: counts summed over documents, then ratios',
      macroRule: 'mean F1 over fields with a gold span or a prediction',
      endToEndRule:
        'exact text scoring over the authoritative manifest; gold spans of documents with no score count as false negatives',
      offsetRule:
        'gold spans stay separate, including identical text at two offsets; predictions carry no offsets, so no offset-level comparison is made',
    },
    mode: {
      authoritative: run.coverage.authoritative,
      legacy: !run.coverage.authoritative,
      manifestKnown: run.coverage.manifestKnown,
      inputMode: input.runReport?.inputMode ?? 'unknown',
      manifestSource: input.runReport?.manifestSource,
      note: run.coverage.authoritative ? MODE.authoritative : MODE.legacy,
    },
    run: {
      runId: input.runReport?.runId || null,
      manifestKnown: run.coverage.manifestKnown,
      manifestSha256: manifest.length > 0 ? manifestSha256(manifest) : '',
      manifestOpaque: opaqueIds(manifest),
      model: runInfo?.model ?? 'unknown',
      provider: runInfo?.provider ?? 'unknown',
      promptHash: runInfo?.promptHash ?? PROMPT_HASH,
      promptHashSource: runInfo?.promptHash ? 'run report' : 'current source',
      parameters: runInfo?.parameters ?? {},
      startedAt: input.runReport?.startedAt || undefined,
    },
    dataset: {
      source: input.dataset?.source ?? 'unknown',
      revision: input.dataset?.revision ?? 'unknown',
      labelsPath: LABELS_FILE,
      labelsVersion: input.labelsVersion,
      labelsSha256: input.labels.sha256,
      recordedLabelsSha256: input.labels.recorded,
      labelsCheck: input.labels.check,
      filesRecorded: input.dataset?.files.length ?? 0,
      manifest: input.datasetManifest
        ? {
            path: 'data/manifest.json',
            sha256: input.datasetManifest.sha256,
            selected: input.datasetManifest.manifest.documents.length,
          }
        : undefined,
    },
    provenance: {
      valid: input.provenanceProblems.length === 0 && input.labels.check !== 'mismatch',
      problems: input.provenanceProblems,
      notes: input.provenanceNotes,
      hashes,
      outputs: input.outputs,
    },
    taxonomy: {
      version: run.taxonomyVersion,
      mapped: run.taxonomy.mapped.map((entry) => ({
        category: entry.category,
        field: entry.field ?? '',
        spans: entry.spans,
      })),
      review: run.taxonomy.review.map((entry) => ({
        category: entry.category,
        spans: entry.spans,
        reason: entry.reason,
      })),
      unsupported: run.taxonomy.unsupported.map((entry) => ({
        category: entry.category,
        spans: entry.spans,
      })),
      unknown: run.taxonomy.unknown.map((entry) => ({
        category: entry.category,
        spans: entry.spans,
      })),
      spanTotals: {
        mapped: run.taxonomy.mapped.reduce((sum, entry) => sum + entry.spans, 0),
        review: run.taxonomy.review.reduce((sum, entry) => sum + entry.spans, 0),
        unsupported: run.taxonomy.unsupported.reduce((sum, entry) => sum + entry.spans, 0),
        unknown: run.taxonomy.unknown.reduce((sum, entry) => sum + entry.spans, 0),
      },
      unsupportedProductFields: run.unsupportedProductFields,
    },
    coverage: shareableCoverage(run),
    fields: run.fields,
    endToEnd: run.endToEnd,
    overlap: {
      threshold: OVERLAP_THRESHOLD,
      fields: run.overlapFields,
      macroF1: run.macro.overlapF1,
    },
    macro: run.macro,
    documents: run.documents.map((doc) => ({
      documentId: opaqueDocumentId(doc.documentId),
      goldTitle: opaqueDocumentId(doc.goldTitle),
      exact: doc.exact,
      overlap: doc.overlap,
    })),
    failures: (input.runReport?.failures ?? []).map((failure) => ({
      documentId: opaqueDocumentId(failure.documentId),
      error: failure.error,
    })),
  };
}

/** Load the records, score them, and build both report forms. */
export async function evaluateRun(options: EvaluateOptions): Promise<Evaluation> {
  const labelsRead = await readAndHash(options.labelsPath).catch((error: Error) => {
    throw new Error(`labels file: ${error.message}`);
  });
  let labels: CuadLabels;
  try {
    labels = parseLabels(JSON.parse(labelsRead.bytes.toString('utf8')));
  } catch (error) {
    throw new Error(
      `${options.labelsPath} is not a CUAD label file: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const datasetInfoPath =
    options.datasetInfoPath ?? join(dirname(options.labelsPath), 'dataset.json');
  const datasetInfo = await readDatasetInfo(datasetInfoPath);
  const recordedLabels = checksumFor(datasetInfo, LABELS_FILE) ?? null;
  const labelsCheck: ScoreReport['dataset']['labelsCheck'] = !recordedLabels
    ? 'not-recorded'
    : recordedLabels === labelsRead.sha256
      ? 'verified'
      : 'mismatch';
  if (labelsCheck === 'mismatch' && !options.allowProvenanceMismatch) {
    throw new Error(
      `labels checksum mismatch: dataset.json records ${recordedLabels}, the file hashes to ${labelsRead.sha256}. Refusing to score; run npm run fetch:data again.`,
    );
  }

  const { report: runReport, problems: reportProblems } = await readRunReport(options.recordsDir);
  const records = await readRecords(options.recordsDir);

  let authoritative = false;
  let verification: OutputVerification = { verified: [], missing: [], mismatched: [] };
  if (runReport && reportProblems.length === 0) {
    verification = await verifyOutputs(options.recordsDir, runReport);
    authoritative = true;
  }

  if (!authoritative) {
    if (records.length === 0) {
      throw new Error(
        `No valid run report and no records in ${options.recordsDir}. Run the pipeline first.`,
      );
    }
    if (!options.legacy) {
      throw new Error(
        `Run report is not usable (${reportProblems.join('; ') || 'unknown problem'}). ` +
          'Scoring these records as a current run would be wrong. ' +
          'Pass --legacy to score them as non-authoritative exploratory input.',
      );
    }
  }

  const run = scoreRun(records, labels, {
    manifest: authoritative ? runReport?.manifest : undefined,
    failures: authoritative ? runReport?.failures : undefined,
    statuses: authoritative ? runReport?.statuses : undefined,
    verifiedRecords: authoritative ? verification.verified : undefined,
    recordFiles: records.map((record) => record.documentId),
    mismatchedRecords: authoritative ? verification.mismatched : [],
    authoritative,
  });

  const provenanceProblems: string[] = [];
  let datasetManifest: { manifest: DatasetManifest; sha256: string } | undefined;
  if (options.manifestPath) {
    const manifestRead = await readAndHash(options.manifestPath).catch(() => undefined);
    const parsed = manifestRead ? parseDatasetManifest(JSON.parse(manifestRead.bytes.toString('utf8'))) : undefined;
    if (!manifestRead || !parsed) {
      provenanceProblems.push('dataset manifest is missing or unreadable');
    } else {
      datasetManifest = { manifest: parsed, sha256: manifestRead.sha256 };
      if (datasetInfo && parsed.revision !== datasetInfo.revision) {
        provenanceProblems.push('dataset manifest revision does not match dataset.json');
      }
      const rawDir = options.rawDir ?? join(dirname(options.manifestPath), 'raw');
      for (const doc of parsed.documents) {
        const local = await readAndHash(join(rawDir, doc.file)).catch(() => undefined);
        if (!local) provenanceProblems.push(`${doc.path}: selected input file is missing locally`);
        else if (local.sha256 !== doc.sha256) {
          provenanceProblems.push(`${doc.path}: local input bytes do not match the manifest`);
        }
        const file = fileFor(datasetInfo, doc.path);
        if (!file) provenanceProblems.push(`${doc.path}: not in dataset.json`);
        else if (file.sha256 !== doc.sha256) {
          provenanceProblems.push(`${doc.path}: manifest hash does not match dataset.json`);
        }
      }
    }
  }
  if (runReport && authoritative && (verification.missing.length > 0 || verification.mismatched.length > 0)) {
    provenanceProblems.push('some claimed records are missing or do not match the run report');
  }
  if (runReport && !authoritative) {
    provenanceProblems.push('no usable run report; results are legacy and not authoritative');
  }
  const provenanceNotes: string[] = [];
  if (labelsCheck === 'not-recorded') {
    provenanceNotes.push(
      'no recorded labels hash; the shown SHA-256 is an identity hash of the local bytes only',
    );
  }
  if (!options.manifestPath) {
    provenanceNotes.push('no dataset manifest supplied; only the run report ties the inputs to this run');
  }

  const generatedAt = (options.now?.() ?? new Date()).toISOString();
  const report = buildScoreReport(run, {
    repository: options.repository ?? 'unknown',
    labelsVersion: labels.version,
    labels: {
      sha256: labelsRead.sha256,
      recorded: recordedLabels,
      check: labelsCheck,
      note: hashNote(fileFor(datasetInfo, LABELS_FILE)),
    },
    dataset: datasetInfo,
    datasetManifest,
    runReport: authoritative ? runReport : undefined,
    outputs: {
      claimed: runReport?.outputs.length ?? 0,
      verified: verification.verified.length,
      missing: verification.missing.length,
      mismatched: verification.mismatched.length,
    },
    provenanceProblems,
    provenanceNotes,
    generatedAt,
  });

  const local: LocalScoreReport = {
    schemaVersion: REPORT_SCHEMA_VERSION_SCORE,
    generatedAt,
    runId: runReport?.runId ?? null,
    manifest: authoritative ? (runReport?.manifest ?? []) : records.map((r) => r.documentId).sort(),
    documents: run.documents.map((doc) => ({ documentId: doc.documentId, goldTitle: doc.goldTitle })),
    failures: (runReport?.failures ?? []).map((failure) => ({
      documentId: failure.documentId,
      error: failure.error,
      message: failure.message,
    })),
    promptIds: runReport?.promptIds ?? {},
    notes: [
      'Local only. Holds real document ids and exception messages. Do not share.',
      ...provenanceProblems,
      ...provenanceNotes,
    ],
  };

  return { run, report, local, text: formatEvaluation(run) };
}

export function formatEvaluation(run: RunScore): string {
  const lines: string[] = [];
  lines.push(`metric: ${METRIC_STATUS} text comparison (not CUAD span accuracy)`);
  lines.push(
    run.coverage.authoritative
      ? 'mode: authoritative run report'
      : 'mode: legacy, records only (not authoritative)',
  );
  const total = run.fields.find((field) => field.field === 'ALL');
  lines.push(
    total
      ? `${total.tp} true positives, ${total.fp} false positives, ${total.fn} false negatives (exact text spans)`
      : 'no documents were scored',
  );
  lines.push(
    `macro F1 exact ${run.macro.exactF1.toFixed(3)}, overlap ${run.macro.overlapF1.toFixed(3)} (threshold ${OVERLAP_THRESHOLD})`,
  );
  const endToEnd = run.endToEnd.fields.find((field) => field.field === 'ALL');
  if (endToEnd) {
    lines.push(
      `end-to-end exact: ${endToEnd.tp} tp, ${endToEnd.fp} fp, ${endToEnd.fn} fn` +
        (run.endToEnd.authoritative
          ? ' (gold spans of unscored manifest documents add false negatives)'
          : ' (legacy: not authoritative)'),
    );
  }
  return lines.join('\n');
}

export async function writeScoreReport(dir: string, report: ScoreReport): Promise<string> {
  const path = join(dir, SCORE_REPORT_FILE);
  await writeFile(path, `${JSON.stringify(report, null, 2)}\n`);
  return path;
}

export async function writeLocalScoreReport(
  dir: string,
  report: LocalScoreReport,
): Promise<string> {
  const path = join(dir, LOCAL_SCORE_REPORT_FILE);
  await writeFile(path, `${JSON.stringify(report, null, 2)}\n`);
  return path;
}
