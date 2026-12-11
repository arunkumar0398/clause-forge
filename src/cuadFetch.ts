import { gitBlobSha1, sha256 } from './provenance';
import type { UpstreamDigest } from './provenance';

/**
 * Small, testable parts of the CUAD downloader. The script owns the network;
 * these functions own the decisions, so a test can check them without a server.
 */

/** One file as the dataset host lists it. */
export interface ListedFile {
  /** Path inside the dataset. */
  path: string;
  size: number;
  /** Git blob sha1 from the host tree listing, when the host gives one. */
  oid?: string;
  /** SHA-256 from the host for a large-file-storage object, when present. */
  lfsSha256?: string;
}

export interface RecordedFile {
  path: string;
  bytes: number;
  sha256: string;
}

export interface RecordedDataset {
  revision?: string;
  files: Map<string, RecordedFile>;
}

export interface DigestCheck {
  sha256: string;
  upstream?: UpstreamDigest;
  /** Every digest the host gave was checked against these bytes. */
  verified: boolean;
}

/**
 * Hash bytes and check them against every digest the host listed. Without an
 * upstream digest the SHA-256 is only an identity hash of the local bytes, and
 * the result says so with verified: false.
 */
export function checkBytes(bytes: Uint8Array, item: ListedFile): DigestCheck {
  const local = sha256(bytes);
  const checks: Array<{ algorithm: 'sha1' | 'sha256'; value: string; source: string }> = [];
  if (item.lfsSha256) {
    checks.push({ algorithm: 'sha256', value: item.lfsSha256, source: 'huggingface-lfs' });
  }
  if (item.oid) {
    checks.push({ algorithm: 'sha1', value: item.oid, source: 'huggingface-tree-oid' });
  }

  if (checks.length === 0) return { sha256: local, verified: false };

  let verified = true;
  let first: UpstreamDigest | undefined;
  for (const check of checks) {
    const actual = check.algorithm === 'sha256' ? local : gitBlobSha1(bytes);
    const ok = actual === check.value;
    if (!ok) verified = false;
    first ??= { algorithm: check.algorithm, value: check.value, source: check.source, verified: ok };
  }
  return { sha256: local, upstream: first, verified };
}

/**
 * Reuse a downloaded file only when all of these hold:
 * every digest the host lists matches, the size matches, the recorded revision is
 * the requested revision, and the recorded SHA-256 is the hash of these bytes.
 * Anything else downloads again, even when the new file has the same size.
 */
export function canReuse(
  recorded: RecordedFile | undefined,
  recordedRevision: string | undefined,
  requestedRevision: string,
  item: ListedFile,
  onDisk: Uint8Array | undefined,
): boolean {
  if (!recorded || !onDisk) return false;
  if (!recordedRevision || recordedRevision !== requestedRevision) return false;
  if (recorded.path !== item.path) return false;
  if (recorded.bytes !== item.size || onDisk.length !== item.size) return false;
  if (sha256(onDisk) !== recorded.sha256) return false;
  return checkBytes(onDisk, item).verified;
}

/** Why a file must be downloaded again. Used in the downloader log. */
export function reuseReason(
  recorded: RecordedFile | undefined,
  recordedRevision: string | undefined,
  requestedRevision: string,
): string {
  if (!recorded) return 'no record of this file';
  if (!recordedRevision) return 'no recorded revision';
  if (recordedRevision !== requestedRevision) return `revision changed ${recordedRevision} -> ${requestedRevision}`;
  return 'local bytes do not match the record';
}
