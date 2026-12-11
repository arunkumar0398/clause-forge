import { describe, expect, it, vi } from 'vitest';
import { BadModelOutput, RateLimited, Timeout } from '../src/types';
import { FakeExtractor, extractDocument, parseAnswer } from '../src/extractor';

const input = {
  documentId: 'clean',
  sourcePath: 'data/fixtures/clean.pdf',
  text: 'MASTER SERVICES AGREEMENT ... Acme Corporation ... two (2) years ...',
};

function fake(answers: Record<string, Array<string | Error>>) {
  return new FakeExtractor(answers);
}

describe('parseAnswer', () => {
  it('keeps known clause types and drops everything else', () => {
    const clauses = parseAnswer(
      JSON.stringify({ parties: 'Acme and Northwind', governing_law: 'New York', mood: 'happy' }),
      'clean',
    );
    expect(clauses).toEqual({ parties: 'Acme and Northwind', governing_law: 'New York' });
  });

  it('accepts JSON inside a markdown fence', () => {
    const clauses = parseAnswer('```json\n{"term": "two years"}\n```', 'clean');
    expect(clauses).toEqual({ term: 'two years' });
  });

  it('rejects text that is not JSON', () => {
    expect(() => parseAnswer('I think the parties are Acme.', 'clean')).toThrow(BadModelOutput);
  });

  it('rejects an empty object, because it holds no clause', () => {
    expect(() => parseAnswer('{}', 'clean')).toThrow(/no known clause/);
  });

  it('rejects an array in place of an object', () => {
    expect(() => parseAnswer('["Acme"]', 'clean')).toThrow(BadModelOutput);
  });

  it('rejects a known clause whose value is not a string', () => {
    expect(() => parseAnswer('{"term": 2}', 'clean')).toThrow(/term/);
  });

  it('drops blank values and rejects an answer that holds only blanks', () => {
    expect(parseAnswer('{"term": "  ", "parties": "Acme"}', 'clean')).toEqual({ parties: 'Acme' });
    expect(() => parseAnswer('{"term": "   "}', 'clean')).toThrow(/no known clause/);
  });
});

describe('extractDocument', () => {
  it('turns a clean answer into a document record', async () => {
    const extractor = fake({ clean: ['{"parties": "Acme and Northwind"}'] });
    const record = await extractDocument(extractor, input);
    expect(record).toEqual({
      documentId: 'clean',
      sourcePath: 'data/fixtures/clean.pdf',
      clauses: { parties: 'Acme and Northwind' },
      warnings: [],
    });
  });

  it('retries once when the answer is not JSON, then throws BadModelOutput', async () => {
    const extractor = fake({ clean: ['not json', 'still not json'] });
    await expect(extractDocument(extractor, input)).rejects.toBeInstanceOf(BadModelOutput);
    expect(extractor.calls).toBe(2);
  });

  it('succeeds on the retry when the second answer is clean', async () => {
    const extractor = fake({ clean: ['not json', '{"term": "two years"}'] });
    const record = await extractDocument(extractor, input);
    expect(record.clauses).toEqual({ term: 'two years' });
    expect(extractor.calls).toBe(2);
  });

  it('waits and retries when the model is rate limited', async () => {
    const extractor = fake({
      clean: [new RateLimited('slow down', 250), new RateLimited('slow down', 250), '{"term": "two years"}'],
    });
    const sleep = vi.fn(async () => {});
    const record = await extractDocument(extractor, input, { sleep });
    expect(record.clauses).toEqual({ term: 'two years' });
    expect(extractor.calls).toBe(3);
    expect(sleep).toHaveBeenCalledWith(250);
  });

  it('gives up with RateLimited after too many rate limits', async () => {
    const extractor = fake({
      clean: [new RateLimited('slow down', 10), new RateLimited('slow down', 10), new RateLimited('slow down', 10)],
    });
    await expect(extractDocument(extractor, input, { sleep: async () => {} })).rejects.toBeInstanceOf(
      RateLimited,
    );
    expect(extractor.calls).toBe(3);
  });

  it('throws Timeout when the model takes too long', async () => {
    const slow = new FakeExtractor({ clean: ['{"term": "two years"}'] });
    slow.delayMs = 200;
    await expect(extractDocument(slow, input, { timeoutMs: 20 })).rejects.toBeInstanceOf(Timeout);
  });
});

describe('FakeExtractor', () => {
  it('repeats the last answer when the list runs out', async () => {
    const extractor = new FakeExtractor({ clean: ['{"term": "two years"}'] });
    await extractor.extract(input);
    await extractor.extract(input);
    expect(extractor.calls).toBe(2);
  });

  it('throws a stored error instead of returning it', async () => {
    const extractor = new FakeExtractor({ clean: [new RateLimited('no quota', 5)] });
    await expect(extractor.extract(input)).rejects.toBeInstanceOf(RateLimited);
  });
});
