import { describe, expect, it } from 'vitest';
import { aggregate, score } from '../src/score';

/** Ten gold fields, predicted by the caller. */
function tenFields(predicted: Record<string, string>) {
  const gold: Record<string, string> = {};
  for (let i = 1; i <= 10; i += 1) gold[`field${i}`] = `gold value ${i}`;
  for (let i = 1; i <= 10; i += 1) predicted[`field${i}`] ??= `gold value ${i}`;
  return { gold, predicted };
}

describe('score', () => {
  it('gives precision 1 and recall 1 for a perfect match', () => {
    const scores = score({ governing_law: 'New York' }, { governing_law: 'New York' });
    const all = aggregate(scores);
    expect(all.matched).toBe(1);
    expect(all.missed).toBe(0);
    expect(all.extra).toBe(0);
    expect(all.precision).toBe(1);
    expect(all.recall).toBe(1);
    expect(all.f1).toBe(1);
  });

  it('gives precision 0.9 when one of ten fields is wrong', () => {
    const { gold, predicted } = tenFields({ field3: 'wrong value' });
    const all = aggregate(score(predicted, gold));
    expect(all.precision).toBeCloseTo(0.9, 10);
    expect(all.missed).toBe(1);
    expect(all.extra).toBe(1);
  });

  it('gives recall 0.9 when one of ten fields is missed', () => {
    const { gold, predicted } = tenFields({});
    delete predicted.field7;
    const all = aggregate(score(predicted, gold));
    expect(all.recall).toBeCloseTo(0.9, 10);
    expect(all.precision).toBe(1);
    expect(all.matched).toBe(9);
  });

  it('gives the expected F1 for one extra and one missed field', () => {
    const { gold, predicted } = tenFields({});
    delete predicted.field2;
    predicted.bonus_field = 'something extra';
    const all = aggregate(score(predicted, gold));
    expect(all.matched).toBe(9);
    expect(all.missed).toBe(1);
    expect(all.extra).toBe(1);
    expect(all.precision).toBeCloseTo(0.9, 10);
    expect(all.recall).toBeCloseTo(0.9, 10);
    expect(all.f1).toBeCloseTo(0.9, 10);
  });

  it('returns one entry per field, with the document total under ALL', () => {
    const scores = score({ term: 'two years' }, { term: 'two years' });
    expect(scores.map((s) => s.field)).toEqual(['term', 'ALL']);
  });

  it('matches a span label when the prediction sits inside it', () => {
    // CUAD labels are character spans; our output is short text.
    const gold = { governing_law: 'the laws of the State of New York' };
    const predicted = { governing_law: 'State of New York' };
    const all = aggregate(score(predicted, gold));
    expect(all.matched).toBe(1);
    expect(all.missed).toBe(0);
  });

  it('ignores case and spacing when matching', () => {
    const all = aggregate(
      score({ parties: 'ACME   Corp.' }, { parties: 'Acme Corp' }),
    );
    expect(all.matched).toBe(1);
  });

  it('does not match unrelated text', () => {
    const all = aggregate(
      score({ governing_law: 'Delaware' }, { governing_law: 'New York' }),
    );
    expect(all.matched).toBe(0);
    expect(all.missed).toBe(1);
    expect(all.extra).toBe(1);
  });

  it('treats an empty prediction as missed, never as a match', () => {
    const all = aggregate(score({ term: '   ' }, { term: 'two years' }));
    expect(all.matched).toBe(0);
    expect(all.missed).toBe(1);
  });
});
