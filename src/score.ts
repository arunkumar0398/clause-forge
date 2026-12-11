import type { FieldScore } from './types';

/**
 * Compare text the way CUAD spans force us to: case- and punctuation-insensitive,
 * whitespace collapsed, and a prediction inside the labelled span counts as a match.
 */
function normalize(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

function isMatch(predicted: string, gold: string): boolean {
  const p = normalize(predicted);
  const g = normalize(gold);
  if (p.length === 0 || g.length === 0) return false;
  return g.includes(p) || p.includes(g);
}

function ratio(top: number, bottom: number): number {
  return bottom === 0 ? 0 : top / bottom;
}

export function makeScore(
  field: string,
  matched: number,
  missed: number,
  extra: number,
): FieldScore {
  const precision = ratio(matched, matched + extra);
  const recall = ratio(matched, matched + missed);
  const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
  return { field, matched, missed, extra, precision, recall, f1 };
}

/**
 * One entry per field name, then one entry named 'ALL' with the document total.
 * A field counts as missed when gold has it and predicted does not match, and as
 * extra when predicted has it and gold does not match. A wrong value is both.
 */
export function score(
  predicted: Record<string, string | undefined>,
  gold: Record<string, string | undefined>,
): FieldScore[] {
  const fields = [...new Set([...Object.keys(gold), ...Object.keys(predicted)])].sort();

  const perField: FieldScore[] = [];
  for (const field of fields) {
    const goldValue = gold[field];
    const predictedValue = predicted[field];
    const hasGold = normalize(goldValue ?? '').length > 0;
    const hasPredicted = normalize(predictedValue ?? '').length > 0;

    if (!hasGold && !hasPredicted) continue;

    const matched = hasGold && hasPredicted && isMatch(predictedValue ?? '', goldValue ?? '');
    perField.push(
      makeScore(
        field,
        matched ? 1 : 0,
        hasGold && !matched ? 1 : 0,
        hasPredicted && !matched ? 1 : 0,
      ),
    );
  }

  return [...perField, aggregate(perField)];
}

/** Add up field scores into one total. An empty list gives zeros, not NaN. */
export function aggregate(scores: FieldScore[]): FieldScore {
  let matched = 0;
  let missed = 0;
  let extra = 0;
  for (const s of scores) {
    if (s.field === 'ALL') continue;
    matched += s.matched;
    missed += s.missed;
    extra += s.extra;
  }
  return makeScore('ALL', matched, missed, extra);
}
