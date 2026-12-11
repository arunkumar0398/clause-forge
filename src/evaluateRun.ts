import { readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { loadLabels } from './loadLabels';
import { scoreRun } from './scoreRun';
import type { RunScore } from './scoreRun';
import { REPORT_FILE } from './runPipeline';
import type { RunReport } from './runPipeline';
import { checksumFor, readDatasetInfo } from './provenance';
import { NORMALIZATION_VERSION, OVERLAP_THRESHOLD, SCORING_VERSION } from './score';
import { PROMPT_HASH } from './geminiExtractor';
import type { DocumentRecord } from './types';

/** The machine-readable report written next to the records. */
export const SCORE_REPORT_FILE = 'score-report.json';
export const REPORT_SCHEMA_VERSION = 1;

const LABELS_FILE = 'CUAD_v1/CUAD_v1.json';

export interface ScoreReport {
  schemaVersion: number;
  generatedAt: string;
  repository: string;
  dataset: {
    source: string;
    revision: string;
    labelsPath: string;
    labelsVersion: string;
    labelsSha256: string;
    filesRecorded: number;
  };
  taxonomy: {
    version: string;
    mapped: Array<{ category: string; field: string; spans: number }>;
    review: Array<{ category: string; spans: number; reason?: string }>;
    unsupported: Array<{ category: string; spans: number }>;
    unknown: Array<{ category: string; spans: number }>;
    /** Answer spans per status, over the whole label file. */
    spanTotals: { mapped: number; review: number; unsupported: number; unknown: number };
    unsupportedProductFields: Array<{ field: string; reason: string }>;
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
    unit: string;
  };
  run: {
    manifestKnown: boolean;
    manifest: string[];
    model: string;
    provider: string;
    promptHash: string;
    promptHashSource: string;
    parameters: Record<string, string | number>;
  };
  coverage: RunScore['coverage'];
  fields: RunScore['fields'];
  endToEnd: RunScore['endToEnd'];
  overlap: { threshold: number; fields: RunScore['fields']; macroF1: number };
  macro: { exactF1: number; overlapF1: number };
  documents: RunScore['documents'];
  failures: Array<{ documentId: string; error: string; message?: string }>;
}

/** Tolerate an older or partial run report. Bad shapes give undefined. */
export function parseRunReport(raw: unknown): RunReport | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const report = raw as Partial<RunReport>;
  if (typeof report.records !== 'number' || !Array.isArray(report.failures)) return undefined;

  return {
    schemaVersion: typeof report.schemaVersion === 'number' ? report.schemaVersion : 0,
    inputDir: typeof report.inputDir === 'string' ? report.inputDir : '',
    outputDir: typeof report.outputDir === 'string' ? report.outputDir : '',
    // Older reports have no manifest. Keep undefined so coverage says so.
    manifest: Array.isArray(report.manifest)
      ? report.manifest.filter((id): id is string => typeof id === 'string')
      : undefined,
    documents: typeof report.documents === 'number' ? report.documents : 0,
    records: report.records,
    failed: typeof report.failed === 'number' ? report.failed : report.failures.length,
    failures: report.failures,
    runInfo: report.runInfo,
    promptIds: report.promptIds,
  };
}

export async function readRunReport(dir: string): Promise<RunReport | undefined> {
  let text: string;
  try {
    text = await readFile(join(dir, REPORT_FILE), 'utf8');
  } catch (error) {
    // No run report is allowed: coverage then says the manifest is unknown.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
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
  return report;
}

/** Record files in a folder, without the two report files. */
export async function recordFileNames(dir: string): Promise<string[]> {
  const names = await readdir(dir).catch(() => [] as string[]);
  return names
    .filter((name) => name.endsWith('.json') && name !== REPORT_FILE && name !== SCORE_REPORT_FILE)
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
}

export interface Evaluation {
  run: RunScore;
  report: ScoreReport;
  text: string;
}

function countByField(run: RunScore, key: 'mapped' | 'review' | 'unsupported' | 'unknown') {
  return run.taxonomy[key].map((entry) => ({
    category: entry.category,
    field: entry.field ?? '',
    spans: entry.spans,
    reason: entry.reason,
  }));
}

export function buildScoreReport(
  run: RunScore,
  input: {
    repository: string;
    labelsVersion: string;
    labelsSha256: string;
    dataset: { source: string; revision: string; filesRecorded: number };
    runReport?: RunReport;
    generatedAt: string;
  },
): ScoreReport {
  const runInfo = input.runReport?.runInfo;
  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    generatedAt: input.generatedAt,
    repository: input.repository,
    dataset: {
      source: input.dataset.source,
      revision: input.dataset.revision,
      labelsPath: LABELS_FILE,
      labelsVersion: input.labelsVersion,
      labelsSha256: input.labelsSha256,
      filesRecorded: input.dataset.filesRecorded,
    },
    taxonomy: {
      version: run.taxonomyVersion,
      mapped: run.taxonomy.mapped.map((entry) => ({
        category: entry.category,
        field: entry.field ?? '',
        spans: entry.spans,
      })),
      review: countByField(run, 'review').map(({ category, spans, reason }) => ({
        category,
        spans,
        reason,
      })),
      unsupported: countByField(run, 'unsupported').map(({ category, spans }) => ({ category, spans })),
      unknown: countByField(run, 'unknown').map(({ category, spans }) => ({ category, spans })),
      spanTotals: {
        mapped: run.taxonomy.mapped.reduce((sum, entry) => sum + entry.spans, 0),
        review: run.taxonomy.review.reduce((sum, entry) => sum + entry.spans, 0),
        unsupported: run.taxonomy.unsupported.reduce((sum, entry) => sum + entry.spans, 0),
        unknown: run.taxonomy.unknown.reduce((sum, entry) => sum + entry.spans, 0),
      },
      unsupportedProductFields: run.unsupportedProductFields,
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
        'exact scoring over the manifest; gold spans of documents with no score count as false negatives',
      unit: 'one CUAD answer span vs one field value from a record',
    },
    run: {
      manifestKnown: run.coverage.manifestKnown,
      manifest: input.runReport?.manifest ?? [],
      model: runInfo?.model ?? 'unknown',
      provider: runInfo?.provider ?? 'unknown',
      promptHash: runInfo?.promptHash ?? PROMPT_HASH,
      promptHashSource: runInfo?.promptHash ? 'run report' : 'current source',
      parameters: runInfo?.parameters ?? {},
    },
    coverage: run.coverage,
    fields: run.fields,
    endToEnd: run.endToEnd,
    overlap: {
      threshold: OVERLAP_THRESHOLD,
      fields: run.overlapFields,
      macroF1: run.macro.overlapF1,
    },
    macro: run.macro,
    documents: run.documents,
    failures: input.runReport?.failures ?? [],
  };
}

/** Load the records, score them, and build both report forms. */
export async function evaluateRun(options: EvaluateOptions): Promise<Evaluation> {
  const records = await readRecords(options.recordsDir);
  const runReport = await readRunReport(options.recordsDir);
  const labels = await loadLabels(options.labelsPath);
  const run = scoreRun(records, labels, {
    manifest: runReport?.manifest,
    failures: runReport?.failures,
  });

  const datasetInfo = await readDatasetInfo(join(dirname(options.labelsPath), 'dataset.json'));
  const report = buildScoreReport(run, {
    repository: options.repository ?? 'unknown',
    labelsVersion: labels.version,
    labelsSha256: checksumFor(datasetInfo, LABELS_FILE) ?? 'unknown',
    dataset: {
      source: datasetInfo?.source ?? 'unknown',
      revision: datasetInfo?.revision ?? 'unknown',
      filesRecorded: datasetInfo?.files.length ?? 0,
    },
    runReport,
    generatedAt: (options.now?.() ?? new Date()).toISOString(),
  });

  return { run, report, text: formatEvaluation(run) };
}

export function formatEvaluation(run: RunScore): string {
  const lines: string[] = [];
  const total = run.fields.find((field) => field.field === 'ALL');
  lines.push(
    total
      ? `${total.tp} true positives, ${total.fp} false positives, ${total.fn} false negatives (exact spans)`
      : 'no documents were scored',
  );
  lines.push(
    `macro F1 exact ${run.macro.exactF1.toFixed(3)}, overlap ${run.macro.overlapF1.toFixed(3)} (threshold ${OVERLAP_THRESHOLD})`,
  );
  const endToEnd = run.endToEnd.fields.find((field) => field.field === 'ALL');
  if (endToEnd) {
    lines.push(
      `end-to-end exact: ${endToEnd.tp} tp, ${endToEnd.fp} fp, ${endToEnd.fn} fn (documents with no score add false negatives)`,
    );
  }
  return lines.join('\n');
}

export async function writeScoreReport(dir: string, report: ScoreReport): Promise<string> {
  const path = join(dir, SCORE_REPORT_FILE);
  await writeFile(path, `${JSON.stringify(report, null, 2)}\n`);
  return path;
}

