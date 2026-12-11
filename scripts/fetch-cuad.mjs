/**
 * Download CUAD once into data/raw (PDFs) and data/labels (labels).
 *
 *   node scripts/fetch-cuad.mjs [count]
 *   CUAD_REVISION=<sha> node scripts/fetch-cuad.mjs 50
 *
 * The script pins one dataset commit, checks the size and sha256 of every file,
 * writes through a .part file, and records what it used in
 * data/labels/dataset.json and data/manifest.json. A run can then name the exact
 * revision and files behind its score.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const DATASET = 'theatticusproject/cuad';
const API = `https://huggingface.co/api/datasets/${DATASET}`;
const TREE = `${API}/tree`;
const RESOLVE = `https://huggingface.co/datasets/${DATASET}/resolve`;
const INFO_FILE = 'data/labels/dataset.json';
const MANIFEST_FILE = 'data/manifest.json';
const LABELS_PATH = 'CUAD_v1/CUAD_v1.json';
const LABELS_FILE = 'data/labels/CUAD_v1.json';
const COUNT = Number(process.argv[2] ?? 50);

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

async function resolveRevision() {
  if (process.env.CUAD_REVISION) return process.env.CUAD_REVISION;
  const res = await fetch(API);
  if (!res.ok) throw new Error(`cannot read dataset: ${res.status} ${res.statusText}`);
  const body = await res.json();
  if (!body.sha) throw new Error('dataset has no commit sha; set CUAD_REVISION');
  return body.sha;
}

async function listFolder(revision, path) {
  const items = [];
  let url = `${TREE}/${encodeURI(path)}?recursive=true&limit=1000&revision=${revision}`;
  while (url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`list ${path}: ${res.status} ${res.statusText}`);
    for (const item of await res.json()) {
      if (item.type === 'file') items.push({ path: item.path, size: item.size });
    }
    const next = res.headers.get('link')?.match(/<([^>]+)>;\s*rel="next"/);
    url = next ? next[1] : undefined;
  }
  return items;
}

async function readRecorded() {
  try {
    const info = JSON.parse(await readFile(INFO_FILE, 'utf8'));
    return { revision: info.revision, files: new Map(info.files.map((f) => [f.path, f])) };
  } catch {
    return { revision: undefined, files: new Map() };
  }
}

async function download(revision, item, recorded) {
  const destination = item.path === LABELS_PATH ? LABELS_FILE : join('data/raw', item.path.split('/').pop());

  if (recorded && recorded.size === item.size) {
    const onDisk = await readFile(destination).catch(() => undefined);
    if (onDisk && sha256(onDisk) === recorded.sha256) {
      return { status: 'skip', file: { path: item.path, bytes: recorded.size, sha256: recorded.sha256 } };
    }
  }

  const res = await fetch(`${RESOLVE}/${revision}/${encodeURI(item.path)}`);
  if (!res.ok) throw new Error(`get ${item.path}: ${res.status} ${res.statusText}`);
  const bytes = Buffer.from(await res.arrayBuffer());

  if (bytes.length !== item.size) {
    throw new Error(`size mismatch for ${item.path}: got ${bytes.length}, listed ${item.size}`);
  }
  if (item.path === LABELS_PATH) {
    let parsed;
    try {
      parsed = JSON.parse(bytes.toString('utf8'));
    } catch {
      throw new Error('labels file is not JSON');
    }
    if (!Array.isArray(parsed.data)) throw new Error('labels file has no data[]');
  }

  // Write beside the target first, so an interrupted run leaves no half file.
  const part = `${destination}.part`;
  await writeFile(part, bytes);
  await rename(part, destination);

  return { status: 'ok', file: { path: item.path, bytes: bytes.length, sha256: sha256(bytes) } };
}

await mkdir('data/raw', { recursive: true });
await mkdir('data/labels', { recursive: true });

const revision = await resolveRevision();
const recorded = await readRecorded();
const files = new Map();

const listed = new Map();
listed.set(LABELS_PATH, (await listFolder(revision, LABELS_PATH)).find((i) => i.path === LABELS_PATH));
if (!listed.get(LABELS_PATH)) throw new Error(`cannot find ${LABELS_PATH}`);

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
    const item = listed.get(path);
    const result = await download(revision, item, recorded.files.get(path));
    files.set(path, result.file);
    done += 1;
    if (result.status === 'ok' && path === LABELS_PATH) console.log('labels: CUAD_v1.json');
    if (done % 10 === 0) console.log(`${done}/${queue.length + done}`);
  }
});
await Promise.all(workers).catch(async (error) => {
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

const documents = chosen.map((item) => item.path.split('/').pop());
await writeFile(
  MANIFEST_FILE,
  `${JSON.stringify({ source: DATASET, revision, count: documents.length, documents }, null, 2)}\n`,
);

console.log(`done: ${documents.length} PDFs in data/raw, ${sortedFiles.length} files recorded`);
