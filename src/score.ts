import type { FieldScore } from './types';

/**
 * Scoring rules, version 2. EXPLORATORY METRIC.
 *
 * This metric compares a whole field value from a product record with the short
 * CUAD answer quotes for the same field. CUAD annotates quotes at offsets in the
 * contract text; a record holds one short value per field and no offsets. The
 * two units are different, so the numbers here are a rough text comparison, not
 * a validated span metric and not extraction accuracy. Every consumer (code,
 * CLI, report, README) must keep the 'exploratory' label.
 *
 * Unit of measure: one CUAD answer span (each one kept separate, even when the
 * same text appears at two offsets), and one text value from a record. A record
 * gives at most one value per product field, so a document has many gold spans
 * but few predictions.
 *
 * Exact matching: normalize both sides (NFKC, lower case, only letters and
 * digits kept, whitespace collapsed), then require equality. A prediction that
 * sits inside a gold span is not a match. Matching is one-to-one and greedy in
 * prediction order: each prediction can match one gold span, and each gold span
 * can be matched once.
 *
 * Overlap matching: reported separately, never as the headline number. Token
 * Dice over the same normalized text, threshold 0.8, greedy one-to-one. It says
 * "these two spans talk about the same words", not "the answer is right".
 */
export const SCORING_VERSION = 'exact-text-span-v2';
export const NORMALIZATION_VERSION = 'nfkc-lower-alnum-v1';
export const OVERLAP_THRESHOLD = 0.8;

/** The metric is not a validated CUAD span metric. Keep this label everywhere. */
export const METRIC_STATUS = 'exploratory';

export const METRIC_REASON =
  'Product records hold one text value per field and no character offsets. ' +
  'CUAD gold spans are quotes at offsets in the contract text. The two units ' +
  'are not the same, so these counts are a text comparison, not CUAD span accuracy.';

export const METRIC_LIMITATIONS = [
  'A correct but longer or shorter answer quote counts as a miss unless it is equal after normalization.',
  'A field with many gold quotes can match at most one prediction, so recall is bounded by one per document.',
  'No prediction offset is compared with a CUAD offset, and no page or quote evidence is checked.',
  'The numbers must not be presented as extraction accuracy or as a benchmark result.',
];

/** Deterministic text form. Same rules in every run, on every machine. */
export function normalize(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

/** Words of a normalized span, as a set, for the overlap metric. */
export function tokenSet(text: string): Set<string> {
  return new Set(normalize(text).split(' ').filter((token) => token.length > 0));
}

/** Dice coefficient over two token sets. 0 when either side is empty. */
export function dice(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const token of a) if (b.has(token)) shared += 1;
  return (2 * shared) / (a.size + b.size);
}

function ratio(top: number, bottom: number): number {
  return bottom === 0 ? 0 : top / bottom;
}

/**
 * Normalized spans with duplicates kept, so two identical quotes at different
 * offsets stay two gold spans. Empty text is dropped.
 */
export function normalizedSpans(values: string[]): string[] {
  return values.map((value) => normalize(value)).filter((text) => text.length > 0);
}

/** Normalized spans, duplicates removed, empty text dropped. */
export function uniqueSpans(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const text = normalize(value);
    if (text.length === 0 || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

export function makeScore(
  field: string,
  tp: number,
  fp: number,
  fn: number,
  goldSpans: number,
  predictions: number,
): FieldScore {
  const precision = ratio(tp, tp + fp);
  const recall = ratio(tp, tp + fn);
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  return { field, tp, fp, fn, goldSpans, predictions, precision, recall, f1 };
}

export interface FieldInput {
  /** Every CUAD answer span for this field, separate. Never joined. */
  gold: string[];
  /** Every prediction for this field. Usually zero or one. */
  predicted: string[];
}

export interface FieldResult {
  exact: FieldScore;
  overlap: FieldScore;
}

/**
 * Score one field on one document.
 *
 * No gold and no prediction: the field is absent. All counts are zero, and the
 * document is reported as "field absent", not as a correct answer.
 * Gold but no prediction: every gold span is a false negative.
 * Prediction but no gold: the prediction is a false positive.
 */
export function scoreField(field: string, input: FieldInput): FieldResult {
  // Gold spans are never deduplicated: the same quote at two offsets is two spans.
  const gold = normalizedSpans(input.gold);
  const predicted = uniqueSpans(input.predicted);

  const used = new Set<number>();
  let exactTp = 0;
  for (const prediction of predicted) {
    const index = gold.findIndex((span, i) => !used.has(i) && span === prediction);
    if (index === -1) continue;
    used.add(index);
    exactTp += 1;
  }

  const goldTokens = gold.map((span) => tokenSet(span));
  const overlapUsed = new Set<number>();
  let overlapTp = 0;
  for (const prediction of predicted) {
    const tokens = tokenSet(prediction);
    let bestIndex = -1;
    let bestScore = 0;
    goldTokens.forEach((spanTokens, i) => {
      if (overlapUsed.has(i)) return;
      const score = dice(tokens, spanTokens);
      if (score >= OVERLAP_THRESHOLD && score > bestScore) {
        bestScore = score;
        bestIndex = i;
      }
    });
    if (bestIndex === -1) continue;
    overlapUsed.add(bestIndex);
    overlapTp += 1;
  }

  return {
    exact: makeScore(
      field,
      exactTp,
      predicted.length - exactTp,
      gold.length - exactTp,
      gold.length,
      predicted.length,
    ),
    overlap: makeScore(
      field,
      overlapTp,
      predicted.length - overlapTp,
      gold.length - overlapTp,
      gold.length,
      predicted.length,
    ),
  };
}

/** Add counts across documents, then take the ratios. This is micro averaging. */
export function combine(field: string, parts: FieldScore[]): FieldScore {
  let tp = 0;
  let fp = 0;
  let fn = 0;
  let goldSpans = 0;
  let predictions = 0;
  for (const part of parts) {
    tp += part.tp;
    fp += part.fp;
    fn += part.fn;
    goldSpans += part.goldSpans;
    predictions += part.predictions;
  }
  return makeScore(field, tp, fp, fn, goldSpans, predictions);
}

/** Mean F1 over fields that have at least one gold span or one prediction. */
export function macroF1(scores: FieldScore[]): number {
  const present = scores.filter((score) => score.goldSpans > 0 || score.predictions > 0);
  if (present.length === 0) return 0;
  return present.reduce((sum, score) => sum + score.f1, 0) / present.length;
}
