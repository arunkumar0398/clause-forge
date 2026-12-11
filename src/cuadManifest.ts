import { readFile } from 'node:fs/promises';
import { readAndHash, sha256 } from './provenance';
import type { DatasetInfo } from './provenance';
import type { DigestCheckStatus } from './runPipeline';

/**
 * The list of CUAD files a download selected. A run may take inputs from this
 * list only, so a PDF left over from an earlier count or revision cannot slip
 * into the run.
 */
export interface DatasetManifestDocument {
  /** Path inside the dataset, e.g. CUAD_v1/full_contract_pdf/... .pdf */
  path: string;
  /** File name in the raw folder. */
  file: string;
  bytes: number;
  sha256: string;
}

export interface DatasetManifest {
  schemaVersion: number;
  source: string;
  revision: string;
  count: number;
  labels?: { path: string; sha256: string };
  documents: DatasetManifestDocument[];
}

export const DATASET_MANIFEST_SCHEMA_VERSION = 1;

export function parseDatasetManifest(raw: unknown): DatasetManifest | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const manifest = raw as Partial<DatasetManifest>;
  if (typeof manifest.source !== 'string' || typeof manifest.revision !== 'string') {
    return undefined;
  }
  if (!Array.isArray(manifest.documents)) return undefined;

  const documents: DatasetManifestDocument[] = [];
  for (const doc of manifest.documents) {
    if (!doc || typeof doc !== 'object') return undefined;
    const { path, file, bytes, sha256 } = doc as Partial<DatasetManifestDocument>;
    if (
      typeof path !== 'string' ||
      typeof file !== 'string' ||
      typeof bytes !== 'number' ||
      typeof sha256 !== 'string'
    ) {
      return undefined;
    }
    documents.push({ path, file, bytes, sha256 });
  }

  return {
    schemaVersion:
      typeof manifest.schemaVersion === 'number' ? manifest.schemaVersion : 0,
    source: manifest.source,
    revision: manifest.revision,
    count: typeof manifest.count === 'number' ? manifest.count : documents.length,
    labels:
      manifest.labels &&
      typeof manifest.labels === 'object' &&
      typeof manifest.labels.path === 'string' &&
      typeof manifest.labels.sha256 === 'string'
        ? { path: manifest.labels.path, sha256: manifest.labels.sha256 }
        : undefined,
    documents,
  };
}

export async function readDatasetManifest(path: string): Promise<DatasetManifest | undefined> {
  try {
    return parseDatasetManifest(JSON.parse(await readFile(path, 'utf8')));
  } catch {
    return undefined;
  }
}

/**
 * Read a manifest file once. The same bytes are hashed and parsed, so the hash
 * in the run report names the exact bytes that selected the inputs.
 */
export async function readDatasetManifestBytes(
  path: string,
): Promise<{ manifest: DatasetManifest; sha256: string } | undefined> {
  let read: { bytes: Buffer; sha256: string };
  try {
    read = await readAndHash(path);
  } catch {
    return undefined;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(read.bytes.toString('utf8'));
  } catch {
    return undefined;
  }
  const manifest = parseDatasetManifest(raw);
  return manifest ? { manifest, sha256: read.sha256 } : undefined;
}

/** SHA-256 over the exact bytes of a manifest file. */
export function manifestBytesSha256(bytes: Uint8Array): string {
  return sha256(bytes);
}

/**
 * The check one input got. An upstream digest is the only thing that ties the
 * bytes to what the dataset host published; the dataset card is the
 * downloader's own record and says only that the bytes did not change locally.
 */
function digestCheckFor(file: { upstream?: { verified: boolean } } | undefined): DigestCheckStatus {
  if (file?.upstream?.verified) return 'verified-against-upstream-digest';
  if (file) return 'matched-recorded-metadata';
  return 'not-compared';
}

/** One selected document with the hashes that were actually checked. */
export interface SelectedInput {
  file: string;
  datasetPath: string;
  bytes: number;
  sha256: string;
  /** Verified against dataset metadata, or only compared with the manifest. */
  check: 'verified-against-dataset-metadata' | 'manifest-only';
  digestCheck: DigestCheckStatus;
}

export interface SelectResult {
  /** File names to give the pipeline. Empty when a problem stops the run. */
  inputs: string[];
  selected: SelectedInput[];
  problems: string[];
  /** Raw files present on disk but not selected by the manifest. */
  unlisted: string[];
  source?: string;
  revision?: string;
  manifestSha256: string;
  /** The check the labels file got. */
  labelsDigestCheck: DigestCheckStatus;
}

export interface SelectOptions {
  /** Manifest parsed from the same bytes that were hashed for manifestSha256. */
  manifest: DatasetManifest;
  rawDir: string;
  /** Local file names in rawDir, from readdir. */
  rawFiles: string[];
  /** Recorded dataset card, from data/labels/dataset.json. */
  datasetInfo: DatasetInfo | undefined;
  labelsPath: string;
  manifestSha256: string;
}

/**
 * Check every manifest document against the dataset card and the local bytes.
 * Any problem stops the run: a CUAD run must not guess which files to use.
 */
export async function selectDatasetInputs(options: SelectOptions): Promise<SelectResult> {
  const problems: string[] = [];
  const manifest = options.manifest;

  if (!options.datasetInfo) {
    problems.push('dataset.json is missing or unreadable, so no metadata can be checked');
  } else if (options.datasetInfo.revision !== manifest.revision) {
    problems.push(
      `manifest revision ${manifest.revision} does not match dataset revision ${options.datasetInfo.revision}`,
    );
  } else if (options.datasetInfo.source !== manifest.source) {
    problems.push(
      `manifest source ${manifest.source} does not match dataset source ${options.datasetInfo.source}`,
    );
  }

  const selected: SelectedInput[] = [];
  for (const doc of manifest.documents) {
    const recorded = options.datasetInfo?.files.find((file) => file.path === doc.path);
    if (!recorded) {
      problems.push(`${doc.path}: not in dataset.json`);
      continue;
    }
    if (recorded.bytes !== doc.bytes || recorded.sha256 !== doc.sha256) {
      problems.push(`${doc.path}: manifest hash does not match dataset.json`);
      continue;
    }

    let local;
    try {
      local = await readAndHash(`${options.rawDir}/${doc.file}`);
    } catch {
      problems.push(`${doc.file}: selected file is missing from ${options.rawDir}`);
      continue;
    }
    if (local.bytes.length !== doc.bytes || local.sha256 !== doc.sha256) {
      problems.push(`${doc.file}: local bytes do not match the manifest; download it again`);
      continue;
    }

    selected.push({
      file: doc.file,
      datasetPath: doc.path,
      bytes: doc.bytes,
      sha256: doc.sha256,
      check: 'verified-against-dataset-metadata',
      digestCheck: digestCheckFor(recorded),
    });
  }

  let labelsDigestCheck: DigestCheckStatus = 'not-compared';
  if (manifest.labels && options.datasetInfo) {
    const recorded = options.datasetInfo.files.find((file) => file.path === manifest.labels?.path);
    if (!recorded) {
      problems.push(`${manifest.labels.path}: labels are not in dataset.json`);
    } else if (recorded.sha256 !== manifest.labels.sha256) {
      problems.push('manifest labels hash does not match dataset.json');
    } else {
      labelsDigestCheck = digestCheckFor(recorded);
      const local = await readAndHash(options.labelsPath).catch(() => undefined);
      if (!local) problems.push('labels file is missing');
      else if (local.sha256 !== manifest.labels.sha256) {
        problems.push('local labels bytes do not match the manifest; download them again');
      }
    }
  } else if (!manifest.labels) {
    problems.push('manifest does not record a labels hash');
  }

  const selectedFiles = new Set(selected.map((entry) => entry.file));
  const unlisted = options.rawFiles
    .filter((name) => name.toLowerCase().endsWith('.pdf') && !selectedFiles.has(name))
    .sort();

  return {
    inputs: problems.length === 0 ? selected.map((entry) => entry.file) : [],
    selected,
    problems,
    unlisted,
    source: manifest.source,
    revision: manifest.revision,
    manifestSha256: options.manifestSha256,
    labelsDigestCheck,
  };
}
