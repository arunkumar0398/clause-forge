import { describe, expect, it } from 'vitest';
import { parseLabels } from '../src/loadLabels';
import { documentKey, formatRunScore, goldSpans, scoreRun } from '../src/scoreRun';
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
});

describe('goldSpans', () => {
  it('keeps each CUAD answer span separate', () => {
    const labels = labelsFor([
      { title: 'a', clauses: { Parties: ['Acme Corporation', 'Northwind Traders LLC'] } },
    ]);
    expect(goldSpans(labels.documents[0]!).parties).toEqual([
      'Acme Corporation',
      'Northwind Traders LLC',
    ]);
  });

  it('ignores categories that are not mapped to a product field', () => {
    const labels = labelsFor([
      { title: 'a', clauses: { 'Agreement Date': ['1 May 2021'], 'Renewal Term': ['one year'] } },
    ]);
    expect(goldSpans(labels.documents[0]!)).toEqual({});
  });
});

describe('scoreRun', () => {
  it('scores each gold span and does not join them', () => {
    const labels = labelsFor([
      { title: 'a', clauses: { Parties: ['Acme Corporation', 'Northwind Traders LLC'] } },
    ]);
    const run = scoreRun([record('a', { parties: 'Acme Corporation' })], labels);

    const parties = run.fields.find((entry) => entry.field === 'parties')!;
    expect(parties).toMatchObject({ tp: 1, fp: 0, fn: 1, goldSpans: 2, predictions: 1 });
    expect(parties.recall).toBe(0.5);
  });

  it('counts a joined answer as one prediction and two misses', () => {
    const labels = labelsFor([
      { title: 'a', clauses: { Parties: ['Acme Corporation', 'Northwind Traders LLC'] } },
    ]);
    const run = scoreRun(
      [record('a', { parties: 'Acme Corporation, Northwind Traders LLC' })],
      labels,
    );
    expect(run.fields[0]).toMatchObject({ tp: 0, fp: 1, fn: 2 });
  });

  it('does not score a field CUAD cannot benchmark', () => {
    const labels = labelsFor([{ title: 'a', clauses: { Parties: ['Acme'] } }]);
    const run = scoreRun([record('a', { parties: 'Acme', term: 'two years' })], labels);

    expect(run.fields.map((entry) => entry.field)).toEqual(['parties', 'ALL']);
    expect(run.unsupportedProductFields.map((entry) => entry.field)).toContain('term');
  });

  it('lists a record with no label as unmatched and does not score it', () => {
    const labels = labelsFor([{ title: 'a', clauses: { Parties: ['Acme'] } }]);
    const run = scoreRun([record('unknown', { parties: 'Acme' })], labels);

    expect(run.documents).toEqual([]);
    expect(run.coverage.unmatchedIdentities).toEqual(['unknown']);
    expect(run.fields).toEqual([]);
  });

  it('counts missing outputs and failures against the manifest', () => {
    const labels = labelsFor([{ title: 'a', clauses: { Parties: ['Acme'] } }]);
    const run = scoreRun([record('a', { parties: 'Acme' })], labels, {
      manifest: ['a', 'b', 'c'],
      failures: [{ documentId: 'c', error: 'Timeout', message: 'slow' }],
    });

    expect(run.coverage).toMatchObject({
      manifestKnown: true,
      inputDocuments: 3,
      processed: 1,
      failed: 1,
      missingOutputs: ['b'],
      scoredDocuments: 1,
    });
  });

  it('keeps a stale record out of the score', () => {
    const labels = labelsFor([{ title: 'a', clauses: { Parties: ['Acme'] } }]);
    const run = scoreRun(
      [record('a', { parties: 'Acme' }), record('old', { parties: 'Wrong' })],
      labels,
      {
        manifest: ['a'],
        statuses: [{ documentId: 'a', status: 'successful' }],
        verifiedRecords: ['a'],
        recordFiles: ['a', 'old'],
        authoritative: true,
      },
    );

    expect(run.coverage.staleRecords).toEqual(['old']);
    expect(run.coverage.processed).toBe(1);
    expect(run.fields[0]!.tp).toBe(1);
    expect(run.documents.map((doc) => doc.documentId)).toEqual(['a']);
  });

  it('never scores an older record when the current run failed that input', () => {
    const labels = labelsFor([{ title: 'a', clauses: { Parties: ['Acme'] } }]);
    const run = scoreRun([record('a', { parties: 'Acme' })], labels, {
      manifest: ['a'],
      statuses: [{ documentId: 'a', status: 'failed' }],
      verifiedRecords: [],
      recordFiles: ['a'],
      authoritative: true,
    });

    expect(run.fields).toEqual([]);
    expect(run.coverage.statusCounts).toMatchObject({ scored: 0, failed: 1 });
    expect(run.coverage.staleRecords).toEqual(['a']);
    expect(run.endToEnd.fields[0]).toMatchObject({ tp: 0, fp: 0, fn: 1 });
  });

  it('keeps a rejected input visible and counts its gold spans once', () => {
    const labels = labelsFor([{ title: 'a', clauses: { Parties: ['Acme'] } }]);
    const run = scoreRun([], labels, {
      manifest: ['a'],
      statuses: [{ documentId: 'a', status: 'rejected', reason: 'duplicate-id' }],
      authoritative: true,
      recordFiles: [],
    });

    expect(run.coverage.statusCounts.rejected).toBe(1);
    expect(run.coverage.failed).toBe(0);
    expect(run.endToEnd.fields[0]).toMatchObject({ fn: 1 });
  });

  it('marks a claimed output as mismatched when its bytes differ', () => {
    const labels = labelsFor([{ title: 'a', clauses: { Parties: ['Acme'] } }]);
    const run = scoreRun([record('a', { parties: 'Acme' })], labels, {
      manifest: ['a'],
      statuses: [{ documentId: 'a', status: 'successful' }],
      verifiedRecords: [],
      recordFiles: ['a'],
      mismatchedRecords: ['a'],
      authoritative: true,
    });

    expect(run.coverage.statusCounts.mismatched).toBe(1);
    expect(run.fields).toEqual([]);
  });

  it('lists gold labels that no input matches, without scoring them', () => {
    const labels = labelsFor([
      { title: 'a', clauses: { Parties: ['Acme'] } },
      { title: 'b', clauses: { Parties: ['Northwind'] } },
    ]);
    const run = scoreRun([record('a', { parties: 'Acme' })], labels, {
      manifest: ['a'],
      statuses: [{ documentId: 'a', status: 'successful' }],
      verifiedRecords: ['a'],
      recordFiles: ['a'],
      authoritative: true,
    });

    expect(run.coverage.unmatchedGold).toEqual(['b']);
    expect(run.coverage.documentsWithGold).toBe(1);
    expect(run.fields[0]).toMatchObject({ tp: 1, fn: 0 });
  });

  it('does not count the same gold document twice when two entries share its key', () => {
    const labels = labelsFor([{ title: 'a', clauses: { Parties: ['Acme'] } }]);
    const run = scoreRun([], labels, {
      manifest: ['a', 'a.pdf'],
      statuses: [
        { documentId: 'a', status: 'failed' },
        { documentId: 'a.pdf', status: 'failed' },
      ],
      authoritative: true,
      recordFiles: [],
    });

    expect(run.coverage.statusCounts.failed).toBe(2);
    expect(run.endToEnd.fields[0]).toMatchObject({ fp: 0, fn: 1, goldSpans: 1 });
  });

  it('marks records with the same key unscorable instead of overwriting one', () => {
    const labels = labelsFor([{ title: 'Acme Corp', clauses: { Parties: ['Acme'] } }]);
    const run = scoreRun(
      [record('Acme Corp', { parties: 'Acme' }), record('Acme_Corp', { parties: 'Acme' })],
      labels,
      { manifest: ['Acme Corp', 'Acme_Corp'] },
    );

    expect(run.coverage.duplicateRecordKeys).toEqual([
      { key: 'acmecorp', documentIds: ['Acme Corp', 'Acme_Corp'] },
    ]);
    expect(run.coverage.unscorable).toHaveLength(2);
    expect(run.coverage.matchedIdentities).toBe(0);
    expect(run.fields).toEqual([]);
  });

  it('marks a record unscorable when two labels share its key', () => {
    const labels = labelsFor([
      { title: 'Acme Corp', clauses: { Parties: ['Acme'] } },
      { title: 'Acme_Corp', clauses: { Parties: ['Other'] } },
    ]);
    const run = scoreRun([record('Acme Corp', { parties: 'Acme' })], labels, {
      manifest: ['Acme Corp'],
    });

    expect(run.coverage.duplicateGoldKeys).toHaveLength(1);
    expect(run.coverage.unscorable).toEqual([
      { documentId: 'Acme Corp', reason: 'ambiguous-gold-key' },
    ]);
    expect(run.fields).toEqual([]);
  });

  it('adds the gold spans of an unscored document to the end-to-end score', () => {
    const labels = labelsFor([
      { title: 'a', clauses: { Parties: ['Acme'] } },
      { title: 'b', clauses: { Parties: ['Northwind', 'Contoso'] } },
    ]);
    const run = scoreRun([record('a', { parties: 'Acme' })], labels, {
      manifest: ['a', 'b'],
      failures: [{ documentId: 'b', error: 'Timeout' }],
    });

    expect(run.fields[0]).toMatchObject({ tp: 1, fn: 0 });
    expect(run.endToEnd.fields[0]).toMatchObject({ tp: 1, fp: 0, fn: 2 });
    expect(run.endToEnd.fields[0]!.recall).toBeCloseTo(1 / 3, 10);
    expect(run.endToEnd.fields.at(-1)!.field).toBe('ALL');
  });

  it('reports label coverage per field over the scored documents', () => {
    const labels = labelsFor([
      { title: 'a', clauses: { Parties: ['Acme'], 'Governing Law': ['New York'] } },
      { title: 'b', clauses: { Parties: ['Northwind'] } },
    ]);
    const run = scoreRun(
      [record('a', { parties: 'Acme', governing_law: 'New York' }), record('b', { parties: 'Northwind' })],
      labels,
      { manifest: ['a', 'b'] },
    );

    const parties = run.coverage.labelCoverage.find((entry) => entry.field === 'parties')!;
    const law = run.coverage.labelCoverage.find((entry) => entry.field === 'governing_law')!;
    expect(parties).toMatchObject({ documentsWithLabel: 2, documentsScored: 2, coverage: 1 });
    expect(law).toMatchObject({ documentsWithLabel: 1, documentsScored: 2, coverage: 0.5 });
  });

  it('keeps label coverage at or below 1 when a labelled document was not scored', () => {
    const labels = labelsFor([
      { title: 'a', clauses: { Parties: ['Acme'] } },
      { title: 'b', clauses: { Parties: ['Northwind'] } },
    ]);
    const run = scoreRun([record('a', { parties: 'Acme' })], labels, {
      manifest: ['a', 'b'],
      failures: [{ documentId: 'b', error: 'CorruptFile' }],
    });

    const parties = run.coverage.labelCoverage.find((entry) => entry.field === 'parties')!;
    expect(parties).toMatchObject({
      documentsWithLabel: 1,
      documentsScored: 1,
      coverage: 1,
      documentsWithLabelInManifest: 2,
      manifestCoverage: 1,
    });
  });

  it('keeps unsupported and unknown CUAD categories visible', () => {
    const labels = labelsFor([
      { title: 'a', clauses: { Parties: ['Acme'], 'Weird Clause': ['x'], 'Agreement Date': ['1 May'] } },
    ]);
    const run = scoreRun([record('a', { parties: 'Acme' })], labels);

    expect(run.taxonomy.unknown.map((entry) => entry.category)).toEqual(['Weird Clause']);
    expect(run.taxonomy.review.map((entry) => entry.category)).toContain('Agreement Date');
    expect(run.taxonomy.mapped.find((entry) => entry.category === 'Parties')?.spans).toBe(1);
  });

  it('gives zero counts, not NaN, when nothing was scored', () => {
    const run = scoreRun([], labelsFor([]));
    expect(run.fields).toEqual([]);
    expect(run.macro.exactF1).toBe(0);
    expect(run.coverage.authoritative).toBe(false);
  });
});

describe('formatRunScore', () => {
  it('prints a header with tp, fp and fn, and the total last', () => {
    const labels = labelsFor([{ title: 'a', clauses: { Parties: ['Acme'] } }]);
    const run = scoreRun([record('a', { parties: 'Acme' })], labels);
    const lines = formatRunScore(run).split('\n');

    expect(lines[0]).toMatch(/^field\s+tp\s+fp\s+fn/);
    expect(lines[1]).toMatch(/^parties/);
    expect(lines.at(-1)).toMatch(/^ALL/);
  });
});
