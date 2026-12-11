import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parseLabels } from '../src/loadLabels';
import {
  CROSSWALK,
  CROSSWALK_VERSION,
  entryFor,
  fieldForCategory,
  taxonomySummary,
  unsupportedFields,
} from '../src/taxonomy';

const officialFixture = fileURLToPath(
  new URL('./fixtures/cuad-categories-v1.json', import.meta.url),
);

async function officialCategoryNames(): Promise<string[]> {
  const raw = JSON.parse(await readFile(officialFixture, 'utf8')) as {
    revision?: string;
    categories?: unknown;
  };
  expect(raw.revision).toContain('CUAD_v1');
  return (raw.categories as string[]).slice();
}

function labelsWith(clauses: Record<string, string[]>) {
  return parseLabels({
    version: 'CUAD_v1',
    data: [
      {
        title: 'doc',
        paragraphs: [
          {
            context: '',
            qas: Object.entries(clauses).map(([clause, texts]) => ({
              question: `Highlight the parts (if any) related to "${clause}" that should be reviewed`,
              answers: texts.map((text) => ({ text, answer_start: 0 })),
              is_impossible: false,
            })),
          },
        ],
      },
    ],
  });
}

describe('the crosswalk', () => {
  it('lists 41 unique CUAD categories', () => {
    expect(CROSSWALK).toHaveLength(41);
    expect(new Set(CROSSWALK.map((entry) => entry.category)).size).toBe(41);
    expect(CROSSWALK_VERSION).toBe('cuad-crosswalk-v1');
  });

  it('matches the pinned official category names exactly', async () => {
    const official = await officialCategoryNames();
    expect(official).toHaveLength(41);
    expect(new Set(official).size).toBe(41);
    expect([...CROSSWALK.map((entry) => entry.category)].sort()).toEqual([...official].sort());
  });

  it('detects a missing, misspelled or unexpected official name', async () => {
    const official = await officialCategoryNames();
    const crosswalk = new Set(CROSSWALK.map((entry) => entry.category));

    const missing = official.filter((name) => !crosswalk.has(name));
    const extra = [...crosswalk].filter((name) => !official.includes(name));
    expect(missing).toEqual([]);
    expect(extra).toEqual([]);

    // A misspelling must not pass as a known name.
    expect(crosswalk.has('Governing Laws')).toBe(false);
    expect(official.includes('Governing Laws')).toBe(false);
  });

  it('maps only the three categories with the same meaning', () => {
    const mapped = CROSSWALK.filter((entry) => entry.status === 'mapped');
    expect(mapped.map((entry) => [entry.category, entry.field])).toEqual([
      ['Parties', 'parties'],
      ['Effective Date', 'effective_date'],
      ['Governing Law', 'governing_law'],
    ]);
  });

  it('does not treat a close category as the same thing', () => {
    expect(entryFor('Agreement Date')?.status).toBe('review');
    expect(entryFor('Renewal Term')?.status).toBe('review');
    expect(entryFor('Expiration Date')?.status).toBe('review');
    expect(entryFor('Termination For Convenience')?.status).toBe('review');
    expect(fieldForCategory('Agreement Date')).toBeUndefined();
    expect(fieldForCategory('Renewal Term')).toBeUndefined();
    expect(fieldForCategory('Termination For Convenience')).toBeUndefined();
  });

  it('has no Term, Termination or Payment Terms category to claim', () => {
    expect(entryFor('Term')).toBeUndefined();
    expect(entryFor('Termination')).toBeUndefined();
    expect(entryFor('Payment Terms')).toBeUndefined();
  });

  it('counts spans and marks categories the crosswalk does not know', () => {
    const summary = taxonomySummary(
      labelsWith({ Parties: ['Acme', 'Northwind'], 'Agreement Date': ['2021-01-01'], 'Weird Clause': ['x'] }),
    );

    expect(summary.mapped.find((entry) => entry.category === 'Parties')?.spans).toBe(2);
    expect(summary.review.find((entry) => entry.category === 'Agreement Date')?.spans).toBe(1);
    expect(summary.unknown).toEqual([
      { category: 'Weird Clause', status: 'unknown', spans: 1 },
    ]);
  });

  it('lists every category, even one with no spans in this file', () => {
    const summary = taxonomySummary(labelsWith({ Parties: ['Acme'] }));
    expect(summary.mapped).toHaveLength(3);
    expect(summary.review).toHaveLength(6);
    expect(summary.unsupported).toHaveLength(32);
    expect(summary.mapped.find((entry) => entry.category === 'Governing Law')?.spans).toBe(0);
  });

  it('names the product fields CUAD does not score', () => {
    expect(unsupportedFields().map((entry) => entry.field)).toEqual([
      'term',
      'termination',
      'payment_terms',
    ]);
  });
});
