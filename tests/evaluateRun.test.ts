import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  LOCAL_SCORE_REPORT_FILE,
  SCORE_REPORT_FILE,
  evaluateRun,
  parseRunReport,
  readRecords,
  recordFileNames,
  validateRunReport,
  writeScoreReport,
} from '../src/evaluateRun';
import type { RunReport } from '../src/runPipeline';

const sampleLabels = fileURLToPath(new URL('./fixtures/cuad-sample.json', import.meta.url));
const documentId = 'Acme_Northwind_MSA_2021';

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

function labelsHash(text: string): string {
  return sha256(text);
}

async function writeRunReport(
  dir: string,
  options: {
    manifest: string[];
    failed?: string[];
    rejected?: string[];
    runInfo?: Record<string, unknown>;
  },
): Promise<RunReport> {
  const failed = options.failed ?? [];
  const rejected = options.rejected ?? [];
  const statuses = options.manifest.map((id) => {
    if (rejected.includes(id)) {
      return { documentId: id, status: 'rejected' as const, reason: 'duplicate-id' };
    }
    if (failed.includes(id)) return { documentId: id, status: 'failed' as const };
    return { documentId: id, status: 'successful' as const };
  });

  const outputs = [];
  for (const status of statuses) {
    if (status.status !== 'successful') continue;
    const text = await readFile(join(dir, `${status.documentId}.json`), 'utf8');
    outputs.push({
      documentId: status.documentId,
      file: `${status.documentId}.json`,
      bytes: Buffer.byteLength(text),
      sha256: sha256(text),
    });
  }

  const report: RunReport = {
    schemaVersion: 2,
    runId: sha256(`run:${[...options.manifest].sort().join('|')}`),
    startedAt: '2026-12-11T11:00:00.000Z',
    finishedAt: '2026-12-11T11:05:00.000Z',
    inputMode: 'directory',
    manifestSha256: sha256([...options.manifest].sort().join('\n')),
    inputDir: 'data/raw',
    outputDir: 'out/records',
    manifest: options.manifest,
    statuses,
    preflight: [],
    documents: options.manifest.length,
    records: outputs.length,
    failed: failed.length,
    rejected: rejected.length,
    failures: failed.map((id) => ({
      documentId: id,
      sourcePath: `data/raw/${id}.pdf`,
      error: 'Timeout',
      message: 'the model did not answer in time',
    })),
    outputs,
    runInfo: (options.runInfo as RunReport['runInfo']) ?? {
      provider: 'fake',
      model: 'fake-model',
      promptHash: 'abc123',
      parameters: { temperature: 0 },
    },
    promptIds: { [`doc-${sha256(options.manifest[0] ?? 'x').slice(0, 12)}`]: options.manifest[0] ?? 'x' },
  };
  await writeFile(join(dir, 'run-report.json'), JSON.stringify(report, null, 2));
  return report;
}

async function setup(options: {
  records: Record<string, unknown>;
  report?: false | 'auto' | { manifest: string[]; failed?: string[]; rejected?: string[] } | { raw: unknown };
  dataset?: false | 'auto' | Record<string, unknown>;
}): Promise<{ recordsDir: string; labelsPath: string; labelsText: string }> {
  const base = await mkdtemp(join(tmpdir(), 'clause-forge-eval-'));
  const recordsDir = join(base, 'records');
  const labelsDir = join(base, 'labels');
  await mkdir(recordsDir, { recursive: true });
  await mkdir(labelsDir, { recursive: true });

  for (const [name, body] of Object.entries(options.records)) {
    const text = typeof body === 'string' ? body : JSON.stringify(body, null, 2);
    await writeFile(join(recordsDir, name), text);
  }
  const labelsText = await readFile(sampleLabels, 'utf8');
  const labelsPath = join(labelsDir, 'CUAD_v1.json');
  await writeFile(labelsPath, labelsText);

  if (options.dataset !== false) {
    const body =
      options.dataset && options.dataset !== 'auto'
        ? options.dataset
        : {
            source: 'theatticusproject/cuad',
            revision: 'abc123sha',
            downloadedAt: '2026-12-11T00:00:00.000Z',
            files: [
              {
                path: 'CUAD_v1/CUAD_v1.json',
                bytes: Buffer.byteLength(labelsText),
                sha256: labelsHash(labelsText),
              },
            ],
          };
    await writeFile(join(labelsDir, 'dataset.json'), JSON.stringify(body, null, 2));
  }

  if (options.report !== false) {
    if (typeof options.report === 'object' && 'raw' in options.report) {
      await writeFile(join(recordsDir, 'run-report.json'), JSON.stringify(options.report.raw, null, 2));
    } else if (typeof options.report === 'object') {
      await writeRunReport(recordsDir, options.report);
    } else {
      await writeRunReport(recordsDir, { manifest: [documentId] });
    }
  }

  return { recordsDir, labelsPath, labelsText };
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
  it('scores spans, writes a shareable report, and names its inputs', async () => {
    const { recordsDir, labelsPath, labelsText } = await setup({
      records: { [`${documentId}.json`]: goodRecord },
    });

    const { run, report } = await evaluateRun({
      recordsDir,
      labelsPath,
      repository: 'fb68424',
      now: () => new Date('2026-12-11T12:00:00Z'),
    });

    expect(run.coverage.inputDocuments).toBe(1);
    expect(run.coverage.authoritative).toBe(true);
    expect(run.coverage.statusCounts).toMatchObject({ scored: 1, failed: 0, rejected: 0 });
    const parties = run.fields.find((field) => field.field === 'parties')!;
    expect(parties).toMatchObject({ tp: 1, fp: 0, fn: 1 });
    expect(run.fields.find((field) => field.field === 'governing_law')!.tp).toBe(1);

    expect(report.schemaVersion).toBe(2);
    expect(report.generatedAt).toBe('2026-12-11T12:00:00.000Z');
    expect(report.repository).toBe('fb68424');
    expect(report.metric.status).toBe('exploratory');
    expect(report.metric.limitations.length).toBeGreaterThan(0);
    expect(report.scoring.version).toBe('exact-text-span-v2');
    expect(report.mode).toMatchObject({ authoritative: true, legacy: false });
    expect(report.taxonomy.version).toBe('cuad-crosswalk-v1');
    expect(report.dataset).toMatchObject({
      source: 'theatticusproject/cuad',
      revision: 'abc123sha',
      labelsSha256: labelsHash(labelsText),
      labelsCheck: 'verified',
    });
    expect(report.run).toMatchObject({
      model: 'fake-model',
      provider: 'fake',
      promptHash: 'abc123',
      manifestKnown: true,
    });
    expect(report.run.manifestOpaque).toHaveLength(1);
    expect(report.provenance.outputs).toMatchObject({ claimed: 1, verified: 1 });
    expect(report.provenance.valid).toBe(true);
    expect(report.taxonomy.unsupportedProductFields.map((entry) => entry.field)).toEqual([
      'term',
      'termination',
      'payment_terms',
    ]);
  });

  it('keeps paths, document names, messages and the prompt map out of the shareable report', async () => {
    const { recordsDir, labelsPath } = await setup({
      records: { [`${documentId}.json`]: goodRecord },
    });
    const { report, local } = await evaluateRun({ recordsDir, labelsPath });
    const text = JSON.stringify(report);

    expect(text).not.toContain(recordsDir);
    expect(text).not.toContain(tmpdir());
    expect(text).not.toContain('promptIds');
    expect(text).not.toContain(documentId);
    expect(text).not.toContain('data/raw/');
    expect(local.documents[0]!.documentId).toBe(documentId);
    expect(local.promptIds).toBeDefined();
  });

  it('does not score an older record when the current run fails that id', async () => {
    const { recordsDir, labelsPath } = await setup({
      records: { [`${documentId}.json`]: goodRecord },
      report: { manifest: [documentId], failed: [documentId] },
    });

    const { run, report } = await evaluateRun({ recordsDir, labelsPath });

    expect(run.coverage.statusCounts.failed).toBe(1);
    expect(run.coverage.staleRecords).toEqual([documentId]);
    expect(run.fields).toEqual([]);
    // Gold spans of the failed document are false negatives end to end.
    expect(run.endToEnd.fields.at(-1)).toMatchObject({ tp: 0, fp: 0, fn: 3 });
    expect(run.endToEnd.authoritative).toBe(true);
    expect(report.coverage.statusCounts.failed).toBe(1);
  });

  it('still produces a report when every document fails', async () => {
    const { recordsDir, labelsPath } = await setup({
      records: {},
      report: { manifest: [documentId], failed: [documentId] },
    });

    const { run, report } = await evaluateRun({ recordsDir, labelsPath });

    expect(run.coverage.scoredDocuments).toBe(0);
    expect(run.coverage.failed).toBe(1);
    expect(run.endToEnd.fields.at(-1)).toMatchObject({ tp: 0, fn: 3 });
    expect(report.coverage.authoritative).toBe(true);
    expect(report.coverage.inputDocuments).toBe(1);
  });

  it('reports a missing record for a successful manifest entry', async () => {
    const { recordsDir, labelsPath } = await setup({
      records: { [`${documentId}.json`]: goodRecord },
    });
    // The run wrote the record, then the file was deleted.
    await rm(join(recordsDir, `${documentId}.json`));

    const { run } = await evaluateRun({ recordsDir, labelsPath });

    expect(run.coverage.statusCounts.missing).toBe(1);
    expect(run.coverage.missingOutputs).toEqual([documentId]);
  });

  it('stops on records without a valid run report unless legacy is asked for', async () => {
    const { recordsDir, labelsPath } = await setup({
      records: { [`${documentId}.json`]: goodRecord },
      report: false,
    });

    await expect(evaluateRun({ recordsDir, labelsPath })).rejects.toThrow(/--legacy/);

    const { run, report } = await evaluateRun({ recordsDir, labelsPath, legacy: true });
    expect(run.coverage.authoritative).toBe(false);
    expect(report.mode.legacy).toBe(true);
    expect(report.endToEnd.authoritative).toBe(false);
    expect(report.run.runId).toBeNull();
  });

  it('marks an old run report unusable and needs legacy mode', async () => {
    const { recordsDir, labelsPath } = await setup({
      records: { [`${documentId}.json`]: goodRecord },
      report: {
        raw: {
          inputDir: 'data/raw',
          outputDir: 'out/records',
          documents: 1,
          records: 1,
          failed: 0,
          failures: [],
        },
      },
    });

    await expect(evaluateRun({ recordsDir, labelsPath })).rejects.toThrow(/legacy/);
    const { run } = await evaluateRun({ recordsDir, labelsPath, legacy: true });
    expect(run.coverage.manifestKnown).toBe(false);
    expect(run.coverage.authoritative).toBe(false);
  });

  it('stops when there is neither a valid report nor a record', async () => {
    const { recordsDir, labelsPath } = await setup({ records: {}, report: false });
    await expect(evaluateRun({ recordsDir, labelsPath, legacy: true })).rejects.toThrow(
      /No valid run report and no records/,
    );
  });

  it('stops when the labels file does not match its recorded hash', async () => {
    const { recordsDir, labelsPath } = await setup({
      records: { [`${documentId}.json`]: goodRecord },
      dataset: {
        source: 'theatticusproject/cuad',
        revision: 'abc123sha',
        files: [{ path: 'CUAD_v1/CUAD_v1.json', bytes: 10, sha256: '0'.repeat(64) }],
      },
    });

    await expect(evaluateRun({ recordsDir, labelsPath })).rejects.toThrow(/checksum mismatch/);
  });

  it('marks a changed record as mismatched and scores nothing from it', async () => {
    const { recordsDir, labelsPath } = await setup({
      records: { [`${documentId}.json`]: goodRecord },
    });
    await writeFile(
      join(recordsDir, `${documentId}.json`),
      JSON.stringify({ ...goodRecord, clauses: { parties: 'Someone Else' } }),
    );

    const { run } = await evaluateRun({ recordsDir, labelsPath });
    expect(run.coverage.statusCounts.mismatched).toBe(1);
    expect(run.fields).toEqual([]);
  });

  it('marks two records with one key unscorable and keeps both visible', async () => {
    const { recordsDir, labelsPath } = await setup({
      records: {
        [`${documentId}.json`]: goodRecord,
        'Acme Northwind MSA 2021.json': { ...goodRecord, documentId: 'Acme Northwind MSA 2021' },
      },
      report: { manifest: [documentId, 'Acme Northwind MSA 2021'] },
    });

    const { run, report } = await evaluateRun({ recordsDir, labelsPath });
    expect(run.coverage.duplicateRecordKeys).toHaveLength(1);
    expect(run.coverage.unscorable).toHaveLength(2);
    expect(run.fields).toEqual([]);
    expect(report.coverage.duplicateRecordKeyCount).toBe(1);
  });

  it('stops on a run report that is not JSON', async () => {
    const { recordsDir, labelsPath } = await setup({
      records: { [`${documentId}.json`]: goodRecord },
      report: false,
    });
    await writeFile(join(recordsDir, 'run-report.json'), 'not json');
    await expect(evaluateRun({ recordsDir, labelsPath })).rejects.toThrow(/run-report\.json/);
  });

  it('stops on a record file that is not JSON', async () => {
    const { recordsDir, labelsPath } = await setup({
      records: { 'bad.json': 'not json' },
      report: false,
    });
    await expect(evaluateRun({ recordsDir, labelsPath })).rejects.toThrow(/not valid JSON/);
  });
});

describe('run report validation', () => {
  it('accepts a self-consistent report and rejects a mismatched one', async () => {
    const { recordsDir } = await setup({ records: { [`${documentId}.json`]: goodRecord } });
    const raw = JSON.parse(await readFile(join(recordsDir, 'run-report.json'), 'utf8'));
    expect(validateRunReport(raw)).toEqual([]);

    const broken = { ...raw, manifest: [documentId, 'other'], documents: 2 };
    expect(validateRunReport(broken).join('\n')).toMatch(/statuses and manifest/);

    const noRunId = { ...raw, runId: '' };
    expect(validateRunReport(noRunId)).toContain('run report has no runId');
  });

  it('rejects a report whose outputs do not match its successes', async () => {
    const { recordsDir } = await setup({ records: { [`${documentId}.json`]: goodRecord } });
    const raw = JSON.parse(await readFile(join(recordsDir, 'run-report.json'), 'utf8'));
    const broken = { ...raw, outputs: [] };
    expect(validateRunReport(broken).join('\n')).toMatch(/outputs do not match/);
  });

  it('rejects a value that is not a run report', () => {
    expect(parseRunReport({})).toBeUndefined();
    expect(parseRunReport(null)).toBeUndefined();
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
    expect(JSON.parse(await readFile(path, 'utf8')).schemaVersion).toBe(2);
    expect(await readRecords(recordsDir)).toHaveLength(1);
    expect(path.endsWith(SCORE_REPORT_FILE)).toBe(true);
    expect(LOCAL_SCORE_REPORT_FILE).toBe('score-report.local.json');
  });
});
