import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

/**
 * What the downloader recorded about the data it fetched. The score report
 * copies this, so a run can say which dataset revision it used.
 */
export interface DatasetFile {
  /** Path inside the dataset, e.g. CUAD_v1/CUAD_v1.json. */
  path: string;
  bytes: number;
  sha256: string;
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
    files.push({ path, bytes, sha256: hash });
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

/** Recorded checksum for one dataset path. */
export function checksumFor(info: DatasetInfo | undefined, path: string): string | undefined {
  return info?.files.find((file) => file.path === path)?.sha256;
}
