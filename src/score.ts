import type { FieldScore } from './types';

/**
 * Scoring rules, version 1.
 *
 * Unit of measure: one CUAD answer span, and one text value from a record. A
 * record gives at most one value per product field, so a field on one document
 * has many gold spans but few predictions. A whole-clause answer is NOT the same
 * unit as a CUAD answer span, and the report never calls one the other.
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
export const SCORING_VERSION = 'exact-span-v1';
export const NORMALIZATION_VERSION = 'nfkc-lower-alnum-v1';
export const OVERLAP_THRESHOLD = 0.8;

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
  const gold = uniqueSpans(input.gold);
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
