/**
 * Download CUAD once into data/raw (PDFs) and data/labels (labels).
 * Run: node scripts/fetch-cuad.mjs [count]
 * Deterministic: takes the first N contract names in sorted order.
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const DATASET = 'theatticusproject/cuad';
const API = `https://huggingface.co/api/datasets/${DATASET}/tree/main`;
const RESOLVE = `https://huggingface.co/datasets/${DATASET}/resolve/main`;
const COUNT = Number(process.argv[2] ?? 50);

async function listFolder(path) {
  const names = [];
  let url = `${API}/${encodeURI(path)}?recursive=true&limit=1000`;
  while (url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`list ${path}: ${res.status} ${res.statusText}`);
    const items = await res.json();
    for (const item of items) if (item.type === 'file') names.push(item.path);
    const link = res.headers.get('link');
    const next = link?.match(/<([^>]+)>;\s*rel="next"/);
    url = next ? next[1] : undefined;
  }
  return names;
}

async function download(path, destination) {
  if (existsSync(destination)) return 'skip';
  const res = await fetch(`${RESOLVE}/${encodeURI(path)}`);
  if (!res.ok) throw new Error(`get ${path}: ${res.status} ${res.statusText}`);
  await writeFile(destination, Buffer.from(await res.arrayBuffer()));
  return 'ok';
}

await mkdir('data/raw', { recursive: true });
await mkdir('data/labels', { recursive: true });

const labels = 'data/labels/CUAD_v1.json';
if (await download('CUAD_v1/CUAD_v1.json', labels) === 'ok') console.log('labels: CUAD_v1.json');

const all = (await listFolder('CUAD_v1/full_contract_pdf')).sort();
if (all.length === 0) throw new Error('no PDFs listed');
const chosen = all.slice(0, COUNT);
console.log(`${all.length} PDFs online, taking ${chosen.length}`);

let done = 0;
const queue = [...chosen];
const workers = Array.from({ length: 6 }, async () => {
  for (;;) {
    const path = queue.shift();
    if (!path) return;
    const name = path.split('/').pop();
    await download(path, join('data/raw', name));
    done += 1;
    if (done % 10 === 0) console.log(`${done}/${chosen.length}`);
  }
});
await Promise.all(workers);
console.log(`done: ${done} PDFs in data/raw`);
