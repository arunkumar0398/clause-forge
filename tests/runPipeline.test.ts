import { describe, expect, it } from 'vitest';
import { copyFile, mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FakeExtractor } from '../src/extractor';
import { runPipeline } from '../src/runPipeline';

const fixtures = fileURLToPath(new URL('../data/fixtures/', import.meta.url));

/** A fresh input folder with the listed fixture PDFs copied into it. */
async function makeInput(pdfs: string[]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'clause-forge-in-'));
  for (const name of pdfs) await copyFile(join(fixtures, name), join(dir, name));
  return dir;
}

async function makeOutput(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'clause-forge-out-'));
}

describe('runPipeline', () => {
  it('writes one JSON record per PDF', async () => {
    const inputDir = await makeInput(['clean.pdf', 'two-column.pdf']);
    const outputDir = await makeOutput();
    const extractor = new FakeExtractor({
      clean: ['{"parties": "Acme and Northwind", "term": "two years"}'],
      'two-column': ['{"payment_terms": "USD 1,500 per month"}'],
    });

    const result = await runPipeline({ inputDir, outputDir, extractor });

    expect(result.failures).toEqual([]);
    expect(result.records.map((record) => record.documentId)).toEqual(['clean', 'two-column']);
    expect(await readdir(outputDir)).toEqual(['clean.json', 'run-report.json', 'two-column.json']);

    const saved = JSON.parse(await readFile(join(outputDir, 'clean.json'), 'utf8'));
    expect(saved).toEqual({
      documentId: 'clean',
      sourcePath: join(inputDir, 'clean.pdf'),
      clauses: { parties: 'Acme and Northwind', term: 'two years' },
      warnings: [],
    });
  });

  it('ignores files that are not PDFs', async () => {
    const inputDir = await makeInput(['clean.pdf']);
    await writeFile(join(inputDir, 'notes.txt'), 'not a contract');
    const outputDir = await makeOutput();

    const result = await runPipeline({
      inputDir,
      outputDir,
      extractor: new FakeExtractor({ clean: ['{"term": "two years"}'] }),
    });

    expect(result.records).toHaveLength(1);
    expect(result.failures).toEqual([]);
    expect(await readdir(outputDir)).toEqual(['clean.json', 'run-report.json']);
  });

  it('records a bad model answer and keeps going with the other documents', async () => {
    const inputDir = await makeInput(['clean.pdf', 'two-column.pdf']);
    const outputDir = await makeOutput();
    const extractor = new FakeExtractor({
      clean: ['not json', 'still not json'],
      'two-column': ['{"term": "two years"}'],
    });

    const result = await runPipeline({ inputDir, outputDir, extractor });

    expect(result.records.map((record) => record.documentId)).toEqual(['two-column']);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toMatchObject({ documentId: 'clean', error: 'BadModelOutput' });
    expect(await readdir(outputDir)).toEqual(['run-report.json', 'two-column.json']);
  });

  it('records a corrupt file instead of throwing', async () => {
    const inputDir = await makeInput([]);
    await writeFile(join(inputDir, 'broken.pdf'), 'this is not a PDF');
    const outputDir = await makeOutput();

    const result = await runPipeline({
      inputDir,
      outputDir,
      extractor: new FakeExtractor({}),
    });

    expect(result.records).toEqual([]);
    expect(result.failures).toHaveLength(1);
    expect(result.failures[0]).toMatchObject({ documentId: 'broken', error: 'CorruptFile' });
  });

  it('returns empty results for a folder with no PDFs', async () => {
    const inputDir = await makeInput([]);
    const outputDir = await makeOutput();

    const result = await runPipeline({ inputDir, outputDir, extractor: new FakeExtractor({}) });

    expect(result).toEqual({ records: [], failures: [] });
  });

  it('creates the output folder when it does not exist', async () => {
    const inputDir = await makeInput(['clean.pdf']);
    const base = await makeOutput();
    const outputDir = join(base, 'nested', 'records');

    const result = await runPipeline({
      inputDir,
      outputDir,
      extractor: new FakeExtractor({ clean: ['{"term": "two years"}'] }),
    });

    expect(result.failures).toEqual([]);
    expect(await readdir(outputDir)).toEqual(['clean.json', 'run-report.json']);
  });
});

describe('the run report', () => {
  it('lists every failure with its reason', async () => {
    const inputDir = await makeInput(['clean.pdf', 'two-column.pdf']);
    const outputDir = await makeOutput();
    const extractor = new FakeExtractor({
      clean: ['not json', 'still not json'],
      'two-column': ['{"term": "two years"}'],
    });

    await runPipeline({ inputDir, outputDir, extractor });

    const report = JSON.parse(await readFile(join(outputDir, 'run-report.json'), 'utf8'));
    expect(report.documents).toBe(2);
    expect(report.records).toBe(1);
    expect(report.failed).toBe(1);
    expect(report.failures).toEqual([
      {
        documentId: 'clean',
        sourcePath: join(inputDir, 'clean.pdf'),
        error: 'BadModelOutput',
        message: expect.any(String),
      },
    ]);
  });

  it('records the manifest, the model settings and the opaque prompt ids', async () => {
    const inputDir = await makeInput(['clean.pdf']);
    const outputDir = await makeOutput();

    await runPipeline({
      inputDir,
      outputDir,
      extractor: new FakeExtractor({ clean: ['{"term": "two years"}'] }),
      runInfo: { provider: 'fake', model: 'fake-model', promptHash: 'hash1' },
    });

    const report = JSON.parse(await readFile(join(outputDir, 'run-report.json'), 'utf8'));
    expect(report.schemaVersion).toBe(1);
    expect(report.manifest).toEqual(['clean']);
    expect(report.runInfo).toEqual({ provider: 'fake', model: 'fake-model', promptHash: 'hash1' });
    expect(Object.values(report.promptIds)).toEqual(['clean']);
    expect(Object.keys(report.promptIds)[0]).toMatch(/^doc-[0-9a-f]{12}$/);
  });

  it('says nothing failed on a clean run', async () => {
    const inputDir = await makeInput(['clean.pdf']);
    const outputDir = await makeOutput();

    await runPipeline({
      inputDir,
      outputDir,
      extractor: new FakeExtractor({ clean: ['{"term": "two years"}'] }),
    });

    const report = JSON.parse(await readFile(join(outputDir, 'run-report.json'), 'utf8'));
    expect(report.documents).toBe(1);
    expect(report.records).toBe(1);
    expect(report.failed).toBe(0);
    expect(report.failures).toEqual([]);
  });
});
