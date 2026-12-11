import { readFile } from 'node:fs/promises';

/** One labelled clause: the CUAD answer text and where it sits in the contract. */
export interface ClauseLabel {
  clause: string;
  text: string;
  start: number;
  end: number;
}

export interface LabeledDocument {
  documentId: string;
  clauses: Record<string, ClauseLabel[]>;
}

export interface CuadLabels {
  version: string;
  documents: LabeledDocument[];
}

interface RawAnswer {
  text?: string;
  answer_start?: number;
}

interface RawQa {
  question?: string;
  answers?: RawAnswer[];
  is_impossible?: boolean;
}

interface RawParagraph {
  context?: string;
  qas?: RawQa[];
}

interface RawDocument {
  title?: string;
  paragraphs?: RawParagraph[];
}

const CLAUSE_IN_QUESTION = /related to "([^"]+)"/;

/** Pull the clause type out of a CUAD question, e.g. ... related to "Parties" that ... */
export function clauseFromQuestion(question: string): string | undefined {
  return question.match(CLAUSE_IN_QUESTION)?.[1];
}

/** Read one CUAD_v1.json file. Throws a plain Error when the file is not CUAD-shaped. */
export async function loadLabels(path: string): Promise<CuadLabels> {
  const raw: unknown = JSON.parse(await readFile(path, 'utf8'));
  return parseLabels(raw);
}

export function parseLabels(raw: unknown): CuadLabels {
  const root = raw as { version?: string; data?: RawDocument[] };
  if (!root || !Array.isArray(root.data)) {
    throw new Error('not a CUAD label file: missing data[]');
  }

  const documents = root.data.map((doc): LabeledDocument => {
    const documentId = doc.title ?? '';
    const clauses: Record<string, ClauseLabel[]> = {};

    for (const paragraph of doc.paragraphs ?? []) {
      for (const qa of paragraph.qas ?? []) {
        if (qa.is_impossible) continue;
        const clause = clauseFromQuestion(qa.question ?? '');
        if (!clause) continue;
        for (const answer of qa.answers ?? []) {
          const text = answer.text ?? '';
          const start = answer.answer_start;
          if (text.trim().length === 0 || typeof start !== 'number') continue;
          (clauses[clause] ??= []).push({ clause, text, start, end: start + text.length });
        }
      }
    }

    return { documentId, clauses };
  });

  return { version: root.version ?? 'unknown', documents };
}
