import { copyFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { FakeExtractor } from '../src/extractor';
import { runPipeline } from '../src/runPipeline';
import type { RunManifestBinding, RunReport } from '../src/runPipeline';
import { compareManifestBinding, evaluateRun } from '../src/evaluateRun';
import { parseDatasetManifest, readDatasetManifestBytes } from '../src/cuadManifest';
import { sha256 } from '../src/provenance';

const fixturePdf = fileURLToPath(new URL('../data/fixtures/clean.pdf', import.meta.url));
const DOCUMENT_ID = 'contract-a';
const DATASET_PATH = 'CUAD_v1/full_contract_pdf/Part_I/Secret Contract.pdf';

const labelsBody = {
  version: 'CUAD_v1',
  data: [
    {
      title: 'Contract A',
      paragraphs: [
        {
          context: 'The contract text.',
          qas: [
            {
              question: 'Which parties are related to "Parties" in this contract?',
              answers: [{ text: 'Acme Corporation', answer_start: 0 }],
            },
          ],
        },
      ],
    },
  ],
};

interface Dataset {
  base: string;
  rawDir: string;
  recordsDir: string;
  labelsPath: string;
  datasetInfoPath: string;
  manifestPath: string;
  manifestBytes: Buffer;
  pdf: Buffer;
}

/** A dataset folder, a run over it, and the files a scoring command needs. */
async function makeRun(): Promise<Dataset> {
  const base = await mkdtemp(join(tmpdir(), 'clause-forge-binding-'));
  const rawDir = join(base, 'raw');
  const labelsDir = join(base, 'labels');
  const recordsDir = join(base, 'records');
  await mkdir(rawDir, { recursive: true });
  await mkdir(labelsDir, { recursive: true });
  await mkdir(recordsDir, { recursive: true });

  const pdf = await readFile(fixturePdf);
  await copyFile(fixturePdf, join(rawDir, `${DOCUMENT_ID}.pdf`));

  const labelsPath = join(labelsDir, 'CUAD_v1.json');
  await writeFile(labelsPath, JSON.stringify(labelsBody, null, 2));

  const manifestPath = join(base, 'manifest.json');
  const manifestBody = {
    schemaVersion: 1,
    source: 'theatticusproject/cuad',
    revision: 'rev-1',
    count: 1,
    labels: { path: 'CUAD_v1/CUAD_v1.json', sha256: sha256(Buffer.from(JSON.stringify(labelsBody, null, 2))) },
    documents: [
      { path: DATASET_PATH, file: `${DOCUMENT_ID}.pdf`, bytes: pdf.length, sha256: sha256(pdf) },
    ],
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifestBody, null, 2));
  await writeFile(manifestPath, manifestBytes);

  const datasetInfoPath = join(labelsDir, 'dataset.json');
  await writeFile(
    datasetInfoPath,
    JSON.stringify(
      {
        source: 'theatticusproject/cuad',
        revision: 'rev-1',
        downloadedAt: '2026-12-11T00:00:00.000Z',
        files: [
          {
            path: 'CUAD_v1/CUAD_v1.json',
            bytes: Buffer.byteLength(JSON.stringify(labelsBody, null, 2)),
            sha256: sha256(Buffer.from(JSON.stringify(labelsBody, null, 2))),
          },
          { path: DATASET_PATH, bytes: pdf.length, sha256: sha256(pdf) },
        ],
      },
      null,
      2,
    ),
  );

  const binding: RunManifestBinding = {
    sha256: sha256(manifestBytes),
    source: 'theatticusproject/cuad',
    revision: 'rev-1',
    labelsSha256: manifestBody.labels.sha256,
    documents: [
      {
        datasetPath: DATASET_PATH,
        file: `${DOCUMENT_ID}.pdf`,
        bytes: pdf.length,
        sha256: sha256(pdf),
        digestCheck: 'matched-recorded-metadata',
      },
    ],
  };

  await runPipeline({
    inputDir: rawDir,
    outputDir: recordsDir,
    extractor: new FakeExtractor({ [DOCUMENT_ID]: ['{"parties": "Acme Corporation"}'] }),
    inputs: [`${DOCUMENT_ID}.pdf`],
    manifest: binding,
    manifestSource: manifestPath,
  });

  return { base, rawDir, recordsDir, labelsPath, datasetInfoPath, manifestPath, manifestBytes, pdf };
}

async function readReport(dir: string): Promise<RunReport> {
  return JSON.parse(await readFile(join(dir, 'run-report.json'), 'utf8')) as RunReport;
}

describe('manifest and input binding', () => {
  it('scores a manifest-mode run with the same manifest and validates provenance', async () => {
    const run = await makeRun();

    const { report } = await evaluateRun({
      recordsDir: run.recordsDir,
      labelsPath: run.labelsPath,
      manifestPath: run.manifestPath,
      rawDir: run.rawDir,
      datasetInfoPath: run.datasetInfoPath,
    });

    expect(report.mode.authoritative).toBe(true);
    expect(report.mode.inputMode).toBe('manifest');
    expect(report.provenance.valid).toBe(true);
    expect(report.provenance.manifestReverified).toBe(true);
    expect(report.provenance.problems).toEqual([]);
    expect(report.dataset.manifest?.sha256).toBe(sha256(run.manifestBytes));
    expect(report.metrics.available).toBe(true);
    expect(report.coverage.statusCounts).toMatchObject({ scored: 1, failed: 0, rejected: 0 });
    expect(report.run.manifestOpaque).toHaveLength(1);
  });

  it('keeps absolute manifest paths, local file names and dataset paths out of the shareable report', async () => {
    const run = await makeRun();
    const { report, local } = await evaluateRun({
      recordsDir: run.recordsDir,
      labelsPath: run.labelsPath,
      manifestPath: run.manifestPath,
      rawDir: run.rawDir,
      datasetInfoPath: run.datasetInfoPath,
    });

    const shareable = JSON.stringify(report);
    expect(shareable).not.toContain(run.manifestPath);
    expect(shareable).not.toContain(run.base);
    expect(shareable).not.toContain(run.rawDir);
    expect(shareable).not.toContain(DOCUMENT_ID);
    expect(shareable).not.toContain('Secret Contract');
    expect(shareable).not.toContain('CUAD_v1/full_contract_pdf');
    expect(shareable).not.toContain('contract-a.pdf');

    // The local report keeps the details a person needs to debug.
    expect(local.manifestPath).toBe(run.manifestPath);
    expect(local.inputs[0]).toMatchObject({ file: `${DOCUMENT_ID}.pdf`, datasetPath: DATASET_PATH });
  });

  it('uses the run report when the original manifest bytes are not supplied', async () => {
    const run = await makeRun();
    const { report } = await evaluateRun({
      recordsDir: run.recordsDir,
      labelsPath: run.labelsPath,
      rawDir: run.rawDir,
      datasetInfoPath: run.datasetInfoPath,
    });

    expect(report.mode.authoritative).toBe(true);
    expect(report.provenance.manifestReverified).toBe(false);
    expect(report.provenance.notes.join('\n')).toMatch(/not independently re-verified/);
  });

  it('detects a changed manifest with the same document ids', async () => {
    const run = await makeRun();
    const changed = run.manifestBytes.toString('utf8').replace('"count": 1', '"count":  1');
    await writeFile(run.manifestPath, changed);

    await expect(
      evaluateRun({
        recordsDir: run.recordsDir,
        labelsPath: run.labelsPath,
        manifestPath: run.manifestPath,
        rawDir: run.rawDir,
        datasetInfoPath: run.datasetInfoPath,
      }),
    ).rejects.toThrow(/not the manifest this run used|provenance does not match/);
  });

  it('detects a different manifest with a different selection', async () => {
    const run = await makeRun();
    const supplied = await readDatasetManifestBytes(run.manifestPath);
    const report = await readReport(run.recordsDir);
    const other = parseDatasetManifest({
      ...supplied!.manifest,
      documents: [
        {
          path: 'CUAD_v1/full_contract_pdf/Part_I/Other.pdf',
          file: 'other.pdf',
          bytes: 10,
          sha256: 'd'.repeat(64),
        },
      ],
    })!;
    const problems = compareManifestBinding({
      manifest: other,
      reported: report,
      datasetInfo: undefined,
    });
    expect(problems.join('\n')).toMatch(/selects a document the run did not record|different number/);
  });

  it('detects a revision mismatch between the manifest and the run report', async () => {
    const run = await makeRun();
    const supplied = await readDatasetManifestBytes(run.manifestPath);
    const report = await readReport(run.recordsDir);
    const problems = compareManifestBinding({
      manifest: { ...supplied!.manifest, revision: 'rev-2' },
      reported: report,
      datasetInfo: undefined,
    });
    expect(problems.join('\n')).toMatch(/revision does not match the run report/);
  });

  it('detects input bytes that changed after the run', async () => {
    const run = await makeRun();
    const changed = Buffer.from(run.pdf);
    const last = changed.length - 1;
    changed[last] = changed[last]! ^ 0xff;
    await writeFile(join(run.rawDir, `${DOCUMENT_ID}.pdf`), changed);

    await expect(
      evaluateRun({
        recordsDir: run.recordsDir,
        labelsPath: run.labelsPath,
        manifestPath: run.manifestPath,
        rawDir: run.rawDir,
        datasetInfoPath: run.datasetInfoPath,
      }),
    ).rejects.toThrow(/local bytes changed after the run/);
  });

  it('does not let directory mode be scored with a dataset manifest', async () => {
    const base = await mkdtemp(join(tmpdir(), 'clause-forge-directory-'));
    const rawDir = join(base, 'raw');
    const recordsDir = join(base, 'records');
    await mkdir(rawDir, { recursive: true });
    await copyFile(fixturePdf, join(rawDir, `${DOCUMENT_ID}.pdf`));
    await runPipeline({
      inputDir: rawDir,
      outputDir: recordsDir,
      extractor: new FakeExtractor({ [DOCUMENT_ID]: ['{"parties": "Acme Corporation"}'] }),
    });
    const labelsPath = join(base, 'CUAD_v1.json');
    await writeFile(labelsPath, JSON.stringify(labelsBody, null, 2));
    const manifestPath = join(base, 'manifest.json');
    await writeFile(
      manifestPath,
      JSON.stringify({ schemaVersion: 1, source: 'x', revision: 'rev-1', count: 0, documents: [] }),
    );

    const report = await readReport(recordsDir);
    expect(report.inputMode).toBe('directory');

    await expect(
      evaluateRun({ recordsDir, labelsPath, manifestPath, rawDir }),
    ).rejects.toThrow(/directory mode/);
  });

  it('detects a run id that contradicts its documented inputs', async () => {
    const run = await makeRun();
    const report = await readReport(run.recordsDir);
    await writeFile(
      join(run.recordsDir, 'run-report.json'),
      JSON.stringify({ ...report, runId: 'e'.repeat(64) }, null, 2),
    );

    await expect(
      evaluateRun({ recordsDir: run.recordsDir, labelsPath: run.labelsPath }),
    ).rejects.toThrow(/--legacy/);
  });

  it('records a directory-mode input identity without claiming a manifest', async () => {
    const base = await mkdtemp(join(tmpdir(), 'clause-forge-directory-id-'));
    const rawDir = join(base, 'raw');
    const recordsDir = join(base, 'records');
    await mkdir(rawDir, { recursive: true });
    await copyFile(fixturePdf, join(rawDir, `${DOCUMENT_ID}.pdf`));

    await runPipeline({
      inputDir: rawDir,
      outputDir: recordsDir,
      extractor: new FakeExtractor({ [DOCUMENT_ID]: ['{"parties": "Acme Corporation"}'] }),
    });

    const report = await readReport(recordsDir);
    expect(report.inputMode).toBe('directory');
    expect(report.manifestSha256).toBe('');
    expect(report.dataset).toBeUndefined();
    expect(report.inputs[0]).toMatchObject({
      documentId: DOCUMENT_ID,
      file: `${DOCUMENT_ID}.pdf`,
      digestCheck: 'not-compared',
    });
    expect(report.inputs[0]!.sha256).toMatch(/^[0-9a-f]{64}$/);
  });
});
