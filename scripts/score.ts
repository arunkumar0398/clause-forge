/**
 * Score the JSON records against the CUAD labels and print one line per clause
 * type, plus the ALL total.
 *
 *   npm run score -- out/records data/labels/CUAD_v1.json
 *
 * Needs the records from `npm run pipeline` and the labels from `npm run fetch:data`.
 */
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadLabels } from '../src/loadLabels';
import { formatRunScore, scoreRun } from '../src/scoreRun';
import { REPORT_FILE } from '../src/runPipeline';
import type { DocumentRecord } from '../src/types';

const recordsDir = process.argv[2] ?? 'out/records';
const labelsPath = process.argv[3] ?? 'data/labels/CUAD_v1.json';

const names = await readdir(recordsDir).catch(() => [] as string[]);
// The run report sits in the same folder but is not a record.
const recordFiles = names
  .filter((name) => name.endsWith('.json') && name !== REPORT_FILE)
  .sort();

const records: DocumentRecord[] = [];
for (const name of recordFiles) {
  records.push(JSON.parse(await readFile(join(recordsDir, name), 'utf8')) as DocumentRecord);
}

if (records.length === 0) {
  console.error(`No JSON records in ${recordsDir}. Run the pipeline first.`);
  process.exit(1);
}

const labels = await loadLabels(labelsPath);
const run = scoreRun(records, labels);

console.log(formatRunScore(run));
console.log('');
console.log(`${run.documents.length} records scored, ${run.unmatched.length} without a label`);
for (const documentId of run.unmatched) console.log(`  no label: ${documentId}`);
