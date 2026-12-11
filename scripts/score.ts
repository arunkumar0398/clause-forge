/**
 * Score the JSON records against the CUAD labels and write a report.
 *
 *   npm run score -- out/records data/labels/CUAD_v1.json
 *   npm run score -- out/records data/labels/CUAD_v1.json --manifest data/manifest.json
 *   npm run score -- out/records data/labels/CUAD_v1.json --legacy
 *
 * The run report next to the records decides which inputs belong to the run,
 * which failed and which records the run actually wrote. A valid report with no
 * records still produces both reports: an all-failure run has coverage, status
 * counts and end-to-end false negatives. Without a usable run report the command
 * stops, unless --legacy says these records are exploratory input; a legacy
 * result is never presented as authoritative. When the gold annotations cannot
 * be read, coverage is still written and the metrics are marked unavailable.
 */
import { execFileSync } from 'node:child_process';
import {
  evaluateRun,
  writeLocalScoreReport,
  writeScoreReport,
} from '../src/evaluateRun';
import {
  formatCoverage,
  formatNotBenchmarked,
  formatRunScore,
  formatStatusDefinitions,
  formatUnsupportedCategories,
} from '../src/scoreRun';
import { METRIC_REASON, METRIC_STATUS, OVERLAP_THRESHOLD } from '../src/score';

const args = process.argv.slice(2);
const flags = new Set<string>();
const positional: string[] = [];
let manifestPath: string | undefined;

for (let i = 0; i < args.length; i += 1) {
  const arg = args[i]!;
  if (arg === '--manifest') {
    manifestPath = args[i + 1];
    i += 1;
    continue;
  }
  if (arg.startsWith('--')) {
    flags.add(arg);
    continue;
  }
  positional.push(arg);
}

const recordsDir = positional[0] ?? 'out/records';
const labelsPath = positional[1] ?? 'data/labels/CUAD_v1.json';
const legacy = flags.has('--legacy');
const allowProvenanceMismatch = flags.has('--allow-provenance-mismatch');

function repositoryRevision(): string {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA.slice(0, 7);
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

let evaluation;
try {
  evaluation = await evaluateRun({
    recordsDir,
    labelsPath,
    repository: repositoryRevision(),
    legacy,
    allowProvenanceMismatch,
    manifestPath,
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

const { run, report, local, text } = evaluation;

if (!report.metrics.available) {
  console.log(`metrics: UNAVAILABLE (${report.metrics.reason ?? 'no usable gold annotations'})`);
  console.log('  run coverage and status counts below are still reported.');
  console.log('');
}

console.log(`metric status: ${METRIC_STATUS}`);
console.log(`  ${METRIC_REASON}`);
console.log('');
console.log(formatRunScore(run));
console.log('');
console.log(text);
console.log('');
console.log(`overlap metric, reported apart from exact matches: token Dice >= ${OVERLAP_THRESHOLD}`);
console.log(formatUnsupportedCategories(run));
console.log(formatNotBenchmarked(run));
console.log('');
console.log(formatStatusDefinitions());
console.log('');
console.log(formatCoverage(run));

if (report.provenance.problems.length > 0 || report.provenance.notes.length > 0) {
  console.log('');
  console.log(
    `provenance (${report.provenance.valid ? 'valid' : 'NOT valid'}, ` +
      `manifest bytes re-verified: ${report.provenance.manifestReverified ? 'yes' : 'no'}):`,
  );
  for (const problem of report.provenance.problems) console.log(`  problem: ${problem}`);
  for (const note of report.provenance.notes) console.log(`  note: ${note}`);
}

if (local.failures.length > 0) {
  console.log('');
  console.log('failed documents:');
  for (const failure of local.failures) {
    console.log(
      `  ${failure.documentId}: ${failure.error}${failure.message ? ` - ${failure.message}` : ''}`,
    );
  }
}

const shareable = await writeScoreReport(recordsDir, report);
const localPath = await writeLocalScoreReport(recordsDir, local);
console.log('');
console.log(`shareable report: ${shareable}`);
console.log(`local diagnostic report (do not share): ${localPath}`);
