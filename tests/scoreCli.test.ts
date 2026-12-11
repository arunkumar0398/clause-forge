import { execFile } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { LOCAL_SCORE_REPORT_FILE, SCORE_REPORT_FILE } from '../src/evaluateRun';
import { writeRunReportFor } from './runReportFixture';

const run = promisify(execFile);
const root = fileURLToPath(new URL('..', import.meta.url));
const labelsPath = fileURLToPath(new URL('./fixtures/cuad-sample.json', import.meta.url));
const tsx = join(root, 'node_modules', '.bin', 'tsx');

const documentId = 'Acme_Northwind_MSA_2021';

async function scoreCommand(recordsDir: string): Promise<{ code: number; out: string; err: string }> {
  try {
    const { stdout, stderr } = await run(tsx, ['scripts/score.ts', recordsDir, labelsPath], {
      cwd: root,
      encoding: 'utf8',
    });
    return { code: 0, out: stdout, err: stderr };
  } catch (error) {
    const failed = error as { code?: number; stdout?: string; stderr?: string };
    return { code: failed.code ?? 1, out: failed.stdout ?? '', err: failed.stderr ?? '' };
  }
}

describe('score command', () => {
  it('writes both reports for an all-failure run with a valid run report', async () => {
    const recordsDir = await mkdtemp(join(tmpdir(), 'clause-forge-cli-'));
    await writeRunReportFor(recordsDir, {
      manifest: [documentId],
      failed: [documentId],
    });

    const result = await scoreCommand(recordsDir);
    expect(result.err).toBe('');
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/shareable report:/);
    expect(result.out).toMatch(/local diagnostic report/);
    expect(result.out).toMatch(/failed:\s+1/);

    const report = JSON.parse(await readFile(join(recordsDir, SCORE_REPORT_FILE), 'utf8'));
    expect(report.schemaVersion).toBe(3);
    expect(report.mode.authoritative).toBe(true);
    expect(report.metrics.available).toBe(true);
    expect(report.coverage.statusCounts).toMatchObject({ failed: 1, scored: 0 });
    expect(report.coverage.inputDocuments).toBe(1);
    expect(report.endToEnd.authoritative).toBe(true);
    // Parties (2) and Governing Law (1) gold spans are false negatives.
    expect(report.endToEnd.fields.at(-1)).toMatchObject({ tp: 0, fp: 0, fn: 3 });

    const local = JSON.parse(await readFile(join(recordsDir, LOCAL_SCORE_REPORT_FILE), 'utf8'));
    expect(local.failures[0].documentId).toBe(documentId);
  });

  it('stops with a clear error when there are no records and no valid report', async () => {
    const recordsDir = await mkdtemp(join(tmpdir(), 'clause-forge-cli-empty-'));
    const result = await scoreCommand(recordsDir);

    expect(result.code).not.toBe(0);
    expect(result.err).toMatch(/No valid run report and no records/);
  });

  it('keeps coverage and status counts but marks metrics unavailable without labels', async () => {
    const recordsDir = await mkdtemp(join(tmpdir(), 'clause-forge-cli-no-gold-'));
    await writeRunReportFor(recordsDir, {
      manifest: [documentId],
      failed: [documentId],
    });
    const missingLabels = join(recordsDir, 'no-such-labels.json');

    const result = await run(tsx, ['scripts/score.ts', recordsDir, missingLabels], {
      cwd: root,
      encoding: 'utf8',
    }).catch((error: { stdout?: string }) => ({ stdout: error.stdout ?? '' }));

    expect(result.stdout).toMatch(/metrics: UNAVAILABLE/);
    const report = JSON.parse(await readFile(join(recordsDir, SCORE_REPORT_FILE), 'utf8'));
    expect(report.metrics.available).toBe(false);
    expect(report.metrics.goldAnnotations).toBe('missing');
    expect(report.coverage.authoritative).toBe(true);
    expect(report.coverage.goldKnown).toBe(false);
    expect(report.coverage.statusCounts.failed).toBe(1);
    expect(report.fields).toEqual([]);
    expect(report.endToEnd.fields).toEqual([]);
  });

  it('requires --legacy when records exist without a valid report', async () => {
    const recordsDir = await mkdtemp(join(tmpdir(), 'clause-forge-cli-legacy-'));
    await writeFile(
      join(recordsDir, `${documentId}.json`),
      JSON.stringify({ documentId, sourcePath: '', clauses: { parties: 'Acme Corporation' }, warnings: [] }),
    );

    const result = await scoreCommand(recordsDir);
    expect(result.code).not.toBe(0);
    expect(result.err).toMatch(/--legacy/);
  });
});
