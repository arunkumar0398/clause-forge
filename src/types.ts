/**
 * Contracts pinned before coding. Everything else depends on these shapes.
 * Change a shape here only together with its test.
 */

/** The six clause types for v1. Do not grow this list without a test. */
export const CLAUSE_TYPES = [
  'parties',
  'effective_date',
  'term',
  'termination',
  'governing_law',
  'payment_terms',
] as const;

export type ClauseType = (typeof CLAUSE_TYPES)[number];

/** One contract, after normalisation and merge. */
export interface DocumentRecord {
  /** Stable id: the source file name without its extension. */
  documentId: string;
  /** Path of the source file, relative to the input folder. */
  sourcePath: string;
  /** Clause type -> normalised text. Missing clauses are absent, never empty strings. */
  clauses: Partial<Record<ClauseType, string>>;
  /** Non-fatal problems found while reading this document. */
  warnings: string[];
}

/**
 * Score for one field, or for the whole run when field is 'ALL'.
 *
 * A gold span is one CUAD answer. A prediction is one text value from a record.
 * tp = one prediction matched one gold span. fp = prediction with no gold span.
 * fn = gold span with no prediction. See src/score.ts for the rules.
 */
export interface FieldScore {
  field: string;
  tp: number;
  fp: number;
  fn: number;
  /** Unique non-empty gold spans for this field. */
  goldSpans: number;
  /** Unique non-empty predictions for this field. */
  predictions: number;
  precision: number;
  recall: number;
  f1: number;
}

/** Typed failures. Each one is recorded per document, never thrown out of a loop. */
export class BadModelOutput extends Error {
  override readonly name = 'BadModelOutput';
  constructor(message: string, readonly documentId?: string) {
    super(message);
  }
}

export class OcrRequired extends Error {
  override readonly name = 'OcrRequired';
  constructor(message: string, readonly pageNumber?: number) {
    super(message);
  }
}

export class CorruptFile extends Error {
  override readonly name = 'CorruptFile';
  constructor(message: string, readonly sourcePath?: string) {
    super(message);
  }
}

export class RateLimited extends Error {
  override readonly name = 'RateLimited';
  constructor(message: string, readonly retryAfterMs?: number) {
    super(message);
  }
}

export class Timeout extends Error {
  override readonly name = 'Timeout';
  constructor(message: string, readonly timeoutMs?: number) {
    super(message);
  }
}
