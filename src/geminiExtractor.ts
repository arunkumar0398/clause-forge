import { createHash } from 'node:crypto';
import { BadModelOutput, RateLimited, Timeout } from './types';
import type { ExtractInput, Extractor } from './extractor';

/**
 * The six clause types, in the words the prompt uses.
 *
 * The prompt asks for one short text per field. CUAD labels answer spans, and a
 * span is not a field value, so the two units are not interchangeable. The
 * evaluator treats the answer as one prediction and reports it as such.
 */
export const PROMPT = [
  'You read one contract and return its clauses as JSON.',
  'Use exactly these keys: parties, effective_date, term, termination, governing_law, payment_terms.',
  'Each value is the shortest text from the contract that answers that key.',
  'Omit a key when the contract has no such clause. Never make up text.',
  'Return one JSON object and nothing else.',
].join('\n');

/** Stable hash of the prompt text, for the run and score reports. */
export const PROMPT_HASH = createHash('sha256').update(PROMPT).digest('hex').slice(0, 16);

export interface GeminiExtractorOptions {
  /** Read from GEMINI_API_KEY by the eval script, never by a test. */
  apiKey: string;
  /** Default gemini-3.8-flash. Override with GEMINI_MODEL. */
  model?: string;
  baseUrl?: string;
  /** Web fetch by default. A test would pass a fake here, but tests never use this class. */
  fetch?: typeof fetch;
  /** Abort one request after this long. */
  timeoutMs?: number;
}

interface GeminiResponse {
  candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
}

const DEFAULT_MODEL = 'gemini-3.8-flash';
const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
const DEFAULT_RETRY_MS = 1000;

/** Pull a wait time out of the body or the Retry-After header. */
function retryAfterMs(response: Response, body: string): number {
  const header = Number(response.headers.get('retry-after'));
  if (Number.isFinite(header) && header > 0) return header * 1000;
  const inBody = body.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/);
  if (inBody) return Math.ceil(Number(inBody[1]) * 1000);
  return DEFAULT_RETRY_MS;
}

/**
 * The real model, over the Gemini REST API. Only scripts/eval-gemini.ts builds
 * this class. Tests use FakeExtractor, so the suite stays offline.
 */
export class GeminiExtractor implements Extractor {
  private readonly apiKey: string;
  private readonly model: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number | undefined;

  constructor(options: GeminiExtractorOptions) {
    if (!options.apiKey) throw new Error('GeminiExtractor needs an apiKey');
    this.apiKey = options.apiKey;
    this.model = options.model ?? DEFAULT_MODEL;
    this.baseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
    this.fetchImpl = options.fetch ?? fetch;
    this.timeoutMs = options.timeoutMs;
  }

  async extract(input: ExtractInput): Promise<string> {
    const url = `${this.baseUrl}/models/${this.model}:generateContent`;
    const body = {
      contents: [
        {
          role: 'user',
          parts: [
        {
          text: `${PROMPT}\n\nContract "${input.promptDocumentId ?? input.documentId}":\n\n${input.text}`,
        },
      ],
        },
      ],
      generationConfig: { responseMimeType: 'application/json', temperature: 0 },
    };

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': this.apiKey },
        body: JSON.stringify(body),
        signal: this.timeoutMs ? AbortSignal.timeout(this.timeoutMs) : undefined,
      });
    } catch (error) {
      if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError')) {
        throw new Timeout(`Gemini took longer than ${this.timeoutMs} ms`, this.timeoutMs);
      }
      throw error;
    }

    const text = await response.text();

    if (response.status === 429) {
      throw new RateLimited('Gemini rate limit', retryAfterMs(response, text));
    }
    if (response.status === 408 || response.status === 504) {
      throw new Timeout(`Gemini returned ${response.status}`, this.timeoutMs);
    }
    if (!response.ok) {
      throw new Error(`Gemini returned ${response.status}: ${text.slice(0, 300)}`);
    }

    let parsed: GeminiResponse;
    try {
      parsed = JSON.parse(text) as GeminiResponse;
    } catch {
      throw new BadModelOutput('Gemini sent a body that is not JSON', input.documentId);
    }

    const answer = (parsed.candidates?.[0]?.content?.parts ?? [])
      .map((part) => part.text ?? '')
      .join('')
      .trim();

    if (answer.length === 0) {
      throw new BadModelOutput('Gemini sent no text', input.documentId);
    }
    return answer;
  }
}
