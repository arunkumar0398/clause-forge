/**
 * Download CUAD into data/raw (PDFs) and data/labels (labels).
 *
 *   npx tsx scripts/fetch-cuad.ts [count]
 *   CUAD_REVISION=<sha> npx tsx scripts/fetch-cuad.ts 50
 *
 * The script pins one dataset commit, checks the listed size and every digest
 * the host gives, writes through a .part file, and records what it used in
 * data/labels/dataset.json and data/manifest.json. A later run can then name the
 * exact revision and files behind its score.
 *
 * A local file is reused only when its recorded revision is the requested one
 * and its bytes still match every digest in the record and the host listing.
 */
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { canReuse, checkBytes, reuseReason } from '../src/cuadFetch';
import type { ListedFile, RecordedDataset } from '../src/cuadFetch';
import { DATASET_MANIFEST_SCHEMA_VERSION } from '../src/cuadManifest';
import { sha256 } from '../src/provenance';
import type { DatasetFile } from '../src/provenance';

const DATASET = 'theatticusproject/cuad';
const API = `https://huggingface.co/api/datasets/${DATASET}`;
const TREE = `${API}/tree`;
const RESOLVE = `https://huggingface.co/datasets/${DATASET}/resolve`;
const INFO_FILE = 'data/labels/dataset.json';
const MANIFEST_FILE = 'data/manifest.json';
const LABELS_PATH = 'CUAD_v1/CUAD_v1.json';
const LABELS_FILE = 'data/labels/CUAD_v1.json';
const RAW_DIR = 'data/raw';
const COUNT = Number(process.argv[2] ?? 50);

interface TreeItem {
  type?: string;
  path?: string;
  size?: number;
  oid?: string;
  lfs?: { oid?: string; sha256?: string };
}

async function resolveRevision(): Promise<string> {
  if (process.env.CUAD_REVISION) return process.env.CUAD_REVISION;
  const res = await fetch(API);
  if (!res.ok) throw new Error(`cannot read dataset: ${res.status} ${res.statusText}`);
  const body = (await res.json()) as { sha?: string };
  if (!body.sha) throw new Error('dataset has no commit sha; set CUAD_REVISION');
  return body.sha;
}

async function listFolder(revision: string, path: string): Promise<ListedFile[]> {
  const items: ListedFile[] = [];
  let url: string | undefined = `${TREE}/${encodeURI(path)}?recursive=true&limit=1000&revision=${revision}`;
  while (url) {
    const res: Response = await fetch(url);
    if (!res.ok) throw new Error(`list ${path}: ${res.status} ${res.statusText}`);
    const body = (await res.json()) as TreeItem[];
    for (const item of body) {
      if (item.type !== 'file' || !item.path || typeof item.size !== 'number') continue;
      items.push({
        path: item.path,
        size: item.size,
        oid: item.oid,
        lfsSha256: item.lfs?.sha256,
      });
    }
    const next = res.headers.get('link')?.match(/<([^>]+)>;\s*rel="next"/);
    url = next?.[1];
  }
  return items;
}

async function readRecorded(): Promise<RecordedDataset> {
  try {
    const info = JSON.parse(await readFile(INFO_FILE, 'utf8')) as {
      revision?: string;
      files?: Array<{ path: string; bytes: number; sha256: string }>;
    };
    const files = new Map<string, { path: string; bytes: number; sha256: string }>();
    for (const file of info.files ?? []) files.set(file.path, file);
    return { revision: info.revision, files };
  } catch {
    return { files: new Map() };
  }
}

function destinationFor(path: string): string {
  return path === LABELS_PATH ? LABELS_FILE : join(RAW_DIR, path.split('/').pop() ?? path);
}

async function download(
  revision: string,
  item: ListedFile,
  recorded: RecordedDataset,
): Promise<{ status: 'skip' | 'ok'; file: DatasetFile }> {
  const destination = destinationFor(item.path);
  const onDisk = await readFile(destination).catch(() => undefined);

  if (canReuse(recorded.files.get(item.path), recorded.revision, revision, item, onDisk)) {
    const check = checkBytes(onDisk!, item);
    return {
      status: 'skip',
      file: { path: item.path, bytes: item.size, sha256: check.sha256, upstream: check.upstream },
    };
  }

  if (onDisk) {
    console.log(
      `${item.path.split('/').pop()}: downloading again (${reuseReason(recorded.files.get(item.path), recorded.revision, revision)})`,
    );
  }

  const res = await fetch(`${RESOLVE}/${revision}/${encodeURI(item.path)}`);
  if (!res.ok) throw new Error(`get ${item.path}: ${res.status} ${res.statusText}`);
  const bytes = Buffer.from(await res.arrayBuffer());

  if (bytes.length !== item.size) {
    throw new Error(`size mismatch for ${item.path}: got ${bytes.length}, listed ${item.size}`);
  }
  const check = checkBytes(bytes, item);
  if (!check.verified && (item.oid || item.lfsSha256)) {
    throw new Error(`digest mismatch for ${item.path}; the host file may have changed`);
  }
  if (item.path === LABELS_PATH) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(bytes.toString('utf8'));
    } catch {
      throw new Error('labels file is not JSON');
    }
    if (!Array.isArray((parsed as { data?: unknown }).data)) {
      throw new Error('labels file has no data[]');
    }
  }

  // Write beside the target first, so an interrupted run leaves no half file.
  const part = `${destination}.part`;
  await writeFile(part, bytes);
  await rename(part, destination);

  return {
    status: 'ok',
    file: { path: item.path, bytes: bytes.length, sha256: check.sha256, upstream: check.upstream },
  };
}

await mkdir(RAW_DIR, { recursive: true });
await mkdir('data/labels', { recursive: true });

const revision = await resolveRevision();
const recorded = await readRecorded();
const files = new Map<string, DatasetFile>();

const listed = new Map<string, ListedFile>();
const labelsItem = (await listFolder(revision, LABELS_PATH)).find(
  (item) => item.path === LABELS_PATH,
);
if (!labelsItem) throw new Error(`cannot find ${LABELS_PATH}`);
listed.set(LABELS_PATH, labelsItem);

const all = (await listFolder(revision, 'CUAD_v1/full_contract_pdf')).sort((a, b) =>
  a.path < b.path ? -1 : 1,
);
if (all.length === 0) throw new Error('no PDFs listed');
const chosen = all.slice(0, COUNT);
for (const item of chosen) listed.set(item.path, item);
console.log(`${all.length} PDFs at revision ${revision}, taking ${chosen.length}`);

let done = 0;
const queue = [LABELS_PATH, ...chosen.map((item) => item.path)];
const workers = Array.from({ length: 6 }, async () => {
  for (;;) {
    const path = queue.shift();
    if (!path) return;
    const item = listed.get(path)!;
    const result = await download(revision, item, recorded);
    files.set(path, result.file);
    done += 1;
    if (result.status === 'ok' && path === LABELS_PATH) console.log('labels: CUAD_v1.json');
    if (done % 10 === 0) console.log(`${done}/${queue.length + done}`);
  }
});
await Promise.all(workers).catch(async (error: Error) => {
  await rm(`${LABELS_FILE}.part`, { force: true });
  throw error;
});

const sortedFiles = [...files.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
await writeFile(
  INFO_FILE,
  `${JSON.stringify(
    {
      source: DATASET,
      revision,
      downloadedAt: new Date().toISOString(),
      files: sortedFiles,
    },
    null,
    2,
  )}\n`,
);

const labels = files.get(LABELS_PATH)!;
const documents = chosen.map((item) => {
  const file = files.get(item.path)!;
  return {
    path: item.path,
    file: item.path.split('/').pop()!,
    bytes: file.bytes,
    sha256: file.sha256,
  };
});
await writeFile(
  MANIFEST_FILE,
  `${JSON.stringify(
    {
      schemaVersion: DATASET_MANIFEST_SCHEMA_VERSION,
      source: DATASET,
      revision,
      count: documents.length,
      labels: { path: LABELS_PATH, sha256: labels.sha256 },
      documents,
    },
    null,
    2,
  )}\n`,
);

const verified = sortedFiles.filter((file) => file.upstream?.verified).length;
console.log(
  `done: ${documents.length} PDFs in ${RAW_DIR}, ${sortedFiles.length} files recorded ` +
    `(${verified} checked against a host digest, ${sortedFiles.length - verified} identity hashes only)`,
);
