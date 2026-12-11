import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { clauseFromQuestion, loadLabels, parseLabels } from '../src/loadLabels';

const sample = fileURLToPath(new URL('./fixtures/cuad-sample.json', import.meta.url));

describe('loadLabels', () => {
  it('reads the clause list and character spans from a CUAD file', async () => {
    const labels = await loadLabels(sample);
    expect(labels.version).toBe('CUAD_v1');
    const doc = labels.documents[0]!;
    expect(doc.documentId).toBe('Acme_Northwind_MSA_2021');
    expect(Object.keys(doc.clauses).sort()).toEqual(['Governing Law', 'Parties']);
    expect(doc.clauses['Parties']).toEqual([
      { clause: 'Parties', text: 'Acme Corporation', start: 74, end: 90 },
      { clause: 'Parties', text: 'Northwind Traders LLC', start: 108, end: 129 },
    ]);
  });

  it('gives an end index that matches the context text', async () => {
    const labels = await loadLabels(sample);
    const raw = (await import('node:fs/promises')).readFile;
    const context = JSON.parse(await raw(sample, 'utf8')).data[0].paragraphs[0].context;
    for (const clause of Object.values(labels.documents[0]!.clauses).flat()) {
      expect(context.slice(clause.start, clause.end)).toBe(clause.text);
    }
  });

  it('drops impossible answers and answers with no span', () => {
    const labels = parseLabels({
      version: 'CUAD_v1',
      data: [
        {
          title: 'x',
          paragraphs: [
            {
              qas: [
                {
                  question: 'Highlight the parts related to "Term" that should be reviewed',
                  answers: [],
                  is_impossible: true,
                },
                {
                  question: 'Highlight the parts related to "Term" that should be reviewed',
                  answers: [{ text: '' }],
                  is_impossible: false,
                },
              ],
            },
          ],
        },
      ],
    });
    expect(labels.documents[0]!.clauses).toEqual({});
  });

  it('rejects a file that is not CUAD-shaped', () => {
    expect(() => parseLabels({})).toThrow(/missing data/);
  });

  it('extracts the clause name from the question', () => {
    expect(clauseFromQuestion('Highlight the parts (if any) related to "Governing Law" that')).toBe(
      'Governing Law',
    );
    expect(clauseFromQuestion('no clause here')).toBeUndefined();
  });
});
