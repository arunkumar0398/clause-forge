import { dirname, join } from 'node:path';
import { mkdir, mkdtemp, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { describe, expect, it } from 'vitest';
import { canReuse, checkBytes, reuseCheck, reuseReason } from '../src/cuadFetch';
import { gitBlobSha1, sha256 } from '../src/provenance';

const bytes = Buffer.from('pretend this is a contract pdf');
const path = 'CUAD_v1/full_contract_pdf/Part_I/sample.pdf';
const listed = {
  path,
  size: bytes.length,
  oid: gitBlobSha1(bytes),
};
const recorded = { path, bytes: bytes.length, sha256: sha256(bytes) };

describe('CUAD download reuse', () => {
  it('reuses a file at the same revision when every hash still matches', () => {
    expect(canReuse(recorded, 'rev-a', 'rev-a', listed, bytes)).toBe(true);
  });

  it('downloads again when the revision changes, even at the same size', () => {
    expect(listed.size).toBe(recorded.bytes);
    expect(canReuse(recorded, 'rev-a', 'rev-b', listed, bytes)).toBe(false);
    expect(reuseReason(recorded, 'rev-a', 'rev-b')).toContain('revision changed');
  });

  it('downloads again when a local file changed at the same revision', () => {
    const changed = Buffer.from(bytes);
    changed[0] = changed[0]! ^ 0xff;
    expect(changed.length).toBe(bytes.length);
    expect(sha256(changed)).not.toBe(recorded.sha256);
    expect(canReuse(recorded, 'rev-a', 'rev-a', listed, changed)).toBe(false);
  });

  it('downloads again when the recorded revision is missing', () => {
    expect(canReuse(recorded, undefined, 'rev-a', listed, bytes)).toBe(false);
  });

  it('calls a hash upstream-verified only when the host gave a digest', () => {
    const checked = checkBytes(bytes, listed);
    expect(checked.verified).toBe(true);
    expect(checked.upstream).toMatchObject({
      algorithm: 'sha1',
      value: listed.oid,
      verified: true,
    });
    expect(checked.sha256).toBe(recorded.sha256);

    const bare = checkBytes(bytes, { path, size: bytes.length });
    expect(bare.verified).toBe(false);
    expect(bare.upstream).toBeUndefined();
    expect(bare.sha256).toBe(recorded.sha256);
  });

  it('reuses without an upstream digest as a local identity check only', () => {
    const bare = { path, size: bytes.length };
    expect(reuseCheck(recorded, 'rev-a', 'rev-a', bare, bytes)).toBe('local-identity');
    expect(reuseCheck(recorded, 'rev-a', 'rev-b', bare, bytes)).toBeUndefined();
    expect(reuseCheck(recorded, 'rev-a', 'rev-a', listed, bytes)).toBe('upstream-digest');
  });

  it('checks every listed digest and keeps the first', () => {
    const lfs = sha256(bytes);
    const both = { ...listed, lfsSha256: lfs };
    expect(checkBytes(bytes, both)).toMatchObject({ verified: true });
    expect(checkBytes(bytes, both).upstream?.source).toBe('huggingface-lfs');

    const wrong = checkBytes(bytes, { ...both, lfsSha256: 'f'.repeat(64) });
    expect(wrong.verified).toBe(false);
    expect(wrong.upstream).toMatchObject({ algorithm: 'sha256', verified: false });
    expect(canReuse(recorded, 'rev-a', 'rev-a', { ...both, lfsSha256: 'f'.repeat(64) }, bytes)).toBe(false);
  });

  it('rejects bytes that do not match the host digest', () => {
    const other = Buffer.from('different bytes of the same len!!');
    const check = checkBytes(other, { ...listed, size: other.length });
    expect(check.verified).toBe(false);
    expect(check.upstream?.verified).toBe(false);
  });
});
