import { CLAUSE_TYPES } from './types';
import type { ClauseType, DocumentRecord, FieldScore } from './types';
import { makeScore, score } from './score';
import type { CuadLabels, LabeledDocument } from './loadLabels';

/** CUAD clause names, in lower case, mapped to our six clause types. */
const CLAUSE_NAMES: Record<string, ClauseType> = {
  parties: 'parties',
  'effective date': 'effective_date',
  term: 'term',
  termination: 'termination',
  'governing law': 'governing_law',
  'payment terms': 'payment_terms',
};

/** "Governing Law" -> governing_law. Anything outside the six gives undefined. */
export function clauseTypeFromName(name: string): ClauseType | undefined {
  return CLAUSE_NAMES[name.trim().toLowerCase()];
}

/**
 * A key that is the same for a PDF file name and its CUAD title. CUAD writes
 * "Union Dental Holdings, Inc._2005..." where the PDF is
 * "UnionDentalHoldingsInc_2005...", so compare letters and digits only.
 */
export function documentKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/\.pdf$/, '')
    .replace(/[^a-z0-9]+/g, '');
}

/** The gold text for one document: the labelled spans, joined with " ; ". */
export function goldClauses(label: LabeledDocument): Partial<Record<ClauseType, string>> {
  const byType = new Map<ClauseType, string[]>();

  for (const labels of Object.values(label.clauses)) {
    for (const item of labels) {
      const type = clauseTypeFromName(item.clause);
      if (!type) continue;
      const texts = byType.get(type) ?? [];
      texts.push(item.text.trim());
      byType.set(type, texts);
    }
  }

  const gold: Partial<Record<ClauseType, string>> = {};
  for (const [type, texts] of byType) {
    const unique = [...new Set(texts)].filter((text) => text.length > 0);
    if (unique.length > 0) gold[type] = unique.join(' ; ');
  }
  return gold;
}

export interface DocumentScore {
  documentId: string;
  /** The CUAD title this record was matched to. */
  goldTitle: string;
  /** One entry per field, then ALL. */
  scores: FieldScore[];
}

export interface RunScore {
  documents: DocumentScore[];
  /** Records with no CUAD label. They are not scored. */
  unmatched: string[];
  /** One entry per clause type across all documents, then the total under ALL. */
  fields: FieldScore[];
}

function total(parts: FieldScore[], key: 'matched' | 'missed' | 'extra'): number {
  return parts.reduce((sum, part) => sum + part[key], 0);
}

/**
 * Compare each record with its CUAD label, then add the counts across documents
 * before working out the ratios. A record without a label is listed as unmatched.
 */
export function scoreRun(records: DocumentRecord[], labels: CuadLabels): RunScore {
  const byKey = new Map<string, LabeledDocument>();
  for (const label of labels.documents) byKey.set(documentKey(label.documentId), label);

  const documents: DocumentScore[] = [];
  const unmatched: string[] = [];

  for (const record of records) {
    const label = byKey.get(documentKey(record.documentId));
    if (!label) {
      unmatched.push(record.documentId);
      continue;
    }
    documents.push({
      documentId: record.documentId,
      goldTitle: label.documentId,
      scores: score(record.clauses, goldClauses(label)),
    });
  }

  const fields: FieldScore[] = [];
  for (const type of CLAUSE_TYPES) {
    const parts = documents.flatMap((doc) => doc.scores.filter((entry) => entry.field === type));
    if (parts.length === 0) continue;
    fields.push(
      makeScore(
        type,
        total(parts, 'matched'),
        total(parts, 'missed'),
        total(parts, 'extra'),
      ),
    );
  }

  // No scored document means no table, not a row of zeros.
  if (documents.length > 0) {
    const allParts = documents.map((doc) => doc.scores.at(-1)!);
    fields.push(
      makeScore('ALL', total(allParts, 'matched'), total(allParts, 'missed'), total(allParts, 'extra')),
    );
  }

  return { documents, unmatched, fields };
}

const WIDTHS = { field: 18, count: 8, ratio: 11 };

function row(entry: FieldScore): string {
  return (
    entry.field.padEnd(WIDTHS.field) +
    String(entry.matched).padStart(WIDTHS.count) +
    String(entry.missed).padStart(WIDTHS.count) +
    String(entry.extra).padStart(WIDTHS.count) +
    entry.precision.toFixed(3).padStart(WIDTHS.ratio) +
    entry.recall.toFixed(3).padStart(WIDTHS.count) +
    entry.f1.toFixed(3).padStart(WIDTHS.count)
  );
}

/** One line per clause type, then the ALL total. */
export function formatRunScore(run: RunScore): string {
  const header =
    'field'.padEnd(WIDTHS.field) +
    'matched'.padStart(WIDTHS.count) +
    'missed'.padStart(WIDTHS.count) +
    'extra'.padStart(WIDTHS.count) +
    'precision'.padStart(WIDTHS.ratio) +
    'recall'.padStart(WIDTHS.count) +
    'f1'.padStart(WIDTHS.count);

  return [header, ...run.fields.map(row)].join('\n');
}
