/**
 * Read a folder of PDFs and write one JSON record per document.
 *
 *   GEMINI_API_KEY=... npm run pipeline -- data/raw out/records
 *   GEMINI_API_KEY=... npm run pipeline -- data/raw out/records data/manifest.json
 *
 * With a dataset manifest, only the files that manifest selected enter the run,
 * and each one is checked against dataset metadata and its local bytes first.
 * Without one, every PDF in the folder is used (directory mode).
 *
 * A document that fails is reported and skipped. The rest still get records.
 */
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { createTesseractOcr } from '../src/pdfToPages';
import { GeminiExtractor, PROMPT_HASH } from '../src/geminiExtractor';
import { runPipeline } from '../src/runPipeline';
import { selectDatasetInputs } from '../src/cuadManifest';
import { readAndHash, readDatasetInfo } from '../src/provenance';

const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) {
  console.error('Set GEMINI_API_KEY first. Nothing is sent without it.');
  process.exit(1);
}

const inputDir = process.argv[2] ?? 'data/raw';
const outputDir = process.argv[3] ?? 'out/records';
const manifestPath = process.argv[4];
const labelsPath = process.argv[5] ?? 'data/labels/CUAD_v1.json';
const model = process.env.GEMINI_MODEL ?? 'gemini-3.8-flash';

let inputs: string[] | undefined;
let manifestSource: string | undefined;

if (manifestPath) {
  const manifestRead = await readAndHash(manifestPath);
  const datasetInfo = await readDatasetInfo(join('data', 'labels', 'dataset.json'));
  const rawFiles = await readdir(inputDir).catch(() => [] as string[]);
  const selected = await selectDatasetInputs({
    manifestPath,
    rawDir: inputDir,
    rawFiles,
    datasetInfo,
    labelsPath,
    manifestSha256: manifestRead.sha256,
  });

  console.log(
    `input mode: manifest ${manifestPath} at revision ${selected.revision ?? 'unknown'} ` +
      `(${selected.selected.length}/${selected.problems.length === 0 ? selected.selected.length : rawFiles.length} files selected)`,
  );
  if (selected.unlisted.length > 0) {
    console.log(`${selected.unlisted.length} local PDFs are not in the manifest and will not run`);
  }
  if (selected.problems.length > 0) {
    console.error('the dataset manifest does not match the data on disk:');
    for (const problem of selected.problems) console.error(`  ${problem}`);
    console.error('run npm run fetch:data again, or fix the manifest. Nothing was sent.');
    process.exit(1);
  }
  inputs = selected.inputs;
  manifestSource = manifestPath;
} else {
  console.log('input mode: directory (no dataset manifest supplied)');
}

const extractor = new GeminiExtractor({ apiKey, model, timeoutMs: 120_000 });
const ocr = createTesseractOcr();

console.log(`${model}: ${inputDir} -> ${outputDir}`);
const { records, failures } = await runPipeline({
  inputDir,
  outputDir,
  extractor,
  ocr,
  timeoutMs: 120_000,
  inputs,
  manifestSource,
  runInfo: {
    provider: 'gemini',
    model,
    promptHash: PROMPT_HASH,
    parameters: { temperature: 0, timeoutMs: 120_000, retries: 1 },
  },
});

console.log(`${records.length} records written, ${failures.length} failed`);
for (const failure of failures) {
  console.log(`${failure.documentId}: ${failure.error} - ${failure.message}`);
}

// A partial run still wrote its records, but the command should show the failure.
if (failures.length > 0) process.exitCode = 1;
