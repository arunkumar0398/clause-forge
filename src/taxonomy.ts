import { CLAUSE_TYPES } from './types';
import type { ClauseType } from './types';
import type { CuadLabels } from './loadLabels';

/**
 * The CUAD-to-product crosswalk.
 *
 * A category is only 'mapped' when its meaning is the same as a product field.
 * 'review' means it is close to a product field but not the same thing, so it is
 * not scored. 'unsupported' means the product has no matching field. Close is not
 * equal: Agreement Date is not Effective Date, Renewal Term is not Term, and
 * Termination For Convenience is not a generic termination clause.
 *
 * The list is checked against the real label file by tests/taxonomy.test.ts.
 */
export const CROSSWALK_VERSION = 'cuad-crosswalk-v1';

export type MappingStatus = 'mapped' | 'unsupported' | 'review';

export interface CrosswalkEntry {
  /** Exact CUAD category name, as it appears in the question. */
  category: string;
  status: MappingStatus;
  /** Product field, only when status is 'mapped'. */
  field?: ClauseType;
  reason: string;
}

export const CROSSWALK: readonly CrosswalkEntry[] = [
  {
    category: 'Parties',
    status: 'mapped',
    field: 'parties',
    reason: 'CUAD labels the named parties; the product asks for the parties.',
  },
  {
    category: 'Effective Date',
    status: 'mapped',
    field: 'effective_date',
    reason: 'CUAD labels the date the agreement takes effect; the product asks for that date.',
  },
  {
    category: 'Governing Law',
    status: 'mapped',
    field: 'governing_law',
    reason: 'CUAD labels the law that governs the agreement; the product asks for that law.',
  },
  {
    category: 'Agreement Date',
    status: 'review',
    reason: 'The date the parties signed. It is often, but not always, the effective date.',
  },
  {
    category: 'Expiration Date',
    status: 'review',
    reason: 'An end date, not the term clause. A date is not a term.',
  },
  {
    category: 'Renewal Term',
    status: 'review',
    reason: 'Only the renewal period. It is not the full term of the agreement.',
  },
  {
    category: 'Termination For Convenience',
    status: 'review',
    reason: 'One termination right. The product field is a generic termination clause.',
  },
  {
    category: 'Notice Period To Terminate Renewal',
    status: 'review',
    reason: 'A notice period for renewal. It is not a termination clause.',
  },
  {
    category: 'Post-Termination Services',
    status: 'review',
    reason: 'Duties that survive termination. It is not the termination clause itself.',
  },
  { category: 'Affiliate License-Licensee', status: 'unsupported', reason: 'No product field.' },
  { category: 'Affiliate License-Licensor', status: 'unsupported', reason: 'No product field.' },
  { category: 'Anti-Assignment', status: 'unsupported', reason: 'No product field.' },
  { category: 'Audit Rights', status: 'unsupported', reason: 'No product field.' },
  { category: 'Cap On Liability', status: 'unsupported', reason: 'No product field.' },
  { category: 'Change Of Control', status: 'unsupported', reason: 'No product field.' },
  {
    category: 'Competitive Restriction Exception',
    status: 'unsupported',
    reason: 'No product field.',
  },
  { category: 'Covenant Not To Sue', status: 'unsupported', reason: 'No product field.' },
  { category: 'Document Name', status: 'unsupported', reason: 'No product field.' },
  { category: 'Exclusivity', status: 'unsupported', reason: 'No product field.' },
  { category: 'Insurance', status: 'unsupported', reason: 'No product field.' },
  { category: 'Ip Ownership Assignment', status: 'unsupported', reason: 'No product field.' },
  {
    category: 'Irrevocable Or Perpetual License',
    status: 'unsupported',
    reason: 'No product field.',
  },
  { category: 'Joint Ip Ownership', status: 'unsupported', reason: 'No product field.' },
  { category: 'License Grant', status: 'unsupported', reason: 'No product field.' },
  { category: 'Liquidated Damages', status: 'unsupported', reason: 'No product field.' },
  { category: 'Minimum Commitment', status: 'unsupported', reason: 'No product field.' },
  { category: 'Most Favored Nation', status: 'unsupported', reason: 'No product field.' },
  { category: 'No-Solicit Of Customers', status: 'unsupported', reason: 'No product field.' },
  { category: 'No-Solicit Of Employees', status: 'unsupported', reason: 'No product field.' },
  { category: 'Non-Compete', status: 'unsupported', reason: 'No product field.' },
  { category: 'Non-Disparagement', status: 'unsupported', reason: 'No product field.' },
  { category: 'Non-Transferable License', status: 'unsupported', reason: 'No product field.' },
  { category: 'Price Restrictions', status: 'unsupported', reason: 'No product field.' },
  { category: 'Revenue/Profit Sharing', status: 'unsupported', reason: 'No product field.' },
  { category: 'Rofr/Rofo/Rofn', status: 'unsupported', reason: 'No product field.' },
  { category: 'Source Code Escrow', status: 'unsupported', reason: 'No product field.' },
  { category: 'Third Party Beneficiary', status: 'unsupported', reason: 'No product field.' },
  { category: 'Uncapped Liability', status: 'unsupported', reason: 'No product field.' },
  {
    category: 'Unlimited/All-You-Can-Eat-License',
    status: 'unsupported',
    reason: 'No product field.',
  },
  { category: 'Volume Restriction', status: 'unsupported', reason: 'No product field.' },
  { category: 'Warranty Duration', status: 'unsupported', reason: 'No product field.' },
];

const BY_CATEGORY = new Map(CROSSWALK.map((entry) => [entry.category, entry]));

/** The crosswalk entry for a CUAD category, or undefined for an unknown name. */
export function entryFor(category: string): CrosswalkEntry | undefined {
  return BY_CATEGORY.get(category);
}

/** The product field a CUAD category maps to, or undefined when it does not map. */
export function fieldForCategory(category: string): ClauseType | undefined {
  const entry = entryFor(category);
  return entry?.status === 'mapped' ? entry.field : undefined;
}

/** Product fields that a CUAD category scores, in CLAUSE_TYPES order. */
export function mappedFields(): ClauseType[] {
  const mapped = new Set(
    CROSSWALK.filter((entry) => entry.status === 'mapped').map((entry) => entry.field),
  );
  return CLAUSE_TYPES.filter((field) => mapped.has(field));
}

/** Product fields that no CUAD category scores. */
export function unsupportedFields(): Array<{ field: ClauseType; reason: string }> {
  const mapped = new Set(
    CROSSWALK.filter((entry) => entry.status === 'mapped').map((entry) => entry.field),
  );
  return CLAUSE_TYPES.filter((field) => !mapped.has(field)).map((field) => ({
    field,
    reason:
      field === 'term'
        ? 'CUAD has no Term category. Expiration Date and Renewal Term are different things.'
        : field === 'termination'
          ? 'CUAD has no generic Termination category, only specific termination rights.'
          : 'CUAD has no Payment Terms category.',
  }));
}

/** One CUAD category with its crosswalk status and answer-span count. */
export interface CategoryCount {
  category: string;
  status: MappingStatus | 'unknown';
  field?: ClauseType;
  reason?: string;
  /** Non-empty answer spans in the label file. */
  spans: number;
}

export interface TaxonomySummary {
  version: string;
  mapped: CategoryCount[];
  review: CategoryCount[];
  unsupported: CategoryCount[];
  /** Categories in the file that the crosswalk does not list. */
  unknown: CategoryCount[];
}

/** Count the answer spans per category and attach its crosswalk status. */
export function taxonomySummary(labels: CuadLabels): TaxonomySummary {
  const spans = new Map<string, number>();

  for (const document of labels.documents) {
    for (const [category, items] of Object.entries(document.clauses)) {
      const nonEmpty = items.filter((item) => item.text.trim().length > 0).length;
      if (nonEmpty === 0) continue;
      spans.set(category, (spans.get(category) ?? 0) + nonEmpty);
    }
  }

  const summary: TaxonomySummary = {
    version: CROSSWALK_VERSION,
    mapped: [],
    review: [],
    unsupported: [],
    unknown: [],
  };

  const seen = new Set<string>();
  for (const [category, count] of spans) {
    seen.add(category);
    const entry = entryFor(category);
    const item: CategoryCount = entry
      ? { category, status: entry.status, field: entry.field, reason: entry.reason, spans: count }
      : { category, status: 'unknown', spans: count };
    summary[item.status === 'unknown' ? 'unknown' : item.status].push(item);
  }

  // A listed category with no spans in this file still belongs in the report.
  for (const entry of CROSSWALK) {
    if (seen.has(entry.category)) continue;
    const item: CategoryCount = {
      category: entry.category,
      status: entry.status,
      field: entry.field,
      reason: entry.reason,
      spans: 0,
    };
    summary[entry.status].push(item);
  }

  const byName = (a: CategoryCount, b: CategoryCount) => a.category.localeCompare(b.category);
  summary.mapped.sort(byName);
  summary.review.sort(byName);
  summary.unsupported.sort(byName);
  summary.unknown.sort(byName);
  return summary;
}
