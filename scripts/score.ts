/**
 * Score the JSON records against the CUAD labels and write a report.
 *
 *   npm run score -- out/records data/labels/CUAD_v1.json
 *
 * Prints one line per field, the coverage of the run, and the fields that CUAD
 * does not benchmark. Writes score-report.json next to the records.
 */
import { execFileSync } from 'node:child_process';
import { evaluateRun, recordFileNames, writeScoreReport } from '../src/evaluateRun';
import {
  formatCoverage,
  formatNotBenchmarked,
  formatRunScore,
  formatUnsupportedCategories,
} from '../src/scoreRun';
import { OVERLAP_THRESHOLD } from '../src/score';

const recordsDir = process.argv[2] ?? 'out/records';
const labelsPath = process.argv[3] ?? 'data/labels/CUAD_v1.json';

if ((await recordFileNames(recordsDir)).length === 0) {
  console.error(`No JSON records in ${recordsDir}. Run the pipeline first.`);
  process.exit(1);
}

function repositoryRevision(): string {
  if (process.env.GITHUB_SHA) return process.env.GITHUB_SHA.slice(0, 7);
  try {
    return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

const { run, report, text } = await evaluateRun({
  recordsDir,
  labelsPath,
  repository: repositoryRevision(),
});

console.log(formatRunScore(run));
console.log('');
console.log(text);
console.log('');
console.log(`overlap metric, reported apart from exact matches: token Dice >= ${OVERLAP_THRESHOLD}`);
console.log(formatUnsupportedCategories(run));
console.log(formatNotBenchmarked(run));
console.log('');
console.log(formatCoverage(run));

if (report.failures.length > 0) {
  console.log('');
  console.log('failed documents:');
  for (const failure of report.failures) {
    console.log(`  ${failure.documentId}: ${failure.error}${failure.message ? ` - ${failure.message}` : ''}`);
  }
}

const path = await writeScoreReport(recordsDir, report);
console.log('');
console.log(`report: ${path}`);
