import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  REPORT_FILE,
  REPORT_SCHEMA_VERSION,
  computeInputSetSha256,
  computeRunId,
} from '../src/runPipeline';
import type {
  RunInputIdentity,
  RunManifestBinding,
  RunReport,
} from '../src/runPipeline';
import { sha256 } from '../src/provenance';

/**
 * Write a schema-3 run report that agrees with itself, for tests that need one
 * without running the pipeline. The run id and input-set hash use the same
 * functions as production, so a test can only break the report on purpose.
 */
export async function writeRunReportFor(
  dir: string,
  options: {
    manifest: string[];
    failed?: string[];
    rejected?: string[];
    inputs?: RunInputIdentity[];
    manifestBinding?: RunManifestBinding;
  },
): Promise<RunReport> {
  const failed = options.failed ?? [];
  const rejected = options.rejected ?? [];
  const statuses = options.manifest.map((id) => {
    if (rejected.includes(id)) {
      return { documentId: id, status: 'rejected' as const, reason: 'duplicate-id' };
    }
    if (failed.includes(id)) return { documentId: id, status: 'failed' as const };
    return { documentId: id, status: 'successful' as const };
  });

  const outputs = [];
  for (const status of statuses) {
    if (status.status !== 'successful') continue;
    const text = await readFile(join(dir, `${status.documentId}.json`), 'utf8');
    outputs.push({
      documentId: status.documentId,
      file: `${status.documentId}.json`,
      bytes: Buffer.byteLength(text),
      sha256: sha256(Buffer.from(text)),
    });
  }

  const binding = options.manifestBinding;
  const inputs: RunInputIdentity[] =
    options.inputs ??
    options.manifest.map((documentId) => {
      const doc = binding?.documents.find(
        (entry) => entry.file.replace(/\.pdf$/i, '') === documentId,
      );
      return doc
        ? {
            documentId,
            datasetPath: doc.datasetPath,
            file: doc.file,
            bytes: doc.bytes,
            sha256: doc.sha256,
            digestCheck: doc.digestCheck,
          }
        : { documentId, file: `${documentId}.pdf`, digestCheck: 'not-compared' as const };
    });

  const inputMode = binding ? 'manifest' : 'directory';
  const manifestSha256 = binding?.sha256 ?? '';

  const report: RunReport = {
    schemaVersion: REPORT_SCHEMA_VERSION,
    runId: computeRunId({
      schemaVersion: REPORT_SCHEMA_VERSION,
      inputMode,
      manifestSha256,
      source: binding?.source,
      revision: binding?.revision,
      inputs,
    }),
    startedAt: '2026-12-11T11:00:00.000Z',
    finishedAt: '2026-12-11T11:05:00.000Z',
    inputMode,
    manifestSource: binding ? 'data/manifest.json' : undefined,
    manifestSha256,
    dataset: binding
      ? { source: binding.source, revision: binding.revision, labelsSha256: binding.labelsSha256 }
      : undefined,
    inputSetSha256: computeInputSetSha256(inputs),
    inputs,
    inputDir: 'data/raw',
    outputDir: 'out/records',
    manifest: options.manifest,
    statuses,
    preflight: [],
    documents: options.manifest.length,
    records: outputs.length,
    failed: failed.length,
    rejected: rejected.length,
    failures: failed.map((id) => ({
      documentId: id,
      sourcePath: `data/raw/${id}.pdf`,
      error: 'Timeout',
      message: 'the model did not answer in time',
    })),
    outputs,
    runInfo: {
      provider: 'fake',
      model: 'fake-model',
      promptHash: 'abc123',
      parameters: { temperature: 0 },
    },
    promptIds: {
      [`doc-${sha256(Buffer.from(options.manifest[0] ?? 'x')).slice(0, 12)}`]:
        options.manifest[0] ?? 'x',
    },
  };
  await writeFile(join(dir, REPORT_FILE), JSON.stringify(report, null, 2));
  return report;
}
