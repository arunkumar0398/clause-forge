import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

/**
 * What the downloader recorded about the data it fetched. The score report
 * copies this, so a run can say which dataset revision it used.
 *
 * `sha256` is always the identity hash of the local bytes. `upstream` records a
 * digest that came from the dataset host, when the host gave one, and says
 * whether the local bytes were checked against it.
 */
export interface UpstreamDigest {
  /** git-blob-sha1 comes from the host's tree listing; sha256 comes from LFS. */
  algorithm: 'sha1' | 'sha256';
  value: string;
  /** Where the digest came from, e.g. huggingface-lfs or huggingface-tree-oid. */
  source: string;
  /** True only when the local bytes were hashed and compared to this digest. */
  verified: boolean;
}

export interface DatasetFile {
  /** Path inside the dataset, e.g. CUAD_v1/CUAD_v1.json. */
  path: string;
  bytes: number;
  sha256: string;
  upstream?: UpstreamDigest;
}

export interface DatasetInfo {
  source: string;
  /** Commit sha of the dataset repository. 'unknown' when not pinned. */
  revision: string;
  downloadedAt: string;
  files: DatasetFile[];
}

export function sha256(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** Git's object id for a blob: sha1 of "blob <size>\0" followed by the bytes. */
export function gitBlobSha1(data: Uint8Array): string {
  const hash = createHash('sha1');
  hash.update(`blob ${data.length}\0`);
  hash.update(data);
  return hash.digest('hex');
}

/** Read a recorded dataset card. A malformed card gives undefined, not a crash. */
export function parseDatasetInfo(raw: unknown): DatasetInfo | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const info = raw as Partial<DatasetInfo>;
  if (typeof info.source !== 'string' || typeof info.revision !== 'string') return undefined;
  if (!Array.isArray(info.files)) return undefined;

  const files: DatasetFile[] = [];
  for (const file of info.files) {
    if (!file || typeof file !== 'object') return undefined;
    const { path, bytes, sha256: hash } = file as Partial<DatasetFile>;
    if (typeof path !== 'string' || typeof bytes !== 'number' || typeof hash !== 'string') {
      return undefined;
    }
    const fileRecord: DatasetFile = { path, bytes, sha256: hash };
    const upstream = (file as Partial<DatasetFile>).upstream;
    if (
      upstream &&
      typeof upstream === 'object' &&
      (upstream.algorithm === 'sha1' || upstream.algorithm === 'sha256') &&
      typeof upstream.value === 'string' &&
      typeof upstream.source === 'string' &&
      typeof upstream.verified === 'boolean'
    ) {
      fileRecord.upstream = {
        algorithm: upstream.algorithm,
        value: upstream.value,
        source: upstream.source,
        verified: upstream.verified,
      };
    }
    files.push(fileRecord);
  }

  return {
    source: info.source,
    revision: info.revision,
    downloadedAt: typeof info.downloadedAt === 'string' ? info.downloadedAt : 'unknown',
    files,
  };
}

export async function readDatasetInfo(path: string): Promise<DatasetInfo | undefined> {
  try {
    return parseDatasetInfo(JSON.parse(await readFile(path, 'utf8')));
  } catch {
    return undefined;
  }
}

/** Recorded file entry for one dataset path. */
export function fileFor(info: DatasetInfo | undefined, path: string): DatasetFile | undefined {
  return info?.files.find((file) => file.path === path);
}

/** Recorded identity hash for one dataset path. */
export function checksumFor(info: DatasetInfo | undefined, path: string): string | undefined {
  return fileFor(info, path)?.sha256;
}

/** One stable hash of a document id list, so a report names its input set. */
export function manifestSha256(ids: string[]): string {
  return sha256(Buffer.from([...ids].sort().join('\n'), 'utf8'));
}

/** Read a file and hash its bytes. Throws a plain Error when it is missing. */
export async function readAndHash(path: string): Promise<{ bytes: Buffer; sha256: string }> {
  let bytes: Buffer;
  try {
    bytes = await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new Error(`cannot read ${path}: file is missing`);
    }
    throw error;
  }
  return { bytes, sha256: sha256(bytes) };
}
