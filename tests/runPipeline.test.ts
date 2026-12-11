import { describe, expect, it } from 'vitest';
import { copyFile, mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FakeExtractor } from '../src/extractor';
import { runPipeline } from '../src/runPipeline';
import type { RunReport } from '../src/runPipeline';
import { sha256 } from '../src/provenance';

const fixtures = fileURLToPath(new URL('../data/fixtures/', import.meta.url));

/** A fresh input folder with the listed fixture PDFs copied into it. */
async function makeInput(pdfs: string[]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'clause-forge-in-'));
  for (const name of pdfs) await copyFile(join(fixtures, name), join(dir, name));
  return dir;
}

/** Copy one fixture twice, under two names that differ only in case. */
async function makeTwinInput(names: [string, string]): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'clause-forge-in-'));
  for (const name of names) await copyFile(join(fixtures, 'clean.pdf'), join(dir, name));
  return dir;
}

async function makeOutput(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'clause-forge-out-'));
}

async function readReport(dir: string): Promise<RunReport> {
  return JSON.parse(await readFile(join(dir, 'run-report.json'), 'utf8')) as RunReport;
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

    const report = await readReport(outputDir);
    expect(report.schemaVersion).toBe(3);
    expect(report.statuses.map((entry) => entry.status)).toEqual(['successful', 'successful']);
    const output = report.outputs.find((entry) => entry.documentId === 'clean')!;
    expect(output.sha256).toBe(sha256(Buffer.from(await readFile(join(outputDir, 'clean.json')))));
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

    const report = await readReport(outputDir);
    expect(report.statuses).toEqual([
      { documentId: 'clean', status: 'failed' },
      { documentId: 'two-column', status: 'successful' },
    ]);
    expect(report.outputs.map((entry) => entry.documentId)).toEqual(['two-column']);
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

    expect(result.records).toEqual([]);
    expect(result.failures).toEqual([]);
    expect(result.report.documents).toBe(0);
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

  it('rejects duplicate input ids before any model call or output', async () => {
    const inputDir = await makeTwinInput(['foo.pdf', 'foo.PDF']);
    const outputDir = await makeOutput();
    const extractor = new FakeExtractor({ foo: ['{"term": "two years"}'] });

    const result = await runPipeline({ inputDir, outputDir, extractor });

    expect(extractor.calls).toBe(0);
    expect(result.records).toEqual([]);
    expect(await readdir(outputDir)).toEqual(['run-report.json']);

    const report = await readReport(outputDir);
    expect(report.preflight).toEqual([
      { kind: 'duplicate-id', key: 'foo', inputs: ['foo.PDF', 'foo.pdf'] },
    ]);
    expect(report.statuses).toEqual([
      { documentId: 'foo', status: 'rejected', reason: 'duplicate-id' },
    ]);
    expect(report.rejected).toBe(1);
  });

  it('rejects output file name collisions before a record can be overwritten', async () => {
    const inputDir = await makeTwinInput(['A.pdf', 'a.pdf']);
    const outputDir = await makeOutput();
    const extractor = new FakeExtractor({ A: ['{"term": "one"}'], a: ['{"term": "two"}'] });

    const result = await runPipeline({ inputDir, outputDir, extractor });

    expect(extractor.calls).toBe(0);
    expect(result.records).toEqual([]);
    expect(await readdir(outputDir)).toEqual(['run-report.json']);

    const report = await readReport(outputDir);
    expect(report.preflight[0]).toMatchObject({ kind: 'output-collision', key: 'a.json' });
    expect(report.statuses.every((entry) => entry.status === 'rejected')).toBe(true);
  });

  it('leaves an older record in place when the input is rejected', async () => {
    const inputDir = await makeTwinInput(['clean.pdf', 'clean.PDF']);
    const outputDir = await makeOutput();
    const old = '{"documentId":"clean","sourcePath":"old","clauses":{},"warnings":[]}';
    await writeFile(join(outputDir, 'clean.json'), old);

    await runPipeline({
      inputDir,
      outputDir,
      extractor: new FakeExtractor({ clean: ['{"term": "two years"}'] }),
    });

    expect(await readFile(join(outputDir, 'clean.json'), 'utf8')).toBe(old);
    expect((await readReport(outputDir)).outputs).toEqual([]);
  });

  it('takes only the named inputs in manifest mode', async () => {
    const inputDir = await makeInput(['clean.pdf', 'two-column.pdf']);
    const outputDir = await makeOutput();

    const pdf = await readFile(join(inputDir, 'clean.pdf'));
    const result = await runPipeline({
      inputDir,
      outputDir,
      extractor: new FakeExtractor({ clean: ['{"term": "two years"}'] }),
      inputs: ['clean.pdf'],
      manifestSource: 'data/manifest.json',
      manifest: {
        sha256: sha256(Buffer.from('the exact manifest bytes')),
        source: 'theatticusproject/cuad',
        revision: 'rev-1',
        documents: [
          {
            datasetPath: 'CUAD_v1/full_contract_pdf/Part_I/clean.pdf',
            file: 'clean.pdf',
            bytes: pdf.length,
            sha256: sha256(pdf),
            digestCheck: 'matched-recorded-metadata',
          },
        ],
      },
    });

    expect(result.records.map((record) => record.documentId)).toEqual(['clean']);
    const report = await readReport(outputDir);
    expect(report.inputMode).toBe('manifest');
    expect(report.manifestSource).toBe('data/manifest.json');
    expect(report.manifest).toEqual(['clean']);
    // The exact manifest bytes, not a hash of the id list.
    expect(report.manifestSha256).toBe(sha256(Buffer.from('the exact manifest bytes')));
    expect(report.dataset).toEqual({ source: 'theatticusproject/cuad', revision: 'rev-1' });
    expect(report.inputs).toEqual([
      {
        documentId: 'clean',
        datasetPath: 'CUAD_v1/full_contract_pdf/Part_I/clean.pdf',
        file: 'clean.pdf',
        bytes: pdf.length,
        sha256: sha256(pdf),
        digestCheck: 'matched-recorded-metadata',
      },
    ]);
    expect(report.runId).toMatch(/^[0-9a-f]{64}$/);
    expect(report.inputSetSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('rejects a named input that is not there', async () => {
    const inputDir = await makeInput(['clean.pdf']);
    const outputDir = await makeOutput();

    const result = await runPipeline({
      inputDir,
      outputDir,
      extractor: new FakeExtractor({}),
      inputs: ['ghost.pdf'],
    });

    expect(result.records).toEqual([]);
    const report = await readReport(outputDir);
    expect(report.preflight[0]).toMatchObject({ kind: 'missing-input', inputs: ['ghost.pdf'] });
    expect(report.statuses).toEqual([
      { documentId: 'ghost', status: 'rejected', reason: 'missing-input' },
    ]);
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

    const report = await readReport(outputDir);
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

  it('records the manifest, the run id, the model settings and opaque prompt ids', async () => {
    const inputDir = await makeInput(['clean.pdf']);
    const outputDir = await makeOutput();

    await runPipeline({
      inputDir,
      outputDir,
      extractor: new FakeExtractor({ clean: ['{"term": "two years"}'] }),
      runInfo: { provider: 'fake', model: 'fake-model', promptHash: 'hash1' },
      now: () => new Date('2026-12-11T12:00:00Z'),
    });

    const report = await readReport(outputDir);
    expect(report.manifest).toEqual(['clean']);
    expect(report.runId).toMatch(/^[0-9a-f]{64}$/);
    expect(report.startedAt).toBe('2026-12-11T12:00:00.000Z');
    expect(report.runInfo).toEqual({ provider: 'fake', model: 'fake-model', promptHash: 'hash1' });
    expect(Object.values(report.promptIds ?? {})).toEqual(['clean']);
    expect(Object.keys(report.promptIds ?? {})[0]).toMatch(/^doc-[0-9a-f]{12}$/);
  });

  it('says nothing failed on a clean run', async () => {
    const inputDir = await makeInput(['clean.pdf']);
    const outputDir = await makeOutput();

    await runPipeline({
      inputDir,
      outputDir,
      extractor: new FakeExtractor({ clean: ['{"term": "two years"}'] }),
    });

    const report = await readReport(outputDir);
    expect(report.documents).toBe(1);
    expect(report.records).toBe(1);
    expect(report.failed).toBe(0);
    expect(report.failures).toEqual([]);
  });
});
