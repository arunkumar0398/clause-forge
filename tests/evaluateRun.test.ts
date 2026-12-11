import { copyFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  SCORE_REPORT_FILE,
  evaluateRun,
  parseRunReport,
  readRecords,
  recordFileNames,
  writeScoreReport,
} from '../src/evaluateRun';

const sampleLabels = fileURLToPath(new URL('./fixtures/cuad-sample.json', import.meta.url));
const documentId = 'Acme_Northwind_MSA_2021';

async function setup(options: {
  records: Record<string, unknown>;
  report?: Record<string, unknown> | null;
  dataset?: Record<string, unknown>;
}): Promise<{ recordsDir: string; labelsPath: string }> {
  const base = await mkdtemp(join(tmpdir(), 'clause-forge-eval-'));
  const recordsDir = join(base, 'records');
  const labelsDir = join(base, 'labels');
  await mkdir(recordsDir, { recursive: true });
  await mkdir(labelsDir, { recursive: true });

  for (const [name, body] of Object.entries(options.records)) {
    const text = typeof body === 'string' ? body : JSON.stringify(body, null, 2);
    await writeFile(join(recordsDir, name), text);
  }
  if (options.report !== null) {
    await writeFile(
      join(recordsDir, 'run-report.json'),
      JSON.stringify(
        options.report ?? {
          schemaVersion: 1,
          inputDir: 'data/raw',
          outputDir: 'out/records',
          manifest: [documentId],
          documents: 1,
          records: 1,
          failed: 0,
          failures: [],
          runInfo: {
            provider: 'fake',
            model: 'fake-model',
            promptHash: 'abc123',
            parameters: { temperature: 0 },
          },
        },
        null,
        2,
      ),
    );
  }
  if (options.dataset) {
    await writeFile(join(labelsDir, 'dataset.json'), JSON.stringify(options.dataset, null, 2));
  }

  const labelsPath = join(labelsDir, 'CUAD_v1.json');
  await copyFile(sampleLabels, labelsPath);
  return { recordsDir, labelsPath };
}

const goodRecord = {
  documentId,
  sourcePath: `data/raw/${documentId}.pdf`,
  clauses: {
    parties: 'Acme Corporation',
    governing_law: 'the laws of the State of New York',
    term: 'five years',
  },
  warnings: [],
};

describe('evaluateRun', () => {
  it('scores spans, writes a report, and names its inputs', async () => {
    const { recordsDir, labelsPath } = await setup({
      records: { [`${documentId}.json`]: goodRecord },
      dataset: {
        source: 'theatticusproject/cuad',
        revision: 'abc123sha',
        downloadedAt: '2026-12-11T00:00:00.000Z',
        files: [{ path: 'CUAD_v1/CUAD_v1.json', bytes: 10, sha256: 'deadbeef' }],
      },
    });

    const { run, report } = await evaluateRun({
      recordsDir,
      labelsPath,
      repository: 'fb68424',
      now: () => new Date('2026-12-11T12:00:00Z'),
    });

    expect(run.coverage.inputDocuments).toBe(1);
    const parties = run.fields.find((field) => field.field === 'parties')!;
    expect(parties).toMatchObject({ tp: 1, fp: 0, fn: 1 });
    const law = run.fields.find((field) => field.field === 'governing_law')!;
    expect(law.tp).toBe(1);

    expect(report.schemaVersion).toBe(1);
    expect(report.generatedAt).toBe('2026-12-11T12:00:00.000Z');
    expect(report.repository).toBe('fb68424');
    expect(report.scoring.version).toBe('exact-span-v1');
    expect(report.scoring.overlapThreshold).toBe(0.8);
    expect(report.taxonomy.version).toBe('cuad-crosswalk-v1');
    // Sample labels: Parties 2 spans, Governing Law 1, everything else 0.
    expect(report.taxonomy.spanTotals).toEqual({ mapped: 3, review: 0, unsupported: 0, unknown: 0 });
    expect(report.dataset).toMatchObject({
      source: 'theatticusproject/cuad',
      revision: 'abc123sha',
      labelsSha256: 'deadbeef',
    });
    expect(report.run).toMatchObject({
      model: 'fake-model',
      provider: 'fake',
      promptHash: 'abc123',
      manifestKnown: true,
    });
    expect(report.run.manifest).toEqual([documentId]);
    expect(report.taxonomy.unsupportedProductFields.map((entry) => entry.field)).toEqual([
      'term',
      'termination',
      'payment_terms',
    ]);
  });

  it('keeps absolute paths and the model prompt map out of the report', async () => {
    const { recordsDir, labelsPath } = await setup({
      records: { [`${documentId}.json`]: goodRecord },
    });
    const { report } = await evaluateRun({ recordsDir, labelsPath });
    const text = JSON.stringify(report);

    expect(text).not.toContain(recordsDir);
    expect(text).not.toContain(tmpdir());
    expect(text).not.toContain('promptIds');
    expect(report.run.model).toBe('fake-model');
  });

  it('keeps a stale record out of the field counts', async () => {
    const { recordsDir, labelsPath } = await setup({
      records: {
        [`${documentId}.json`]: goodRecord,
        'old.json': { documentId: 'old', sourcePath: 'data/raw/old.pdf', clauses: { parties: 'Wrong' }, warnings: [] },
      },
    });

    const { run } = await evaluateRun({ recordsDir, labelsPath });
    expect(run.coverage.staleRecords).toEqual(['old']);
    expect(run.fields.find((field) => field.field === 'parties')!.tp).toBe(1);
  });

  it('reports failures and missing outputs instead of shrinking the denominator', async () => {
    const { recordsDir, labelsPath } = await setup({
      records: { [`${documentId}.json`]: goodRecord },
      report: {
        schemaVersion: 1,
        inputDir: 'data/raw',
        outputDir: 'out/records',
        manifest: [documentId, 'missing-doc', 'failed-doc'],
        documents: 3,
        records: 1,
        failed: 1,
        failures: [{ documentId: 'failed-doc', error: 'Timeout', message: 'slow' }],
      },
    });

    const { run, report } = await evaluateRun({ recordsDir, labelsPath });
    expect(run.coverage.inputDocuments).toBe(3);
    expect(run.coverage.failed).toBe(1);
    expect(run.coverage.missingOutputs).toEqual(['missing-doc']);
    expect(report.failures).toEqual([
      { documentId: 'failed-doc', error: 'Timeout', message: 'slow' },
    ]);
  });

  it('marks two records with one key unscorable and keeps both visible', async () => {
    const { recordsDir, labelsPath } = await setup({
      records: {
        [`${documentId}.json`]: goodRecord,
        'Acme Northwind MSA 2021.json': { ...goodRecord, documentId: 'Acme Northwind MSA 2021' },
      },
      report: {
        schemaVersion: 1,
        inputDir: 'data/raw',
        outputDir: 'out/records',
        manifest: [documentId, 'Acme Northwind MSA 2021'],
        documents: 2,
        records: 2,
        failed: 0,
        failures: [],
      },
    });

    const { run } = await evaluateRun({ recordsDir, labelsPath });
    expect(run.coverage.duplicateRecordKeys).toHaveLength(1);
    expect(run.coverage.unscorable).toHaveLength(2);
    expect(run.fields).toEqual([]);
  });

  it('stops on a run report that is not JSON', async () => {
    const { recordsDir, labelsPath } = await setup({
      records: { [`${documentId}.json`]: goodRecord },
      report: null,
    });
    await writeFile(join(recordsDir, 'run-report.json'), 'not json');
    await expect(evaluateRun({ recordsDir, labelsPath })).rejects.toThrow(/run-report\.json/);
  });

  it('stops on a record file that is not JSON', async () => {
    const { recordsDir, labelsPath } = await setup({ records: { 'bad.json': 'not json' } });
    await expect(evaluateRun({ recordsDir, labelsPath })).rejects.toThrow(/not valid JSON/);
  });

  it('says the manifest is unknown when an old run report has none', async () => {
    const { recordsDir, labelsPath } = await setup({
      records: { [`${documentId}.json`]: goodRecord },
      report: { inputDir: 'data/raw', outputDir: 'out/records', documents: 1, records: 1, failed: 0, failures: [] },
    });

    const { run, report } = await evaluateRun({ recordsDir, labelsPath });
    expect(run.coverage.manifestKnown).toBe(false);
    expect(report.run.manifest).toEqual([]);
    expect(report.dataset.revision).toBe('unknown');
  });
});

describe('report files', () => {
  it('writes score-report.json and does not read it back as a record', async () => {
    const { recordsDir, labelsPath } = await setup({
      records: { [`${documentId}.json`]: goodRecord },
    });
    const { report } = await evaluateRun({ recordsDir, labelsPath });
    const path = await writeScoreReport(recordsDir, report);

    expect(await recordFileNames(recordsDir)).toEqual([`${documentId}.json`]);
    expect(JSON.parse(await readFile(path, 'utf8')).schemaVersion).toBe(1);
    expect(await readRecords(recordsDir)).toHaveLength(1);
    expect(path.endsWith(SCORE_REPORT_FILE)).toBe(true);
  });

  it('rejects a run report that is not a run report', () => {
    expect(parseRunReport({})).toBeUndefined();
    expect(parseRunReport(null)).toBeUndefined();
  });
});
