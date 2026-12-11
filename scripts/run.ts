/**
 * Read a folder of PDFs and write one JSON record per document.
 *
 *   GEMINI_API_KEY=... npm run pipeline -- data/raw out/records
 *
 * A document that fails is reported and skipped. The rest still get records.
 */
import { createTesseractOcr } from '../src/pdfToPages';
import { GeminiExtractor, PROMPT_HASH } from '../src/geminiExtractor';
import { runPipeline } from '../src/runPipeline';

const apiKey = process.env.GEMINI_API_KEY;
if (!apiKey) {
  console.error('Set GEMINI_API_KEY first. Nothing is sent without it.');
  process.exit(1);
}

const inputDir = process.argv[2] ?? 'data/raw';
const outputDir = process.argv[3] ?? 'out/records';
const model = process.env.GEMINI_MODEL ?? 'gemini-3.8-flash';

const extractor = new GeminiExtractor({ apiKey, model, timeoutMs: 120_000 });
const ocr = createTesseractOcr();

console.log(`${model}: ${inputDir} -> ${outputDir}`);
const { records, failures } = await runPipeline({
  inputDir,
  outputDir,
  extractor,
  ocr,
  timeoutMs: 120_000,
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
