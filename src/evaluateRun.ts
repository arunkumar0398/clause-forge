import { readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { parseLabels } from './loadLabels';
import type { CuadLabels } from './loadLabels';
import { scoreRun } from './scoreRun';
import type { LabelCoverage, RunScore, StatusCounts } from './scoreRun';
import {
  REPORT_FILE,
  REPORT_SCHEMA_VERSION,
  computeInputSetSha256,
  computeRunId,
} from './runPipeline';
import type { DigestCheckStatus, RunInputIdentity, RunReport } from './runPipeline';
import { opaqueDocumentId } from './ids';
import {
  checksumFor,
  fileFor,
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
import { readDatasetManifestBytes } from './cuadManifest';
import type { DatasetManifest } from './cuadManifest';
import type { DocumentRecord } from './types';

/**
 * The shareable report, written next to the records.
 *
 * It must stand on its own outside this machine: every document id is an opaque
 * pseudonym, there are no absolute paths, no contract or gold names, no dataset
 * file paths, no exception messages and no prompt-id map. The local-only
 * companion file (`score-report.local.json`) holds those details for debugging.
 *
 * The opaque ids are deterministic hashes of the real ids. They are
 * pseudonymous, not anonymizing: a person who can guess a document name can
 * confirm a match. Never publish a shareable report next to a name list.
 */
export const SCORE_REPORT_FILE = 'score-report.json';
export const LOCAL_SCORE_REPORT_FILE = 'score-report.local.json';
export const REPORT_SCHEMA_VERSION_SCORE = 3;

const LABELS_FILE = 'CUAD_v1/CUAD_v1.json';
/** Logical name used in the shareable report. Never the user's local path. */
const MANIFEST_LOGICAL_PATH = 'data/manifest.json';

const MODE = {
  authoritative:
    'A validated run report and its recorded inputs define the input set, statuses, failures and outputs.',
  legacy:
    'No valid run report was used. Records on disk are scored as exploratory input; manifest coverage and end-to-end metrics are not authoritative.',
} as const;

const DIGEST_CHECKS: DigestCheckStatus[] = [
  'verified-against-upstream-digest',
  'matched-recorded-metadata',
  'not-compared',
];

const RUN_STATUSES = ['successful', 'failed', 'rejected'] as const;

export interface ProvenanceHash {
  what: 'labels' | 'input';
  /** Fixed logical dataset path, for the labels file only. */
  path?: string;
  /** Opaque document id for an input. */
  documentId?: string;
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
  /** False when the labels are unavailable: every gold-derived count is unknown. */
  goldKnown: boolean;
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
  /**
   * Whether the metric numbers are present at all. `available: false` means the
   * gold annotations could not be read or validated: the fields below are empty
   * on purpose and no zero count means "no gold spans".
   */
  metrics: {
    available: boolean;
    goldAnnotations: 'read' | 'missing' | 'invalid';
    reason?: string;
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
    note: string;
  };
  run: {
    runId: string | null;
    manifestKnown: boolean;
    /** SHA-256 over the exact manifest bytes; empty in directory mode. */
    manifestSha256: string;
    /** SHA-256 over the sorted recorded input identities. */
    inputSetSha256: string;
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
    labelsCheck: 'verified' | 'mismatch' | 'not-recorded' | 'unavailable';
    filesRecorded: number;
    manifest?: { path: string; sha256: string; selected: number };
  };
  provenance: {
    valid: boolean;
    /** True only when the exact manifest bytes were read again during scoring. */
    manifestReverified: boolean;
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
  /** Recorded input identities, including local file names. Debugging only. */
  inputs: RunInputIdentity[];
  /** Local manifest path, when one was used. */
  manifestPath?: string;
  /** Opaque id -> real document id/gold title. Debugging only. */
  documents: Array<{ documentId: string; goldTitle: string }>;
  failures: Array<{ documentId: string; error: string; message?: string }>;
  runProblems: string[];
  promptIds: Record<string, string>;
  notes: string[];
}

export interface OutputVerification {
  verified: string[];
  missing: string[];
  mismatched: string[];
}

/**
 * A safe output file name: one plain file directly inside the records folder.
 * Absolute paths, drive letters, separators and `..` are rejected, so a report
 * cannot point the evaluator outside its own folder.
 */
export function isSafeOutputFile(file: string): boolean {
  if (file.length === 0 || file.length > 255) return false;
  if (!file.endsWith('.json')) return false;
  if (isAbsolute(file)) return false;
  if (/^[A-Za-z]:/.test(file)) return false;
  if (file.includes('/') || file.includes('\\')) return false;
  if (file.includes('..')) return false;
  if (file !== file.trim()) return false;
  return true;
}

function isHex64(value: string): boolean {
  return /^[0-9a-f]{64}$/.test(value);
}

function duplicateValues(values: string[]): string[] {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) repeated.add(value);
    seen.add(value);
  }
  return [...repeated];
}

/**
 * Check a run report against itself. Returns safe messages: opaque ids only, no
 * local paths, no filenames and no exception text.
 *
 * What this proves: the report's counts, statuses, inputs and outputs agree, its
 * ids are unique, its output names stay inside the records folder, and its runId
 * matches the documented input facts. What it does not prove: that a person did
 * not rewrite the report and every hash together. Hashes are integrity checks,
 * not a signature and not an audit trail. The exact-manifest-byte check needs
 * the manifest file and happens during scoring (see evaluateRun).
 */
export function validateRunReport(report: RunReport): string[] {
  const problems: string[] = [];
  if (report.schemaVersion < REPORT_SCHEMA_VERSION) {
    problems.push(`run report schema ${report.schemaVersion} is older than ${REPORT_SCHEMA_VERSION}`);
  }
  if (typeof report.runId !== 'string' || !isHex64(report.runId)) {
    problems.push('run report has no valid runId');
  }
  if (report.inputMode !== 'directory' && report.inputMode !== 'manifest') {
    problems.push('run report has an unknown input mode');
  }
  if (!Array.isArray(report.manifest) || report.manifest.length !== report.documents) {
    problems.push('manifest length does not match documents');
  }
  if (!Array.isArray(report.statuses)) {
    problems.push('run report has no statuses');
    return problems;
  }
  if (!Array.isArray(report.outputs)) {
    problems.push('run report has no outputs');
    return problems;
  }
  if (!Array.isArray(report.inputs)) {
    problems.push('run report has no input identities');
    return problems;
  }
  if (!Array.isArray(report.failures)) {
    problems.push('run report has no failures list');
    return problems;
  }

  const manifest = report.manifest ?? [];
  const manifestIds = new Set(manifest);
  if (manifestIds.size !== manifest.length) {
    problems.push('manifest repeats a document id');
  }

  const statusById = new Map<string, number>();
  for (const entry of report.statuses) {
    if (!entry || typeof entry.documentId !== 'string') {
      problems.push('a status entry has no document id');
      continue;
    }
    if (!RUN_STATUSES.includes(entry.status)) {
      problems.push(`a status for ${opaqueDocumentId(entry.documentId)} is not in the status enum`);
    }
    statusById.set(entry.documentId, (statusById.get(entry.documentId) ?? 0) + 1);
  }
  for (const documentId of manifest) {
    if (statusById.get(documentId) !== 1) {
      problems.push(`status for ${opaqueDocumentId(documentId)} is missing or repeated`);
      break;
    }
  }
  for (const documentId of statusById.keys()) {
    if (!manifestIds.has(documentId)) {
      problems.push('a status names an input that is not in the manifest');
      break;
    }
  }

  const statusOf = (id: string) => report.statuses.find((entry) => entry.documentId === id)?.status;
  const successful = report.statuses.filter((entry) => entry.status === 'successful');
  const failed = report.statuses.filter((entry) => entry.status === 'failed');
  const rejected = report.statuses.filter((entry) => entry.status === 'rejected');

  if (report.records !== successful.length) {
    problems.push('record count does not match successful statuses');
  }
  if (report.failed !== failed.length) {
    problems.push('failed count does not match failed statuses');
  }
  if (report.rejected !== rejected.length) {
    problems.push('rejected count does not match rejected statuses');
  }
  if (successful.length + failed.length + rejected.length !== manifest.length) {
    problems.push('status counts do not add up to the manifest');
  }

  if (duplicateValues(report.failures.map((failure) => failure.documentId)).length > 0) {
    problems.push('failures repeat a document id');
  }
  const failedIds = new Set(failed.map((entry) => entry.documentId));
  for (const failure of report.failures) {
    if (!failedIds.has(failure.documentId)) {
      problems.push(`failure list names ${opaqueDocumentId(failure.documentId)}, which is not failed`);
      break;
    }
  }
  for (const documentId of failedIds) {
    if (!report.failures.some((failure) => failure.documentId === documentId)) {
      problems.push(`failed input ${opaqueDocumentId(documentId)} has no failure entry`);
      break;
    }
  }

  if (duplicateValues(report.outputs.map((output) => output.documentId)).length > 0) {
    problems.push('outputs repeat a document id');
  }
  if (duplicateValues(report.outputs.map((output) => output.file)).length > 0) {
    problems.push('outputs repeat a file name');
  }
  if (report.outputs.length !== successful.length) {
    problems.push('outputs do not match the successful statuses');
  }
  for (const output of report.outputs) {
    if (statusOf(output.documentId) !== 'successful') {
      problems.push('an output belongs to an input the run did not mark successful');
      break;
    }
    if (!isSafeOutputFile(output.file)) {
      problems.push(`output ${opaqueDocumentId(output.documentId)} has an unsafe file name`);
    }
    if (!isHex64(output.sha256)) {
      problems.push(`output ${opaqueDocumentId(output.documentId)} has no valid SHA-256`);
    }
  }
  for (const entry of successful) {
    if (!report.outputs.some((output) => output.documentId === entry.documentId)) {
      problems.push(`successful input ${opaqueDocumentId(entry.documentId)} has no output entry`);
      break;
    }
  }

  if (duplicateValues(report.inputs.map((input) => input.documentId)).length > 0) {
    problems.push('input identities repeat a document id');
  }
  if (report.inputs.length !== manifest.length) {
    problems.push('input identities do not match the manifest');
  }
  for (const input of report.inputs) {
    if (!manifestIds.has(input.documentId)) {
      problems.push('an input identity names an id that is not in the manifest');
      break;
    }
    if (!DIGEST_CHECKS.includes(input.digestCheck)) {
      problems.push(`input ${opaqueDocumentId(input.documentId)} has an unknown digest check`);
    }
    if ((input.bytes === undefined) !== (input.sha256 === undefined)) {
      problems.push(`input ${opaqueDocumentId(input.documentId)} has a byte count without a hash`);
    }
    if (input.sha256 !== undefined && !isHex64(input.sha256)) {
      problems.push(`input ${opaqueDocumentId(input.documentId)} has no valid SHA-256`);
    }
  }

  if (report.inputMode === 'manifest') {
    if (!isHex64(report.manifestSha256 ?? '')) {
      problems.push('manifest mode has no exact-byte manifest hash');
    }
    if (!report.dataset || typeof report.dataset.source !== 'string' || typeof report.dataset.revision !== 'string') {
      problems.push('manifest mode does not record the dataset source and revision');
    }
  } else {
    if (report.manifestSha256 !== '') {
      problems.push('directory mode must not claim a manifest-byte hash');
    }
    if (report.dataset !== undefined) {
      problems.push('directory mode must not record a dataset manifest');
    }
  }

  if (typeof report.inputSetSha256 !== 'string' || !isHex64(report.inputSetSha256)) {
    problems.push('run report has no valid input-set hash');
  } else if (report.inputSetSha256 !== computeInputSetSha256(report.inputs)) {
    problems.push('input-set hash does not match the recorded inputs');
  }

  if (isHex64(report.runId ?? '')) {
    const expected = computeRunId({
      schemaVersion: report.schemaVersion,
      inputMode: report.inputMode,
      manifestSha256: report.manifestSha256 ?? '',
      source: report.dataset?.source,
      revision: report.dataset?.revision,
      inputs: report.inputs,
    });
    if (expected !== report.runId) {
      problems.push('runId does not match its documented inputs');
    }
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
    if (!isSafeOutputFile(output.file)) {
      mismatched.push(output.documentId);
      continue;
    }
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
    manifestSource: typeof report.manifestSource === 'string' ? report.manifestSource : undefined,
    manifestSha256: typeof report.manifestSha256 === 'string' ? report.manifestSha256 : '',
    dataset:
      report.dataset &&
      typeof report.dataset === 'object' &&
      typeof report.dataset.source === 'string' &&
      typeof report.dataset.revision === 'string'
        ? {
            source: report.dataset.source,
            revision: report.dataset.revision,
            labelsSha256:
              typeof report.dataset.labelsSha256 === 'string'
                ? report.dataset.labelsSha256
                : undefined,
          }
        : undefined,
    inputSetSha256: typeof report.inputSetSha256 === 'string' ? report.inputSetSha256 : '',
    inputDir: typeof report.inputDir === 'string' ? report.inputDir : '',
    outputDir: typeof report.outputDir === 'string' ? report.outputDir : '',
    // Older reports have no manifest. Keep an empty list so coverage says so.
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
    inputs: Array.isArray(report.inputs)
      ? report.inputs
          .filter(
            (input): input is RunInputIdentity =>
              !!input && typeof input.documentId === 'string' && typeof input.digestCheck === 'string',
          )
          .map((input) => ({ ...input }))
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

function digestNote(check: DigestCheckStatus): ProvenanceHash['verifiedAgainst'] {
  if (check === 'verified-against-upstream-digest') return 'upstream-digest';
  if (check === 'matched-recorded-metadata') return 'recorded-local-hash';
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
    goldKnown: c.goldKnown,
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
  labels: {
    sha256: string;
    recorded: string | null;
    check: ScoreReport['dataset']['labelsCheck'];
    note: ProvenanceHash['verifiedAgainst'];
  };
  metrics: ScoreReport['metrics'];
  dataset: DatasetInfo | undefined;
  runReport?: RunReport;
  manifestReverified: boolean;
  outputs: { claimed: number; verified: number; missing: number; mismatched: number };
  provenanceProblems: string[];
  provenanceNotes: string[];
  generatedAt: string;
}

export function buildScoreReport(run: RunScore, input: BuildInput): ScoreReport {
  const runInfo = input.runReport?.runInfo;
  const recordedInputs = input.runReport?.inputs ?? [];

  const hashes: ProvenanceHash[] = [];
  if (input.labels.sha256) {
    hashes.push({
      what: 'labels',
      path: LABELS_FILE,
      algorithm: 'sha256',
      value: input.labels.sha256,
      verifiedAgainst: input.labels.note,
      matches: input.labels.check !== 'mismatch',
    });
  }
  // Input entries name only an opaque id: a dataset path would carry the
  // contract file name, so it stays in the local report.
  for (const entry of recordedInputs) {
    hashes.push({
      what: 'input',
      documentId: opaqueDocumentId(entry.documentId),
      algorithm: 'sha256',
      value: entry.sha256 ?? '',
      verifiedAgainst: digestNote(entry.digestCheck),
      matches: entry.sha256 !== undefined,
    });
  }

  const datasetSource = input.dataset?.source ?? input.runReport?.dataset?.source ?? 'unknown';
  const datasetRevision =
    input.dataset?.revision ?? input.runReport?.dataset?.revision ?? 'unknown';
  const manifestSelected =
    input.runReport?.dataset !== undefined ? recordedInputs.length : 0;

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
    metrics: input.metrics,
    scoring: {
      version: SCORING_VERSION,
      normalization: NORMALIZATION_VERSION,
      exactRule: 'normalized equality, one-to-one, greedy in prediction order',
      overlapRule: 'token Dice >= threshold, one-to-one, reported apart from exact',
      overlapThreshold: OVERLAP_THRESHOLD,
      aggregation: 'micro: counts summed over documents, then ratios',
      macroRule: 'mean F1 over fields with a gold span or a prediction',
      endToEndRule:
        'exact text scoring over the authoritative input set; gold spans of documents with no score, including failed and rejected inputs, count as false negatives',
      offsetRule:
        'gold spans stay separate, including identical text at two offsets; predictions carry no offsets, so no offset-level comparison is made',
    },
    mode: {
      authoritative: run.coverage.authoritative,
      legacy: !run.coverage.authoritative,
      manifestKnown: run.coverage.manifestKnown,
      inputMode: input.runReport?.inputMode ?? 'unknown',
      note: run.coverage.authoritative ? MODE.authoritative : MODE.legacy,
    },
    run: {
      runId: input.runReport?.runId || null,
      manifestKnown: run.coverage.manifestKnown,
      manifestSha256: input.runReport?.manifestSha256 ?? '',
      inputSetSha256: input.runReport?.inputSetSha256 ?? '',
      manifestOpaque: opaqueIds(recordedInputs.map((entry) => entry.documentId)),
      model: runInfo?.model ?? 'unknown',
      provider: runInfo?.provider ?? 'unknown',
      promptHash: runInfo?.promptHash ?? PROMPT_HASH,
      promptHashSource: runInfo?.promptHash ? 'run report' : 'current source',
      parameters: runInfo?.parameters ?? {},
      startedAt: input.runReport?.startedAt || undefined,
    },
    dataset: {
      source: datasetSource,
      revision: datasetRevision,
      labelsPath: LABELS_FILE,
      labelsVersion: input.labelsVersion,
      labelsSha256: input.labels.sha256,
      recordedLabelsSha256: input.labels.recorded,
      labelsCheck: input.labels.check,
      filesRecorded: input.dataset?.files.length ?? 0,
      manifest:
        input.runReport?.dataset !== undefined && input.runReport.inputMode === 'manifest'
          ? {
              path: MANIFEST_LOGICAL_PATH,
              sha256: input.runReport.manifestSha256,
              selected: manifestSelected,
            }
          : undefined,
    },
    provenance: {
      valid: input.provenanceProblems.length === 0 && input.labels.check !== 'mismatch',
      manifestReverified: input.manifestReverified,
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

/**
 * Compare the manifest supplied at scoring time with the one the run recorded.
 * Every problem uses an opaque id or an index: no local path, no filename.
 */
export function compareManifestBinding(
  input: {
    manifest: DatasetManifest;
    reported: RunReport;
    datasetInfo: DatasetInfo | undefined;
  },
): string[] {
  const problems: string[] = [];
  const { manifest, reported, datasetInfo } = input;

  if (manifest.count !== manifest.documents.length) {
    problems.push('the supplied manifest count does not match its document list');
  }
  const reportedDataset = reported.dataset;
  if (reportedDataset) {
    if (manifest.source !== reportedDataset.source) {
      problems.push('the supplied manifest source does not match the run report');
    }
    if (manifest.revision !== reportedDataset.revision) {
      problems.push('the supplied manifest revision does not match the run report');
    }
    if ((manifest.labels?.sha256 ?? '') !== (reportedDataset.labelsSha256 ?? '')) {
      problems.push('the supplied manifest labels hash does not match the run report');
    }
  }
  if (datasetInfo && reported.dataset) {
    if (datasetInfo.revision !== reported.dataset.revision) {
      problems.push('dataset.json revision does not match the run report');
    }
    if (datasetInfo.source !== reported.dataset.source) {
      problems.push('dataset.json source does not match the run report');
    }
  }

  const byPath = new Map(manifest.documents.map((doc) => [doc.path, doc] as const));
  if (byPath.size !== manifest.documents.length) {
    problems.push('the supplied manifest repeats a dataset path');
  }
  const reportedPaths = new Map(
    reported.inputs
      .filter((entry) => entry.datasetPath !== undefined)
      .map((entry) => [entry.datasetPath!, entry] as const),
  );
  if (reportedPaths.size !== reported.inputs.filter((entry) => entry.datasetPath !== undefined).length) {
    problems.push('the run report repeats a dataset path');
  }
  if (manifest.documents.length !== reported.inputs.length) {
    problems.push('the supplied manifest selects a different number of documents than the run report');
  }
  for (const doc of manifest.documents) {
    const recorded = reportedPaths.get(doc.path);
    if (!recorded) {
      problems.push('the supplied manifest selects a document the run did not record');
      continue;
    }
    if (recorded.bytes !== doc.bytes || recorded.sha256 !== doc.sha256) {
      problems.push(
        `input ${opaqueDocumentId(recorded.documentId)}: manifest byte count or hash changed`,
      );
    }
    if (recorded.file !== doc.file) {
      problems.push(`input ${opaqueDocumentId(recorded.documentId)}: manifest file name changed`);
    }
    const card = fileFor(datasetInfo, doc.path);
    if (datasetInfo) {
      if (!card) problems.push(`input ${opaqueDocumentId(recorded.documentId)}: not in dataset.json`);
      else if (card.sha256 !== doc.sha256 || card.bytes !== doc.bytes) {
        problems.push(
          `input ${opaqueDocumentId(recorded.documentId)}: manifest hash does not match dataset.json`,
        );
      }
    }
  }
  for (const entry of reported.inputs) {
    if (entry.datasetPath !== undefined && !byPath.has(entry.datasetPath)) {
      problems.push('the run recorded a document the supplied manifest does not select');
    }
  }
  if (!reportedPaths.size && reported.inputs.length > 0) {
    problems.push('the run report records no dataset paths for its inputs');
  }
  return problems;
}

/** Load the records, score them, and build both report forms. */
export async function evaluateRun(options: EvaluateOptions): Promise<Evaluation> {
  // The run report and its records first: they decide whether a run exists at
  // all, independent of whether the labels can be read.
  const { report: runReport, problems: reportProblems } = await readRunReport(options.recordsDir);
  const records = await readRecords(options.recordsDir);

  const datasetInfoPath =
    options.datasetInfoPath ?? join(dirname(options.labelsPath), 'dataset.json');
  const datasetInfo = await readDatasetInfo(datasetInfoPath);
  const recordedLabels = checksumFor(datasetInfo, LABELS_FILE) ?? null;

  let labels: CuadLabels | undefined;
  let labelsRead: { bytes: Buffer; sha256: string } | undefined;
  let goldAnnotations: ScoreReport['metrics']['goldAnnotations'] = 'missing';
  let metricsReason: string | undefined;

  try {
    labelsRead = await readAndHash(options.labelsPath);
  } catch {
    metricsReason = 'the CUAD labels file could not be read, so no gold span is known';
  }
  if (labelsRead) {
    try {
      labels = parseLabels(JSON.parse(labelsRead.bytes.toString('utf8')));
      goldAnnotations = 'read';
    } catch {
      goldAnnotations = 'invalid';
      metricsReason = 'the CUAD labels file could not be parsed, so no gold span is known';
    }
  }

  let labelsCheck: ScoreReport['dataset']['labelsCheck'] = 'unavailable';
  if (labelsRead) {
    labelsCheck = !recordedLabels
      ? 'not-recorded'
      : recordedLabels === labelsRead.sha256
        ? 'verified'
        : 'mismatch';
    if (labelsCheck === 'mismatch') {
      if (!options.allowProvenanceMismatch) {
        throw new Error(
          `labels checksum mismatch: dataset.json records ${recordedLabels}, the file hashes to ${labelsRead.sha256}. Refusing to score; run npm run fetch:data again.`,
        );
      }
      goldAnnotations = 'invalid';
      labels = undefined;
      metricsReason = 'the labels file does not match its recorded hash';
    }
  }

  let authoritative = false;
  let verification: OutputVerification = { verified: [], missing: [], mismatched: [] };
  if (runReport && reportProblems.length === 0) {
    verification = await verifyOutputs(options.recordsDir, runReport);
    authoritative = true;
  }

  if (!authoritative) {
    if (records.length === 0) {
      throw new Error(
        `No valid run report and no records in ${options.recordsDir}. ` +
          `Run report problems: ${reportProblems.join('; ') || 'unknown problem'}.`,
      );
    }
    if (!options.legacy) {
      throw new Error(
        `Run report is not usable (${reportProblems.join('; ') || 'unknown problem'}). ` +
          'Scoring these records as a current run would be wrong. ' +
          'Pass --legacy to score them as non-authoritative exploratory input.',
      );
    }
    if (!labels) {
      throw new Error(
        `${metricsReason ?? 'the labels are unavailable'}. Nothing can be scored, not even in legacy mode.`,
      );
    }
    if (options.manifestPath) {
      throw new Error(
        'no valid run report, so a dataset manifest cannot be attached to these records',
      );
    }
  }

  const provenanceProblems: string[] = [];
  const provenanceNotes: string[] = [];
  const localProblems: string[] = [];
  let manifestReverified = false;

  if (authoritative && runReport) {
    if (runReport.inputMode === 'directory') {
      if (options.manifestPath) {
        throw new Error(
          'this run used directory mode, so a dataset manifest must not be attached to it',
        );
      }
      provenanceNotes.push(
        'no dataset manifest was used; the run report records each input identity (document id, byte count, SHA-256)',
      );
    } else {
      if (options.manifestPath) {
        const supplied = await readDatasetManifestBytes(options.manifestPath);
        if (!supplied) {
          throw new Error('the supplied dataset manifest is missing or unreadable');
        }
        if (supplied.sha256 !== runReport.manifestSha256) {
          throw new Error(
            'the supplied dataset manifest is not the manifest this run used (byte hash mismatch)',
          );
        }
        const problems = compareManifestBinding({
          manifest: supplied.manifest,
          reported: runReport,
          datasetInfo,
        });
        if (problems.length > 0) {
          throw new Error(`run provenance does not match the supplied manifest: ${problems.join('; ')}`);
        }
        const rawDir = options.rawDir ?? join(dirname(options.manifestPath), 'raw');
        for (const entry of runReport.inputs) {
          if (!entry.file || entry.bytes === undefined || entry.sha256 === undefined) {
            throw new Error(
              `run report has no recorded identity for ${opaqueDocumentId(entry.documentId)}`,
            );
          }
          const local = await readAndHash(join(rawDir, entry.file)).catch(() => undefined);
          if (!local) {
            localProblems.push(`input ${entry.documentId}: selected file is missing from ${rawDir}`);
            provenanceProblems.push(
              `input ${opaqueDocumentId(entry.documentId)}: selected file is missing locally`,
            );
            continue;
          }
          if (local.bytes.length !== entry.bytes || local.sha256 !== entry.sha256) {
            localProblems.push(`input ${entry.documentId}: local bytes changed after the run`);
            provenanceProblems.push(
              `input ${opaqueDocumentId(entry.documentId)}: local bytes changed after the run`,
            );
          }
        }
        if (provenanceProblems.length > 0) {
          // A changed input invalidates the run: stop instead of scoring a report
          // whose provenance does not hold.
          throw new Error(
            `run provenance does not match: ${provenanceProblems.join('; ')}`,
          );
        }
        manifestReverified = true;
      } else {
        provenanceNotes.push(
          'the original dataset manifest bytes were not supplied, so the exact manifest hash is not independently re-verified; input identities and hashes come from the run report',
        );
      }
      if (runReport.dataset?.labelsSha256 && labelsRead && labelsRead.sha256 !== runReport.dataset.labelsSha256) {
        provenanceProblems.push('the labels file does not match the labels hash the run recorded');
        localProblems.push('the labels file does not match the labels hash the run recorded');
      }
    }

    if (verification.missing.length > 0 || verification.mismatched.length > 0) {
      provenanceProblems.push(
        `${verification.missing.length} claimed record(s) are missing and ${verification.mismatched.length} do not match the run report`,
      );
      localProblems.push(
        `missing records: ${verification.missing.join(', ') || 'none'}; mismatched records: ${verification.mismatched.join(', ') || 'none'}`,
      );
    }
  }

  if (!authoritative) {
    provenanceProblems.push('no usable run report; results are legacy and not authoritative');
    provenanceNotes.push('records on disk were scored without a validated run report');
  }
  if (labelsCheck === 'not-recorded') {
    provenanceNotes.push(
      'no recorded labels hash; the shown SHA-256 is an identity hash of the local bytes only',
    );
  }
  if (goldAnnotations !== 'read') {
    provenanceNotes.push(metricsReason ?? 'the gold annotations are unavailable');
  }

  const scoreLabels: CuadLabels = labels ?? { version: 'unavailable', documents: [] };
  const run = scoreRun(records, scoreLabels, {
    manifest: authoritative ? runReport?.manifest : undefined,
    failures: authoritative ? runReport?.failures : undefined,
    statuses: authoritative ? runReport?.statuses : undefined,
    verifiedRecords: authoritative ? verification.verified : undefined,
    recordFiles: records.map((record) => record.documentId),
    mismatchedRecords: authoritative ? verification.mismatched : [],
    authoritative,
    goldKnown: labels !== undefined,
  });

  // No annotations: report no numbers at all, and say why. Never zero silently.
  if (!labels) {
    run.documents = [];
    run.fields = [];
    run.overlapFields = [];
    run.macro = { exactF1: 0, overlapF1: 0 };
    run.endToEnd = { fields: [], macroF1: 0, authoritative: false };
    run.taxonomy = {
      version: 'unavailable',
      mapped: [],
      review: [],
      unsupported: [],
      unknown: [],
    };
  }

  const generatedAt = (options.now?.() ?? new Date()).toISOString();
  const report = buildScoreReport(run, {
    repository: options.repository ?? 'unknown',
    labelsVersion: labels?.version ?? 'unavailable',
    labels: {
      sha256: labelsRead?.sha256 ?? '',
      recorded: recordedLabels,
      check: labelsCheck,
      note: labelsCheck === 'unavailable' ? 'none' : hashNote(fileFor(datasetInfo, LABELS_FILE)),
    },
    metrics: {
      available: labels !== undefined,
      goldAnnotations,
      ...(metricsReason ? { reason: metricsReason } : {}),
    },
    dataset: datasetInfo,
    runReport: authoritative ? runReport : undefined,
    manifestReverified,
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
    runId: authoritative ? (runReport?.runId ?? null) : null,
    manifest: authoritative ? (runReport?.manifest ?? []) : records.map((r) => r.documentId).sort(),
    inputs: authoritative ? (runReport?.inputs ?? []) : [],
    manifestPath: runReport?.manifestSource,
    documents: run.documents.map((doc) => ({ documentId: doc.documentId, goldTitle: doc.goldTitle })),
    failures: (runReport?.failures ?? []).map((failure) => ({
      documentId: failure.documentId,
      error: failure.error,
      message: failure.message,
    })),
    runProblems: reportProblems,
    promptIds: runReport?.promptIds ?? {},
    notes: [
      'Local only. Holds real document ids, local paths and exception messages. Do not share.',
      ...provenanceProblems,
      ...localProblems,
      ...provenanceNotes,
      ...(labelsCheck === 'unavailable' ? [metricsReason ?? 'the labels are unavailable'].filter((line): line is string => !!line) : []),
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
  if (!run.coverage.goldKnown) {
    lines.push('metrics: unavailable (the gold annotations could not be read or validated)');
    return lines.join('\n');
  }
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
          ? ' (gold spans of unscored inputs add false negatives)'
          : ' (legacy or labels unavailable: not authoritative)'),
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
