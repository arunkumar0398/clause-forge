import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  isSafeOutputFile,
  readRunReport,
  validateRunReport,
} from '../src/evaluateRun';
import type { RunReport } from '../src/runPipeline';
import { writeRunReportFor } from './runReportFixture';

const documentId = 'Acme_Northwind_MSA_2021';

async function reportFolder(): Promise<RunReport> {
  const dir = await mkdtemp(join(tmpdir(), 'clause-forge-validate-'));
  await writeFile(join(dir, `${documentId}.json`), '{"documentId":"Acme_Northwind_MSA_2021","clauses":{}}');
  return writeRunReportFor(dir, { manifest: [documentId] });
}

function clone(report: RunReport): RunReport {
  return JSON.parse(JSON.stringify(report)) as RunReport;
}

describe('run report validation', () => {
  it('accepts a self-consistent report', async () => {
    const report = await reportFolder();
    expect(validateRunReport(report)).toEqual([]);
  });

  it('rejects duplicate output ids and duplicate output file names', async () => {
    const report = await reportFolder();
    const repeatedId = clone(report);
    repeatedId.outputs.push({ ...repeatedId.outputs[0]!, file: 'other.json' });
    repeatedId.records = 1;
    expect(validateRunReport(repeatedId).join('\n')).toMatch(/outputs repeat a document id/);
  });

  it('rejects a duplicate output file name with two ids', async () => {
    const report = await reportFolder();
    const second = clone(report);
    second.outputs.push({ ...second.outputs[0]! });
    second.outputs[1]!.documentId = 'other';
    second.manifest.push('other');
    second.documents = 2;
    second.statuses.push({ documentId: 'other', status: 'successful' });
    second.inputs.push({ documentId: 'other', file: 'other.pdf', digestCheck: 'not-compared' });
    second.records = 2;
    second.inputSetSha256 = '';
    expect(validateRunReport(second).join('\n')).toMatch(/outputs repeat a file name/);
  });

  it('rejects an unknown status value', async () => {
    const report = await reportFolder();
    const bad = clone(report);
    (bad.statuses[0] as unknown as { status: string }).status = 'ok';
    expect(validateRunReport(bad).join('\n')).toMatch(/not in the status enum/);
  });

  it('rejects a status for an input that is not in the manifest', async () => {
    const report = await reportFolder();
    const bad = clone(report);
    bad.statuses.push({ documentId: 'ghost', status: 'failed' });
    bad.failed = 1;
    bad.failures.push({ documentId: 'ghost', sourcePath: '', error: 'X', message: '' });
    expect(validateRunReport(bad).join('\n')).toMatch(/not in the manifest/);
  });

  it('rejects a failure list that disagrees with the failed statuses', async () => {
    const report = await reportFolder();
    const bad = clone(report);
    bad.failures.push({ documentId: 'ghost', sourcePath: '', error: 'X', message: '' });
    expect(validateRunReport(bad).join('\n')).toMatch(/which is not failed/);
  });

  it('rejects an unsafe output path', async () => {
    const report = await reportFolder();
    const traversal = clone(report);
    traversal.outputs[0]!.file = '../outside.json';
    expect(validateRunReport(traversal).join('\n')).toMatch(/unsafe file name/);

    const absolute = clone(report);
    absolute.outputs[0]!.file = '/tmp/outside.json';
    expect(validateRunReport(absolute).join('\n')).toMatch(/unsafe file name/);

    expect(isSafeOutputFile('clean.json')).toBe(true);
    expect(isSafeOutputFile('nested/clean.json')).toBe(false);
    expect(isSafeOutputFile('C:\\records\\clean.json')).toBe(false);
    expect(isSafeOutputFile('..json')).toBe(false);
  });

  it('rejects missing or extra output entries', async () => {
    const report = await reportFolder();
    const missing = clone(report);
    missing.outputs = [];
    expect(validateRunReport(missing).join('\n')).toMatch(/outputs do not match/);

    const extra = clone(report);
    extra.outputs.push({ ...extra.outputs[0]!, file: 'extra.json' });
    expect(validateRunReport(extra).join('\n')).toMatch(/outputs do not match/);
  });

  it('rejects a run id that contradicts its documented inputs', async () => {
    const report = await reportFolder();
    const bad = clone(report);
    bad.runId = 'a'.repeat(64);
    expect(validateRunReport(bad).join('\n')).toMatch(/runId does not match/);
  });

  it('rejects an input-set hash that does not match the inputs', async () => {
    const report = await reportFolder();
    const bad = clone(report);
    bad.inputSetSha256 = 'b'.repeat(64);
    expect(validateRunReport(bad).join('\n')).toMatch(/input-set hash does not match/);
  });

  it('rejects a manifest hash or manifest binding that is missing in manifest mode', async () => {
    const report = await reportFolder();
    const bad = clone(report);
    bad.inputMode = 'manifest';
    expect(validateRunReport(bad).join('\n')).toMatch(/no exact-byte manifest hash/);
  });

  it('rejects a directory-mode report that claims a manifest hash', async () => {
    const report = await reportFolder();
    const bad = clone(report);
    bad.manifestSha256 = 'c'.repeat(64);
    expect(validateRunReport(bad).join('\n')).toMatch(/directory mode must not claim/);
  });

  it('rejects a report whose counts do not agree with its statuses', async () => {
    const report = await reportFolder();
    const bad = clone(report);
    bad.records = 0;
    expect(validateRunReport(bad).join('\n')).toMatch(/record count does not match/);

    const failed = clone(report);
    failed.failed = 1;
    expect(validateRunReport(failed).join('\n')).toMatch(/failed count does not match/);
  });

  it('reads a broken report and reports its problems', async () => {
    const report = await reportFolder();
    const dir = join(tmpdir(), `clause-forge-validate-read-${Date.now()}`);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'run-report.json'), JSON.stringify({ ...report, runId: 'nope' }));
    const read = await readRunReport(dir);
    expect(read.report).toBeDefined();
    expect(read.problems.join('\n')).toMatch(/runId/);
  });
});
