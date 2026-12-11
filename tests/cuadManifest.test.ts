import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  parseDatasetManifest,
  readDatasetManifestBytes,
  selectDatasetInputs,
} from '../src/cuadManifest';
import type { DatasetInfo } from '../src/provenance';
import { sha256 } from '../src/provenance';

const REVISION = 'rev-cuad-1';
const LABELS_PATH = 'CUAD_v1/CUAD_v1.json';
const labelsBytes = Buffer.from('{"version":"CUAD_v1","data":[]}');

const pdfA = Buffer.from('%PDF-1.4 contract a');
const pdfB = Buffer.from('%PDF-1.4 contract b');

function datasetInfo(overrides: Partial<DatasetInfo> = {}): DatasetInfo {
  return {
    source: 'theatticusproject/cuad',
    revision: REVISION,
    downloadedAt: '2026-12-11T00:00:00.000Z',
    files: [
      { path: LABELS_PATH, bytes: labelsBytes.length, sha256: sha256(labelsBytes) },
      {
        path: 'CUAD_v1/full_contract_pdf/Part_I/a.pdf',
        bytes: pdfA.length,
        sha256: sha256(pdfA),
      },
      {
        path: 'CUAD_v1/full_contract_pdf/Part_I/b.pdf',
        bytes: pdfB.length,
        sha256: sha256(pdfB),
      },
    ],
    ...overrides,
  };
}

function manifestBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    source: 'theatticusproject/cuad',
    revision: REVISION,
    count: 2,
    labels: { path: LABELS_PATH, sha256: sha256(labelsBytes) },
    documents: [
      {
        path: 'CUAD_v1/full_contract_pdf/Part_I/a.pdf',
        file: 'a.pdf',
        bytes: pdfA.length,
        sha256: sha256(pdfA),
      },
      {
        path: 'CUAD_v1/full_contract_pdf/Part_I/b.pdf',
        file: 'b.pdf',
        bytes: pdfB.length,
        sha256: sha256(pdfB),
      },
    ],
    ...overrides,
  };
}

async function setup(options: {
  manifest?: Record<string, unknown>;
  info?: DatasetInfo;
  bBytes?: Buffer;
  withOld?: boolean;
}) {
  const base = await mkdtemp(join(tmpdir(), 'clause-forge-manifest-'));
  const rawDir = join(base, 'raw');
  await mkdir(rawDir, { recursive: true });
  await writeFile(join(rawDir, 'a.pdf'), pdfA);
  await writeFile(join(rawDir, 'b.pdf'), options.bBytes ?? pdfB);
  if (options.withOld) await writeFile(join(rawDir, 'old.pdf'), Buffer.from('%PDF-1.4 old'));
  await writeFile(join(base, 'CUAD_v1.json'), labelsBytes);

  const manifestPath = join(base, 'manifest.json');
  await writeFile(manifestPath, JSON.stringify(options.manifest ?? manifestBody()));

  const rawFiles = ['a.pdf', 'b.pdf', ...(options.withOld ? ['old.pdf'] : [])];
  const bytes = await readFile(manifestPath);
  const manifest = parseDatasetManifest(JSON.parse(bytes.toString('utf8')));
  if (!manifest) throw new Error('test manifest is not valid');
  return selectDatasetInputs({
    manifest,
    rawDir,
    rawFiles,
    datasetInfo: options.info ?? datasetInfo(),
    labelsPath: join(base, 'CUAD_v1.json'),
    manifestSha256: sha256(bytes),
  });
}

describe('selectDatasetInputs', () => {
  it('selects only manifest files and reports local leftovers', async () => {
    const result = await setup({ withOld: true });
    expect(result.problems).toEqual([]);
    expect(result.inputs).toEqual(['a.pdf', 'b.pdf']);
    expect(result.unlisted).toEqual(['old.pdf']);
    expect(result.revision).toBe(REVISION);
    expect(result.selected[0]).toMatchObject({
      check: 'verified-against-dataset-metadata',
      sha256: sha256(pdfA),
      // dataset.json records the hash but no upstream digest.
      digestCheck: 'matched-recorded-metadata',
    });
  });

  it('keeps a leftover file from an earlier count out of the run', async () => {
    const result = await setup({ withOld: true });
    expect(result.inputs).not.toContain('old.pdf');
  });

  it('stops when a local file changed at the recorded revision', async () => {
    const changed = Buffer.from(pdfB);
    changed[changed.length - 1] = 0x21;
    const result = await setup({ bBytes: changed });
    expect(result.inputs).toEqual([]);
    expect(result.problems.join('\n')).toMatch(/b\.pdf: local bytes do not match/);
  });

  it('stops when the manifest revision does not match dataset metadata', async () => {
    const result = await setup({
      manifest: manifestBody({ revision: 'rev-other' }),
    });
    expect(result.inputs).toEqual([]);
    expect(result.problems.join('\n')).toMatch(/does not match dataset revision/);
  });

  it('stops when the labels hash differs from dataset metadata', async () => {
    const info = datasetInfo();
    info.files = info.files.map((file) =>
      file.path === LABELS_PATH ? { ...file, sha256: 'f'.repeat(64) } : file,
    );
    const result = await setup({ info });
    expect(result.inputs).toEqual([]);
    expect(result.problems.join('\n')).toMatch(/labels hash/);
  });

  it('stops when the manifest file is not a dataset manifest', async () => {
    const base = await mkdtemp(join(tmpdir(), 'clause-forge-manifest-bad-'));
    const path = join(base, 'manifest.json');
    await writeFile(path, JSON.stringify({ hello: 'world' }));
    expect(await readDatasetManifestBytes(path)).toBeUndefined();
  });
});
