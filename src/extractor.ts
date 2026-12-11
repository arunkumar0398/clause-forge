import { BadModelOutput, CLAUSE_TYPES, RateLimited, Timeout } from './types';
import type { ClauseType, DocumentRecord } from './types';

/** One document, ready for the model. */
export interface ExtractInput {
  documentId: string;
  sourcePath: string;
  /** All page text of the document, joined. */
  text: string;
  /** Opaque id to show the model instead of the file name. */
  promptDocumentId?: string;
}

/** A model behind a seam we control. Returns the raw answer, as text. */
export interface Extractor {
  extract(input: ExtractInput): Promise<string>;
}

export interface ExtractOptions {
  /** Retries after a bad answer. Default 1, so one retry and two calls. */
  retries?: number;
  /** Retries after a rate limit. Default 2. */
  rateLimitRetries?: number;
  /** Give up when one call takes longer than this. No limit when unset. */
  timeoutMs?: number;
  /** Injected so tests never wait. */
  sleep?: (ms: number) => Promise<void>;
}

const FENCE = /^```(?:json)?\s*([\s\S]*?)\s*```$/;
const DEFAULT_RATE_LIMIT_WAIT_MS = 1000;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isKnownClause(key: string): key is ClauseType {
  return (CLAUSE_TYPES as readonly string[]).includes(key);
}

/**
 * Turn one raw model answer into clauses. Bad answers throw BadModelOutput, which
 * the caller may retry. Unknown keys are dropped, blank values are dropped, and a
 * value that is not text is a bad answer.
 */
export function parseAnswer(raw: string, documentId?: string): Partial<Record<ClauseType, string>> {
  const body = raw.trim().match(FENCE)?.[1] ?? raw.trim();

  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    throw new BadModelOutput('answer is not JSON', documentId);
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new BadModelOutput('answer is not a JSON object', documentId);
  }

  const clauses: Partial<Record<ClauseType, string>> = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!isKnownClause(key)) continue;
    if (typeof value !== 'string') {
      throw new BadModelOutput(`clause "${key}" is not a string`, documentId);
    }
    const text = value.trim();
    if (text.length > 0) clauses[key] = text;
  }

  if (Object.keys(clauses).length === 0) {
    throw new BadModelOutput('answer holds no known clause', documentId);
  }

  return clauses;
}

/** Run one call, and give up with Timeout when it takes too long. */
async function callWithTimeout(
  run: () => Promise<string>,
  timeoutMs: number | undefined,
  documentId: string,
): Promise<string> {
  const call = run();
  if (!timeoutMs || timeoutMs <= 0) return call;

  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Timeout(`model took longer than ${timeoutMs} ms`, timeoutMs)),
      timeoutMs,
    );
  });

  try {
    return await Promise.race([call, limit]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Ask the model for one document and return a validated record. A rate limit is
 * waited out and retried. A bad answer gets a retry, then the last error is
 * thrown. A timeout is thrown at once, because waiting again rarely helps.
 */
export async function extractDocument(
  extractor: Extractor,
  input: ExtractInput,
  options: ExtractOptions = {},
): Promise<DocumentRecord> {
  const retries = options.retries ?? 1;
  const rateLimitRetries = options.rateLimitRetries ?? 2;
  const sleep = options.sleep ?? defaultSleep;

  let badAnswers = 0;
  let rateLimits = 0;

  for (;;) {
    let raw: string;
    try {
      raw = await callWithTimeout(
        () => extractor.extract(input),
        options.timeoutMs,
        input.documentId,
      );
    } catch (error) {
      if (error instanceof RateLimited && rateLimits < rateLimitRetries) {
        rateLimits += 1;
        await sleep(error.retryAfterMs ?? DEFAULT_RATE_LIMIT_WAIT_MS);
        continue;
      }
      throw error;
    }

    try {
      return {
        documentId: input.documentId,
        sourcePath: input.sourcePath,
        clauses: parseAnswer(raw, input.documentId),
        warnings: [],
      };
    } catch (error) {
      if (!(error instanceof BadModelOutput)) throw error;
      if (badAnswers >= retries) throw error;
      badAnswers += 1;
    }
  }
}

/**
 * A scripted model for tests. Give it one list of answers per document. Each call
 * takes the next answer and the last answer repeats, so a test can script a
 * failure followed by a success. An Error in the list is thrown, not returned.
 */
export class FakeExtractor implements Extractor {
  /** How many times extract ran, across all documents. */
  calls = 0;
  /** Wait this long on every call, to test the timeout. */
  delayMs = 0;

  private readonly answers = new Map<string, Array<string | Error>>();

  constructor(answers: Record<string, Array<string | Error>> = {}) {
    for (const [documentId, list] of Object.entries(answers)) {
      this.answers.set(documentId, [...list]);
    }
  }

  async extract(input: ExtractInput): Promise<string> {
    this.calls += 1;
    if (this.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.delayMs));
    }

    const list = this.answers.get(input.documentId);
    if (!list || list.length === 0) {
      throw new Error(`FakeExtractor has no answer for "${input.documentId}"`);
    }

    const answer = list.length > 1 ? list.shift()! : list[0]!;
    if (answer instanceof Error) throw answer;
    return answer;
  }
}
