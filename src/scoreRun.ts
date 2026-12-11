import { CLAUSE_TYPES } from './types';
import type { ClauseType, DocumentRecord, FieldScore } from './types';
import { SCORING_VERSION, combine, macroF1, makeScore, scoreField, uniqueSpans } from './score';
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

export interface DocumentScore {
  documentId: string;
  /** The CUAD title this record was matched to. */
  goldTitle: string;
  exact: FieldScore[];
  overlap: FieldScore[];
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
  /** True when a run report gave the expected document list. */
  manifestKnown: boolean;
  /** Documents the run was asked to process. */
  inputDocuments: number;
  /** Records that belong to this run. */
  processed: number;
  /** Failures recorded by the run report. */
  failed: number;
  /** In the manifest, not failed, and no record file. */
  missingOutputs: string[];
  /** Records in the folder that the manifest does not list. */
  staleRecords: string[];
  /** Manifest documents that have a CUAD label. */
  documentsWithGold: number;
  /** Manifest documents whose label has at least one mapped field. */
  documentsWithMappedGold: number;
  /** Records matched to exactly one label. */
  matchedIdentities: number;
  unmatchedIdentities: string[];
  scoredDocuments: number;
  unscorable: UnscorableDocument[];
  duplicateRecordKeys: Array<{ key: string; documentIds: string[] }>;
  duplicateGoldKeys: Array<{ key: string; titles: string[] }>;
  labelCoverage: LabelCoverage[];
}

export interface RunScore {
  scoringVersion: string;
  taxonomyVersion: string;
  documents: DocumentScore[];
  /** Exact span scores per field, then ALL. */
  fields: FieldScore[];
  /**
   * Exact scoring over the whole manifest: gold spans of documents that have no
   * score (failed, missing, collision, no label) count as false negatives. A
   * failure therefore lowers this score instead of vanishing from it.
   */
  endToEnd: { fields: FieldScore[]; macroF1: number };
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
 * just the files that worked. A record is scored only when exactly one label
 * and exactly one record share its key. Everything else is reported.
 */
export function scoreRun(
  records: DocumentRecord[],
  labels: CuadLabels,
  options: ScoreOptions = {},
): RunScore {
  const goldByKey = groupBy(labels.documents, (label) => documentKey(label.documentId));
  const recordsByKey = groupBy(records, (record) => documentKey(record.documentId));

  const duplicateGoldKeys = [...goldByKey.entries()]
    .filter(([, docs]) => docs.length > 1)
    .map(([key, docs]) => ({ key, titles: docs.map((doc) => doc.documentId) }));
  const duplicateRecordKeys = [...recordsByKey.entries()]
    .filter(([, docs]) => docs.length > 1)
    .map(([key, docs]) => ({ key, documentIds: docs.map((doc) => doc.documentId) }));

  const manifestKnown = options.manifest !== undefined;
  const manifest = options.manifest ?? records.map((record) => record.documentId);
  const inManifest = new Set(manifest);
  const failures = options.failures ?? [];
  const failedIds = new Set(failures.map((failure) => failure.documentId));

  const staleRecords = records
    .filter((record) => manifestKnown && !inManifest.has(record.documentId))
    .map((record) => record.documentId)
    .sort();

  const failureIdsNoRecord = [...failedIds]
    .filter((id) => inManifest.has(id) && !records.some((record) => record.documentId === id))
    .sort();

  const missingOutputs = manifest
    .filter((id) => !records.some((record) => record.documentId === id) && !failedIds.has(id))
    .sort();

  const documents: DocumentScore[] = [];
  const unmatchedIdentities: string[] = [];
  const unscorable: UnscorableDocument[] = [];

  for (const record of [...records].sort((a, b) => a.documentId.localeCompare(b.documentId))) {
    if (manifestKnown && !inManifest.has(record.documentId)) continue;

    const key = documentKey(record.documentId);
    const sameKey = recordsByKey.get(key) ?? [];
    if (sameKey.length > 1) {
      unscorable.push({ documentId: record.documentId, reason: 'duplicate-record-key' });
      continue;
    }

    const candidates = goldByKey.get(key) ?? [];
    if (candidates.length === 0) {
      unmatchedIdentities.push(record.documentId);
      continue;
    }
    if (candidates.length > 1) {
      unscorable.push({ documentId: record.documentId, reason: 'ambiguous-gold-key' });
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

    documents.push({ documentId: record.documentId, goldTitle: label.documentId, exact, overlap });
  }

  const fields: FieldScore[] = [];
  for (const field of mappedFields()) {
    const parts = documents.flatMap((doc) => doc.exact.filter((entry) => entry.field === field));
    if (parts.length === 0) continue;
    fields.push(combine(field, parts));
  }
  if (documents.length > 0) fields.push(combine('ALL', fields.filter((f) => f.field !== 'ALL')));

  const manifestCandidates = manifest.map((id) => goldByKey.get(documentKey(id)));
  const manifestGold = manifestCandidates
    .filter((candidates): candidates is LabeledDocument[] => candidates?.length === 1)
    .map((candidates) => candidates[0]!);

  // End-to-end: every gold span in the manifest counts. Documents without a
  // score add their gold spans as false negatives, so a failure can only lower
  // the number, never hide from it.
  const scoredKeys = new Set(documents.map((doc) => documentKey(doc.documentId)));
  const endToEndFields: FieldScore[] = [];
  for (const field of mappedFields()) {
    const parts = documents.flatMap((doc) => doc.exact.filter((entry) => entry.field === field));
    for (const label of manifestGold) {
      if (scoredKeys.has(documentKey(label.documentId))) continue;
      const missed = uniqueSpans(goldSpans(label)[field] ?? []).length;
      if (missed > 0) parts.push(makeScore(field, 0, 0, missed, missed, 0));
    }
    if (parts.length === 0) continue;
    endToEndFields.push(combine(field, parts));
  }
  if (endToEndFields.length > 0) {
    endToEndFields.push(
      combine('ALL', endToEndFields.filter((field) => field.field !== 'ALL')),
    );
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

  const documentsWithMappedGold = manifestGold.filter((label) => {
    const spans = goldSpans(label);
    return Object.values(spans).some((spans) => uniqueSpans(spans).length > 0);
  }).length;

  const scoredKeysForCoverage = new Set(documents.map((doc) => documentKey(doc.documentId)));
  const labelCoverage: LabelCoverage[] = mappedFields()
    .map((field) => {
      const hasField = (label: LabeledDocument) =>
        uniqueSpans(goldSpans(label)[field] ?? []).length > 0;
      const withLabel = manifestGold.filter(
        (label) => scoredKeysForCoverage.has(documentKey(label.documentId)) && hasField(label),
      ).length;
      const inManifest = manifestGold.filter(hasField).length;
      return {
        field,
        documentsWithLabel: withLabel,
        documentsScored: documents.length,
        coverage: documents.length === 0 ? 0 : withLabel / documents.length,
        documentsWithLabelInManifest: inManifest,
        manifestCoverage: manifest.length === 0 ? 0 : inManifest / manifest.length,
      };
    })
    .filter((entry) => entry.documentsWithLabelInManifest > 0);

  const coverage: Coverage = {
    manifestKnown,
    inputDocuments: manifest.length,
    processed: records.filter((record) => !manifestKnown || inManifest.has(record.documentId)).length,
    // A failure is a document without a record, whatever the manifest says.
    failed: failures.filter(
      (failure) => !records.some((record) => record.documentId === failure.documentId),
    ).length,
    missingOutputs,
    staleRecords,
    documentsWithGold: manifestCandidates.filter((candidates) => (candidates?.length ?? 0) > 0)
      .length,
    documentsWithMappedGold,
    matchedIdentities: documents.length,
    unmatchedIdentities: unmatchedIdentities.sort(),
    scoredDocuments: documents.length,
    unscorable,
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

/** The coverage lines a person needs before trusting the table above. */
export function formatCoverage(run: RunScore): string {
  const c = run.coverage;
  const lines = [
    `input documents:        ${c.inputDocuments}${c.manifestKnown ? '' : ' (manifest unknown: records only)'}`,
    `processed:              ${c.processed}`,
    `failed:                 ${c.failed}`,
    `missing outputs:        ${c.missingOutputs.length}`,
    `stale records:          ${c.staleRecords.length}`,
    `with gold label:        ${c.documentsWithGold}`,
    `with mapped gold label: ${c.documentsWithMappedGold}`,
    `matched identities:     ${c.matchedIdentities}`,
    `unmatched identities:   ${c.unmatchedIdentities.length}`,
    `scored documents:       ${c.scoredDocuments}`,
    `unscorable documents:   ${c.unscorable.length}`,
    `duplicate record keys:  ${c.duplicateRecordKeys.length}`,
    `duplicate gold keys:    ${c.duplicateGoldKeys.length}`,
  ];
  for (const entry of c.labelCoverage) {
    lines.push(
      `label coverage ${entry.field}: ${entry.documentsWithLabel}/${entry.documentsScored} scored, ${entry.documentsWithLabelInManifest}/${c.inputDocuments} in manifest`,
    );
  }
  for (const id of c.missingOutputs) lines.push(`  missing: ${id}`);
  for (const id of c.staleRecords) lines.push(`  stale: ${id}`);
  for (const id of c.unmatchedIdentities) lines.push(`  no label: ${id}`);
  for (const item of c.unscorable) lines.push(`  unscorable: ${item.documentId} (${item.reason})`);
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

