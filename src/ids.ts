import { createHash } from 'node:crypto';

/**
 * A short hash of a document id. The prompt sends this instead of the file name,
 * so the model never sees a contract name. The run report keeps the mapping.
 */
export function opaqueDocumentId(documentId: string): string {
  return `doc-${createHash('sha256').update(documentId).digest('hex').slice(0, 12)}`;
}
