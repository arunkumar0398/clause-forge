import { describe, expect, it } from 'vitest';
import { parseLabels } from '../src/loadLabels';
import { documentKey, formatRunScore, goldClauses, scoreRun } from '../src/scoreRun';
import type { DocumentRecord } from '../src/types';

function labelsFor(docs: Array<{ title: string; clauses: Record<string, string[]> }>) {
  return parseLabels({
    version: 'CUAD_v1',
    data: docs.map((doc) => ({
      title: doc.title,
      paragraphs: [
        {
          context: '',
          qas: Object.entries(doc.clauses).map(([clause, answers]) => ({
            question: `Highlight the parts (if any) related to "${clause}" that should be reviewed`,
            answers: answers.map((text) => ({ text, answer_start: 0 })),
            is_impossible: false,
          })),
        },
      ],
    })),
  });
}

function record(documentId: string, clauses: DocumentRecord['clauses'] = {}): DocumentRecord {
  return { documentId, sourcePath: `data/raw/${documentId}.pdf`, clauses, warnings: [] };
}

describe('documentKey', () => {
  it('gives the same key for a PDF file name and its CUAD title', () => {
    const pdf = 'UnionDentalHoldingsInc_20050204_8-KA_EX-10_3345577_EX-10_Affiliate Agreement.pdf';
    const title = 'Union Dental Holdings, Inc._20050204_8-KA_EX-10_3345577_EX-10_Affiliate Agreement';
    expect(documentKey(pdf)).toBe(documentKey(title));
  });

  it('ignores case and punctuation', () => {
    expect(documentKey('Clean.PDF')).toBe('clean');
  });
});

describe('goldClauses', () => {
  it('maps CUAD clause names to clause types and joins the spans', () => {
    const labels = labelsFor([
      { title: 'a', clauses: { Parties: ['Acme Corporation', 'Northwind Traders LLC'], 'Governing Law': ['New York'] } },
    ]);
    expect(goldClauses(labels.documents[0]!)).toEqual({
      parties: 'Acme Corporation ; Northwind Traders LLC',
      governing_law: 'New York',
    });
  });

  it('ignores clauses outside the six types', () => {
    const labels = labelsFor([{ title: 'a', clauses: { 'Termination For Convenience': ['30 days'] } }]);
    expect(goldClauses(labels.documents[0]!)).toEqual({});
  });
});

describe('scoreRun', () => {
  it('scores a record against the label with the same document key', () => {
    const labels = labelsFor([
      { title: 'clean', clauses: { Parties: ['Acme Corporation', 'Northwind Traders LLC'], 'Governing Law': ['New York'] } },
    ]);
    const run = scoreRun(
      [record('clean', { parties: 'Acme Corporation, Northwind Traders LLC', governing_law: 'State of New York' })],
      labels,
    );

    expect(run.unmatched).toEqual([]);
    expect(run.documents).toHaveLength(1);
    expect(run.fields.map((field) => field.field)).toEqual(['parties', 'governing_law', 'ALL']);
    expect(run.fields[0]!.precision).toBe(1);
    expect(run.fields[1]!.recall).toBe(1);
  });

  it('lists a record with no label as unmatched and does not score it', () => {
    const labels = labelsFor([{ title: 'clean', clauses: { Parties: ['Acme'] } }]);
    const run = scoreRun([record('unknown', { parties: 'Acme' })], labels);

    expect(run.documents).toEqual([]);
    expect(run.unmatched).toEqual(['unknown']);
    expect(run.fields).toEqual([]);
  });

  it('adds the field counts across documents before it makes the totals', () => {
    const labels = labelsFor([
      { title: 'a', clauses: { Parties: ['Acme'] } },
      { title: 'b', clauses: { Parties: ['Northwind'] } },
    ]);
    const run = scoreRun(
      [record('a', { parties: 'Acme' }), record('b', { parties: 'Acme' })],
      labels,
    );

    const parties = run.fields.find((field) => field.field === 'parties')!;
    expect(parties.matched).toBe(1);
    expect(parties.extra).toBe(1);
    expect(parties.missed).toBe(1);
    expect(parties.recall).toBe(0.5);
    expect(parties.precision).toBe(0.5);
  });

  it('counts a wrong value as both missed and extra', () => {
    const labels = labelsFor([{ title: 'a', clauses: { 'Governing Law': ['New York'] } }]);
    const run = scoreRun([record('a', { governing_law: 'Delaware' })], labels);

    const law = run.fields.find((field) => field.field === 'governing_law')!;
    expect(law.missed).toBe(1);
    expect(law.extra).toBe(1);
    expect(law.f1).toBe(0);
  });

  it('ends the field list with the total under ALL', () => {
    const labels = labelsFor([{ title: 'a', clauses: { Parties: ['Acme'], Term: ['two years'] } }]);
    const run = scoreRun([record('a', { parties: 'Acme', term: 'two years' })], labels);

    expect(run.fields.map((field) => field.field)).toEqual(['parties', 'term', 'ALL']);
    expect(run.fields.at(-1)!.f1).toBe(1);
  });
});

describe('formatRunScore', () => {
  it('prints a header, one line per field, and the total last', () => {
    const labels = labelsFor([
      { title: 'a', clauses: { Parties: ['Acme'] } },
      { title: 'b', clauses: { Parties: ['Northwind'] } },
    ]);
    const run = scoreRun(
      [record('a', { parties: 'Acme' }), record('b', { parties: 'Acme' })],
      labels,
    );
    const lines = formatRunScore(run).split('\n');

    expect(lines[0]).toMatch(/^field/);
    expect(lines[0]).toMatch(/precision/);
    expect(lines[0]).toMatch(/recall/);
    expect(lines[0]).toMatch(/f1/);
    expect(lines[1]).toMatch(/^parties/);
    expect(lines[1]).toMatch(/0\.500/);
    expect(lines.at(-1)).toMatch(/^ALL/);
  });
});
