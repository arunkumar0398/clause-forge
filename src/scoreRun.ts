import type { ClauseType, DocumentRecord, FieldScore } from './types';
import {
  SCORING_VERSION,
  combine,
  macroF1,
  makeScore,
  normalizedSpans,
  scoreField,
  uniqueSpans,
} from './score';
import type { FieldResult } from './score';
import {
  CROSSWALK_VERSION,
  fieldForCategory,
  mappedFields,
  taxonomySummary,
  unsupportedFields,
} from './taxonomy';
import type { TaxonomySummary } from './taxonomy';
import type { CuadLabels, LabeledDocument } from './loadLabels';

/**
 * A key that is the same for a PDF file name and its CUAD title. CUAD writes
 * "Union Dental Holdings, Inc._2005..." where the PDF is
 * "UnionDentalHoldingsInc_2005...", so compare letters and digits only.
 *
 * Two different documents can share a key. Callers must check for that and must
 * never let one document overwrite another in a map.
 */
export function documentKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/\.pdf$/, '')
    .replace(/[^a-z0-9]+/g, '');
}

/** Gold spans per mapped product field. Spans stay separate; nothing is joined. */
export function goldSpans(label: LabeledDocument): Partial<Record<ClauseType, string[]>> {
  const out: Partial<Record<ClauseType, string[]>> = {};
  for (const items of Object.values(label.clauses)) {
    for (const item of items) {
      const field = fieldForCategory(item.clause);
      if (!field) continue;
      (out[field] ??= []).push(item.text);
    }
  }
  return out;
}

/** Gold spans of one field, with repeated text at two offsets kept twice. */
export function goldSpanCount(label: LabeledDocument, field: ClauseType): number {
  return normalizedSpans(goldSpans(label)[field] ?? []).length;
}

export interface DocumentScore {
  documentId: string;
  /** The CUAD title this record was matched to. Local only. */
  goldTitle: string;
  exact: FieldScore[];
  overlap: FieldScore[];
}

/**
 * The status of one input in this evaluation. Precedence, highest first:
 *
 * 1. rejected   the run refused the input before processing; no record was written
 * 2. failed     the current run reported an error for it
 * 3. mismatched a record exists but its bytes do not match the run report
 * 4. stale      a record exists but the current run did not produce it
 * 5. missing    the run reports success but no record file is present
 * 6. ambiguous  the record or the label identity is not unique
 * 7. unmatched  a current-run record has no CUAD label
 * 8. scored     a current-run record matched exactly one label
 *
 * Only 'scored' adds to the exact table. Every other status keeps its input in
 * the coverage report and its gold spans in the end-to-end denominator.
 */
export type EntryStatus =
  | 'scored'
  | 'failed'
  | 'rejected'
  | 'mismatched'
  | 'stale'
  | 'missing'
  | 'ambiguous'
  | 'unmatched';

export interface InputEntry {
  documentId: string;
  status: EntryStatus;
  reason?: string;
}

export interface StatusCounts {
  manifest: number;
  scored: number;
  failed: number;
  rejected: number;
  mismatched: number;
  stale: number;
  missing: number;
  ambiguous: number;
  unmatched: number;
}

export interface LabelCoverage {
  field: ClauseType;
  /** Scored documents whose CUAD label has at least one span for this field. */
  documentsWithLabel: number;
  /** Documents that were scored. */
  documentsScored: number;
  /** documentsWithLabel / documentsScored. Never above 1. */
  coverage: number;
  /** Manifest documents with a label for this field, scored or not. */
  documentsWithLabelInManifest: number;
  /** documentsWithLabelInManifest / input documents. */
  manifestCoverage: number;
}

export interface UnscorableDocument {
  documentId: string;
  reason: string;
}

export interface Coverage {
  /** True only when a validated run report supplied the manifest. */
  authoritative: boolean;
  /** True when the end-to-end number covers the whole authoritative manifest. */
  endToEndAuthoritative: boolean;
  /** True when a run report gave the expected document list. */
  manifestKnown: boolean;
  /**
   * False when the CUAD labels could not be read or validated. Status and
   * coverage counts are still valid for the run, but every gold-derived count
   * (documentsWithGold, labelCoverage, all metrics) is unknown, not zero.
   */
  goldKnown: boolean;
  /** Documents the run was asked to process. */
  inputDocuments: number;
  /** Inputs with a current-run record (scored, unmatched or ambiguous). */
  processed: number;
  /** Failures recorded by the run report. */
  failed: number;
  /** Inputs the run rejected before processing. */
  rejected: number;
  /** In the manifest, not failed, and no record file. */
  missingOutputs: string[];
  /** Record files the current run did not produce. */
  staleRecords: string[];
  /** One entry per manifest document, with its final status. */
  entries: InputEntry[];
  statusCounts: StatusCounts;
  /** Unique manifest documents that have a CUAD label. */
  documentsWithGold: number;
  /** Unique manifest documents whose label has at least one mapped field. */
  documentsWithMappedGold: number;
  /** Records matched to exactly one label. */
  matchedIdentities: number;
  /** Current-run records with no CUAD label. */
  unmatchedIdentities: string[];
  /** Label documents that no manifest input matches. */
  unmatchedGold: string[];
  /** Unique manifest documents that could not be scored for identity reasons. */
  unscorable: UnscorableDocument[];
  scoredDocuments: number;
  duplicateRecordKeys: Array<{ key: string; documentIds: string[] }>;
  duplicateGoldKeys: Array<{ key: string; titles: string[] }>;
  labelCoverage: LabelCoverage[];
}

export interface RunScore {
  scoringVersion: string;
  taxonomyVersion: string;
  documents: DocumentScore[];
  /** Exact text scores per field, then ALL. Exploratory: see src/score.ts. */
  fields: FieldScore[];
  /**
   * Exact text scoring over the whole manifest: gold spans of documents that
   * have no score (failed, rejected, missing, stale, ambiguous, unmatched) count
   * as false negatives. A failure therefore lowers this score instead of
   * vanishing from it. In legacy mode this is not authoritative.
   */
  endToEnd: { fields: FieldScore[]; macroF1: number; authoritative: boolean };
  /** Overlap scores per field, then ALL. Reported apart from exact scores. */
  overlapFields: FieldScore[];
  macro: { exactF1: number; overlapF1: number };
  coverage: Coverage;
  taxonomy: TaxonomySummary;
  unsupportedProductFields: Array<{ field: ClauseType; reason: string }>;
}

export interface ScoreOptions {
  /** Document ids the run was asked to process, from its run report. */
  manifest?: string[];
  /** Failures from the run report. */
  failures?: Array<{ documentId: string; error: string; message?: string }>;
  /** Status per manifest id from a validated run report. */
  statuses?: Array<{ documentId: string; status: 'successful' | 'failed' | 'rejected'; reason?: string }>;
  /** Ids whose record file matches the run report (authoritative mode). */
  verifiedRecords?: string[];
  /** Ids with a record file on disk, from any run. */
  recordFiles?: string[];
  /** Ids whose record file exists but does not match the run report. */
  mismatchedRecords?: string[];
  /** True only for a validated run report with a matching manifest. */
  authoritative?: boolean;
  /**
   * False when the labels could not be read or validated. The returned metric
   * arrays are then empty and coverage.goldKnown is false, so callers cannot
   * mistake missing annotations for zero gold spans.
   */
  goldKnown?: boolean;
}

function groupBy<T>(items: T[], keyOf: (item: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    (out.get(key) ?? out.set(key, []).get(key)!).push(item);
  }
  return out;
}

/**
 * Compare records with CUAD labels and account for the whole input list, not
 * just the files that worked. A record is scored only when it belongs to the
 * current run and exactly one label shares its key. Everything else is reported
 * with an explicit status.
 */
export function scoreRun(
  records: DocumentRecord[],
  labels: CuadLabels,
  options: ScoreOptions = {},
): RunScore {
  const goldByKey = groupBy(labels.documents, (label) => documentKey(label.documentId));
  const goldKnown = options.goldKnown !== false;

  const authoritative = options.authoritative === true && options.manifest !== undefined;
  const manifest =
    options.manifest ?? [...new Set(records.map((record) => record.documentId))].sort();

  const recordFiles = new Set(options.recordFiles ?? records.map((record) => record.documentId));
  const verified = authoritative
    ? new Set(options.verifiedRecords ?? [])
    : new Set(records.map((record) => record.documentId));
  const mismatched = new Set(options.mismatchedRecords ?? []);

  // A record from another run must never stand in for this run's output.
  const usable = authoritative ? records.filter((record) => verified.has(record.documentId)) : records;
  const usableById = new Map(usable.map((record) => [record.documentId, record]));
  const recordsByKey = groupBy(usable, (record) => documentKey(record.documentId));

  const duplicateRecordKeys = [...recordsByKey.entries()]
    .filter(([, docs]) => docs.length > 1)
    .map(([key, docs]) => ({ key, documentIds: docs.map((doc) => doc.documentId).sort() }));
  const duplicateGoldKeys = [...goldByKey.entries()]
    .filter(([, docs]) => docs.length > 1)
    .map(([key, docs]) => ({ key, titles: docs.map((doc) => doc.documentId).sort() }));

  const failureById = new Map(
    (options.failures ?? []).map((failure) => [failure.documentId, failure] as const),
  );
  const statusById = new Map(
    (options.statuses ?? []).map((entry) => [entry.documentId, entry] as const),
  );

  const entries: InputEntry[] = [];
  const documents: DocumentScore[] = [];

  for (const documentId of manifest) {
    const declared = statusById.get(documentId);

    if (declared?.status === 'rejected') {
      entries.push({ documentId, status: 'rejected', reason: declared.reason });
      continue;
    }
    if (declared?.status === 'failed' || failureById.has(documentId)) {
      entries.push({ documentId, status: 'failed' });
      continue;
    }

    if (authoritative) {
      if (mismatched.has(documentId)) {
        entries.push({ documentId, status: 'mismatched', reason: 'record-bytes-differ' });
        continue;
      }
      if (!verified.has(documentId)) {
        entries.push(
          recordFiles.has(documentId)
            ? { documentId, status: 'stale', reason: 'record-not-from-this-run' }
            : { documentId, status: 'missing', reason: 'no-record-file' },
        );
        continue;
      }
    }

    const record = usableById.get(documentId);
    if (!record) {
      entries.push({ documentId, status: 'missing', reason: 'no-record-file' });
      continue;
    }

    const key = documentKey(documentId);
    if ((recordsByKey.get(key) ?? []).length > 1) {
      entries.push({ documentId, status: 'ambiguous', reason: 'duplicate-record-key' });
      continue;
    }

    const candidates = goldByKey.get(key) ?? [];
    if (candidates.length === 0) {
      entries.push({ documentId, status: 'unmatched', reason: 'no-cuad-label' });
      continue;
    }
    if (candidates.length > 1) {
      entries.push({ documentId, status: 'ambiguous', reason: 'ambiguous-gold-key' });
      continue;
    }

    const label = candidates[0]!;
    const spans = goldSpans(label);
    const exact: FieldScore[] = [];
    const overlap: FieldScore[] = [];

    // Only mapped fields are scored. A field CUAD does not label has no gold
    // truth, so a value there is not a false positive.
    for (const field of mappedFields()) {
      const gold = spans[field] ?? [];
      const value = record.clauses[field];
      const predicted = value === undefined ? [] : [value];
      if (gold.length === 0 && predicted.length === 0) continue;

      const result: FieldResult = scoreField(field, { gold, predicted });
      exact.push(result.exact);
      overlap.push(result.overlap);
    }

    entries.push({ documentId, status: 'scored' });
    documents.push({ documentId, goldTitle: label.documentId, exact, overlap });
  }

  const scoredKeys = new Set(documents.map((doc) => documentKey(doc.documentId)));

  const fields: FieldScore[] = [];
  for (const field of mappedFields()) {
    const parts = documents.flatMap((doc) => doc.exact.filter((entry) => entry.field === field));
    if (parts.length === 0) continue;
    fields.push(combine(field, parts));
  }
  if (documents.length > 0) fields.push(combine('ALL', fields.filter((f) => f.field !== 'ALL')));

  /**
   * Gold documents, once per uniquely identified manifest document. A label that
   * two manifest entries map to is counted once and the ambiguity is reported,
   * so the same gold spans never enter the denominator twice.
   */
  const goldDocs = new Map<string, LabeledDocument>();
  for (const documentId of manifest) {
    const candidates = goldByKey.get(documentKey(documentId)) ?? [];
    if (candidates.length === 1) goldDocs.set(documentKey(documentId), candidates[0]!);
  }

  // Labels that no input matches stay visible; they are not part of the run's
  // denominator, because the run was never asked to process them.
  const unmatchedGold = labels.documents
    .filter((label) => !goldDocs.has(documentKey(label.documentId)))
    .map((label) => label.documentId)
    .sort();

  const endToEndFields: FieldScore[] = [];
  for (const field of mappedFields()) {
    const parts = documents.flatMap((doc) => doc.exact.filter((entry) => entry.field === field));
    for (const [key, label] of goldDocs) {
      if (scoredKeys.has(key)) continue;
      const missed = goldSpanCount(label, field);
      if (missed > 0) parts.push(makeScore(field, 0, 0, missed, missed, 0));
    }
    if (parts.length === 0) continue;
    endToEndFields.push(combine(field, parts));
  }
  if (endToEndFields.length > 0) {
    endToEndFields.push(combine('ALL', endToEndFields.filter((field) => field.field !== 'ALL')));
  }

  const overlapFields: FieldScore[] = [];
  for (const field of mappedFields()) {
    const parts = documents.flatMap((doc) => doc.overlap.filter((entry) => entry.field === field));
    if (parts.length === 0) continue;
    overlapFields.push(combine(field, parts));
  }
  if (documents.length > 0) {
    overlapFields.push(combine('ALL', overlapFields.filter((f) => f.field !== 'ALL')));
  }

  const documentsWithMappedGold = [...goldDocs.values()].filter((label) =>
    mappedFields().some((field) => goldSpanCount(label, field) > 0),
  ).length;

  const labelCoverage: LabelCoverage[] = mappedFields()
    .map((field) => {
      const scoredWithField = [...goldDocs.values()].filter(
        (label) => scoredKeys.has(documentKey(label.documentId)) && goldSpanCount(label, field) > 0,
      ).length;
      const inManifest = [...goldDocs.values()].filter(
        (label) => goldSpanCount(label, field) > 0,
      ).length;
      return {
        field,
        documentsWithLabel: scoredWithField,
        documentsScored: documents.length,
        coverage: documents.length === 0 ? 0 : scoredWithField / documents.length,
        documentsWithLabelInManifest: inManifest,
        manifestCoverage: manifest.length === 0 ? 0 : inManifest / manifest.length,
      };
    })
    .filter((entry) => entry.documentsWithLabelInManifest > 0);

  const statusCounts: StatusCounts = {
    manifest: manifest.length,
    scored: entries.filter((entry) => entry.status === 'scored').length,
    failed: entries.filter((entry) => entry.status === 'failed').length,
    rejected: entries.filter((entry) => entry.status === 'rejected').length,
    mismatched: entries.filter((entry) => entry.status === 'mismatched').length,
    stale: entries.filter((entry) => entry.status === 'stale').length,
    missing: entries.filter((entry) => entry.status === 'missing').length,
    ambiguous: entries.filter((entry) => entry.status === 'ambiguous').length,
    unmatched: entries.filter((entry) => entry.status === 'unmatched').length,
  };

  // Files on disk that this run did not produce are stale even when no manifest
  // entry names them, for example a record left over from an earlier count.
  const staleRecords = [...recordFiles]
    .filter((documentId) => !verified.has(documentId))
    .sort();

  const coverage: Coverage = {
    authoritative,
    endToEndAuthoritative: authoritative && goldKnown,
    manifestKnown: options.manifest !== undefined,
    goldKnown,
    inputDocuments: manifest.length,
    processed: statusCounts.scored + statusCounts.unmatched + statusCounts.ambiguous,
    failed: statusCounts.failed,
    rejected: statusCounts.rejected,
    missingOutputs: entries
      .filter((entry) => entry.status === 'missing')
      .map((entry) => entry.documentId)
      .sort(),
    staleRecords,
    entries,
    statusCounts,
    documentsWithGold: goldDocs.size,
    documentsWithMappedGold,
    matchedIdentities: statusCounts.scored,
    unmatchedIdentities: entries
      .filter((entry) => entry.status === 'unmatched')
      .map((entry) => entry.documentId)
      .sort(),
    unmatchedGold,
    unscorable: entries
      .filter((entry) => entry.status === 'ambiguous')
      .map((entry) => ({ documentId: entry.documentId, reason: entry.reason ?? 'ambiguous' }))
      .sort((a, b) => a.documentId.localeCompare(b.documentId)),
    scoredDocuments: documents.length,
    duplicateRecordKeys,
    duplicateGoldKeys,
    labelCoverage,
  };

  return {
    scoringVersion: SCORING_VERSION,
    taxonomyVersion: CROSSWALK_VERSION,
    documents,
    fields,
    endToEnd: {
      fields: endToEndFields,
      macroF1: macroF1(endToEndFields.filter((field) => field.field !== 'ALL')),
      authoritative: authoritative && goldKnown,
    },
    overlapFields,
    macro: {
      exactF1: macroF1(fields.filter((field) => field.field !== 'ALL')),
      overlapF1: macroF1(overlapFields.filter((field) => field.field !== 'ALL')),
    },
    coverage,
    taxonomy: taxonomySummary(labels),
    unsupportedProductFields: unsupportedFields(),
  };
}

const WIDTHS = { field: 18, count: 8, ratio: 11 };

function row(entry: FieldScore): string {
  return (
    entry.field.padEnd(WIDTHS.field) +
    String(entry.tp).padStart(WIDTHS.count) +
    String(entry.fp).padStart(WIDTHS.count) +
    String(entry.fn).padStart(WIDTHS.count) +
    entry.precision.toFixed(3).padStart(WIDTHS.ratio) +
    entry.recall.toFixed(3).padStart(WIDTHS.count) +
    entry.f1.toFixed(3).padStart(WIDTHS.count)
  );
}

/** One line per field, then the ALL total. */
export function formatRunScore(run: RunScore): string {
  const header =
    'field'.padEnd(WIDTHS.field) +
    'tp'.padStart(WIDTHS.count) +
    'fp'.padStart(WIDTHS.count) +
    'fn'.padStart(WIDTHS.count) +
    'precision'.padStart(WIDTHS.ratio) +
    'recall'.padStart(WIDTHS.count) +
    'f1'.padStart(WIDTHS.count);

  return [header, ...run.fields.map(row)].join('\n');
}

/** The definitions behind the coverage numbers. */
export function formatStatusDefinitions(): string {
  return [
    'run status, one per manifest input (from the run report):',
    '  successful  a record was written and hashed',
    '  failed      the run reported an error; no record from this run',
    '  rejected    refused before processing (duplicate id, collision, missing input)',
    'run counting: documents = number of unique manifest ids, records = successful,',
    'failed = failed, rejected = rejected. An input has exactly one run status.',
    '',
    'evaluation status, highest precedence first:',
    '  rejected    refused before processing (duplicate id, output collision, missing input)',
    '  failed      the current run reported an error; no record from this run',
    '  mismatched  a record exists but its bytes do not match the run report',
    '  stale       a record exists but the current run did not produce it',
    '  missing     the run reports success but no record file is present',
    '  ambiguous   the record or label identity is not unique, so it is not scored',
    '  unmatched   a current-run record has no CUAD label',
    '  scored      a current-run record matched exactly one label',
    '',
    'evaluation counting:',
    '  processed = scored + unmatched + ambiguous (a current-run record was read)',
    '  only scored inputs add true or false positives to the table.',
    '  every input with a known gold label adds its gold spans to the end-to-end',
    '  denominator once, so failed and rejected inputs add false negatives.',
    '  rejected inputs never add false positives: they produced no prediction.',
    '  when the labels are unavailable, no gold count and no metric is reported.',
  ].join('\n');
}

/** The coverage lines a person needs before trusting the table above. */
export function formatCoverage(run: RunScore): string {
  const c = run.coverage;
  const s = c.statusCounts;
  const lines = [
    `mode:                   ${c.authoritative ? 'authoritative run report' : 'legacy (records only, not authoritative)'}`,
    ...(c.goldKnown
      ? []
      : ['gold annotations:       unavailable (no gold count or metric is reported)']),
    `input documents:        ${c.inputDocuments}${c.manifestKnown ? '' : ' (manifest unknown: records only)'}`,
    `processed:              ${c.processed}`,
    `failed:                 ${c.failed}`,
    `rejected:               ${c.rejected}`,
    `mismatched records:     ${s.mismatched}`,
    `stale records:          ${c.staleRecords.length}`,
    `missing outputs:        ${c.missingOutputs.length}`,
    `with gold label:        ${c.documentsWithGold}`,
    `with mapped gold label: ${c.documentsWithMappedGold}`,
    `matched identities:     ${c.matchedIdentities}`,
    `unmatched inputs:       ${c.unmatchedIdentities.length}`,
    `unmatched gold labels:  ${c.unmatchedGold.length}`,
    `scored documents:       ${c.scoredDocuments}`,
    `unscorable documents:   ${c.unscorable.length}`,
    `duplicate record keys:  ${c.duplicateRecordKeys.length}`,
    `duplicate gold keys:    ${c.duplicateGoldKeys.length}`,
  ];
  for (const title of c.unmatchedGold) lines.push(`  gold label with no input: ${title}`);
  for (const entry of c.labelCoverage) {
    lines.push(
      `label coverage ${entry.field}: ${entry.documentsWithLabel}/${entry.documentsScored} scored, ${entry.documentsWithLabelInManifest}/${c.inputDocuments} in manifest`,
    );
  }
  for (const entry of c.entries) {
    if (entry.status === 'scored') continue;
    lines.push(`  ${entry.status}: ${entry.documentId}${entry.reason ? ` (${entry.reason})` : ''}`);
  }
  for (const id of c.staleRecords) {
    if (!c.entries.some((entry) => entry.documentId === id && entry.status === 'stale')) {
      lines.push(`  stale: ${id}`);
    }
  }
  for (const item of c.duplicateRecordKeys) {
    lines.push(`  duplicate record key: ${item.key} -> ${item.documentIds.join(', ')}`);
  }
  for (const item of c.duplicateGoldKeys) {
    lines.push(`  duplicate gold key: ${item.key} -> ${item.titles.join(' | ')}`);
  }
  return lines.join('\n');
}

/** A line that stops anyone reading the table as a six-field benchmark. */
export function formatNotBenchmarked(run: RunScore): string {
  const parts = run.unsupportedProductFields.map((entry) => entry.field);
  return `not benchmarked by CUAD: ${parts.join(', ')}`;
}

export function formatUnsupportedCategories(run: RunScore): string {
  const wording = (label: string, items: TaxonomySummary['unsupported']) =>
    `${label}: ${items.length} categories`;
  return [
    wording('mapped', run.taxonomy.mapped),
    wording('review (not scored)', run.taxonomy.review),
    wording('unsupported', run.taxonomy.unsupported),
    wording('unknown in crosswalk', run.taxonomy.unknown),
  ].join('\n');
}
