import { describe, expect, it } from 'vitest';
import {
  METRIC_STATUS,
  OVERLAP_THRESHOLD,
  combine,
  macroF1,
  normalize,
  normalizedSpans,
  scoreField,
  uniqueSpans,
} from '../src/score';

const field = (gold: string[], predicted: string[]) => scoreField('parties', { gold, predicted });

describe('normalize', () => {
  it('ignores case, punctuation and spacing', () => {
    expect(normalize('  ACME   Corp. ')).toBe('acme corp');
    expect(normalize('Pay USD 1,500')).toBe('pay usd 1 500');
  });

  it('gives the same text for a full-width and a plain character', () => {
    expect(normalize('ＡＣＭＥ')).toBe(normalize('ACME'));
  });

  it('keeps duplicate spans out and drops empty text', () => {
    expect(uniqueSpans(['Acme', 'acme', '  ', 'Acme Corp'])).toEqual(['acme', 'acme corp']);
  });
});

describe('exact span scoring', () => {
  it('does not count a short partial prediction as an exact match', () => {
    const result = field(['the laws of the State of New York'], ['State of New York']);
    expect(result.exact.tp).toBe(0);
    expect(result.exact.fp).toBe(1);
    expect(result.exact.fn).toBe(1);
    expect(result.exact.f1).toBe(0);
  });

  it('does not match a gold span that sits inside the prediction either', () => {
    const result = field(['New York'], ['New York and Delaware']);
    expect(result.exact.tp).toBe(0);
    expect(result.exact.fp).toBe(1);
    expect(result.exact.fn).toBe(1);
  });

  it('scores multiple gold answers one by one', () => {
    const result = field(['Acme Corporation', 'Northwind Traders LLC'], ['Acme Corporation']);
    expect(result.exact.tp).toBe(1);
    expect(result.exact.fp).toBe(0);
    expect(result.exact.fn).toBe(1);
    expect(result.exact.goldSpans).toBe(2);
    expect(result.exact.precision).toBe(1);
    expect(result.exact.recall).toBe(0.5);
  });

  it('does not let one prediction satisfy two gold spans', () => {
    const joined = field(
      ['Acme Corporation', 'Northwind Traders LLC'],
      ['Acme Corporation, Northwind Traders LLC'],
    );
    expect(joined.exact.tp).toBe(0);
    expect(joined.exact.fn).toBe(2);
    expect(joined.exact.fp).toBe(1);
    expect(joined.exact.f1).toBe(0);
  });

  it('counts an extra prediction as a false positive', () => {
    const result = field(['New York'], ['New York', 'Delaware']);
    expect(result.exact.tp).toBe(1);
    expect(result.exact.fp).toBe(1);
    expect(result.exact.fn).toBe(0);
  });

  it('counts a missing prediction as a false negative', () => {
    const result = field(['New York'], []);
    expect(result.exact.tp).toBe(0);
    expect(result.exact.fn).toBe(1);
    expect(result.exact.recall).toBe(0);
  });

  it('reports no gold and no prediction as an absent field, not a match', () => {
    const result = field([], []);
    expect(result.exact).toMatchObject({ tp: 0, fp: 0, fn: 0, goldSpans: 0, predictions: 0 });
    expect(result.exact.precision).toBe(0);
    expect(result.exact.recall).toBe(0);
  });

  it('counts a prediction with no gold as a false positive', () => {
    const result = field([], ['Acme']);
    expect(result.exact.fp).toBe(1);
    expect(result.exact.precision).toBe(0);
  });

  it('matches after normalization only', () => {
    const result = field(['Acme   Corp.'], ['ACME CORP']);
    expect(result.exact.tp).toBe(1);
  });

  it('keeps identical gold text at two offsets as two separate spans', () => {
    expect(normalizedSpans(['Acme', 'Acme'])).toEqual(['acme', 'acme']);
    const result = field(['Acme Corporation', 'Acme Corporation'], ['Acme Corporation']);
    expect(result.exact).toMatchObject({ tp: 1, fp: 0, fn: 1, goldSpans: 2 });
  });

  it('is labelled exploratory, because a field value is not a CUAD offset span', () => {
    expect(METRIC_STATUS).toBe('exploratory');
  });
});

describe('overlap scoring', () => {
  it('is reported apart from exact matching and uses a stated threshold', () => {
    const result = field(['the laws of the State of New York'], ['State of New York']);
    expect(result.exact.tp).toBe(0);
    expect(result.overlap.tp).toBe(1);
    expect(OVERLAP_THRESHOLD).toBe(0.8);
  });

  it('does not overlap a span with unrelated words', () => {
    const result = field(['New York'], ['Delaware']);
    expect(result.overlap.tp).toBe(0);
    expect(result.overlap.fp).toBe(1);
  });

  it('still matches each gold span only once', () => {
    const result = field(['Acme Corporation', 'Northwind Traders LLC'], ['Acme Corporation']);
    expect(result.overlap.tp).toBe(1);
    expect(result.overlap.fn).toBe(1);
  });
});

describe('aggregation', () => {
  it('adds counts before it takes the ratios', () => {
    const a = scoreField('parties', { gold: ['Acme'], predicted: ['Acme'] }).exact;
    const b = scoreField('parties', { gold: ['Northwind'], predicted: ['Acme'] }).exact;
    const total = combine('parties', [a, b]);
    expect(total).toMatchObject({ tp: 1, fp: 1, fn: 1 });
    expect(total.precision).toBe(0.5);
    expect(total.recall).toBe(0.5);
  });

  it('gives a macro F1 that is the mean over fields that exist', () => {
    const a = scoreField('parties', { gold: ['Acme'], predicted: ['Acme'] }).exact;
    const b = scoreField('term', { gold: [], predicted: [] }).exact;
    expect(macroF1([a, b])).toBe(1);
  });
});
