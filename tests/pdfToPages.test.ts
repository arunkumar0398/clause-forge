import { describe, expect, it } from 'vitest';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CorruptFile, OcrRequired } from '../src/types';
import { createTesseractOcr, pdfToPages } from '../src/pdfToPages';

const fixture = (name: string) =>
  fileURLToPath(new URL(`../data/fixtures/${name}`, import.meta.url));

describe('pdfToPages', () => {
  it('returns pages in order with page numbers starting at 1', async () => {
    const pages = await pdfToPages(fixture('clean.pdf'));
    expect(pages.length).toBe(1);
    expect(pages.map((p) => p.pageNumber)).toEqual([1]);
    expect(pages[0]!.text).toContain('MASTER SERVICES AGREEMENT');
    expect(pages[0]!.needsOcr).toBe(false);
  });

  it('flags a page with no text layer as needsOcr', async () => {
    const pages = await pdfToPages(fixture('scanned.pdf'));
    expect(pages.length).toBe(1);
    expect(pages[0]!.needsOcr).toBe(true);
    expect(pages[0]!.text.trim()).toBe('');
  });

  it('returns a typed error for a corrupt file, not a crash', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'clause-forge-'));
    const bad = join(dir, 'broken.pdf');
    await writeFile(bad, 'this is not a pdf at all');
    await expect(pdfToPages(bad)).rejects.toBeInstanceOf(CorruptFile);
  });

  it('keeps two-column sentences intact and in order', async () => {
    const pages = await pdfToPages(fixture('two-column.pdf'));
    // Wrap points differ per line, so compare with whitespace collapsed.
    const text = pages[0]!.text.replace(/\s+/g, ' ');
    expect(text).toContain('The Customer shall pay a monthly fee of USD 1,500.');
    expect(text).toContain('The Provider shall deliver the services described in each statement of work.');
    expect(text.indexOf('SECTION A')).toBeLessThan(text.indexOf('SECTION B'));
  });

  it('reads the table fixture without losing cells', async () => {
    const pages = await pdfToPages(fixture('table.pdf'));
    const text = pages[0]!.text;
    for (const cell of ['Milestone', 'Signature', 'USD 1,500', 'PAYMENT SCHEDULE']) {
      expect(text).toContain(cell);
    }
  });

  it('reads a scanned page through the OCR path', async () => {
    const ocr = createTesseractOcr();
    const pages = await pdfToPages(fixture('scanned.pdf'), { ocr });
    expect(pages[0]!.needsOcr).toBe(false);
    expect(pages[0]!.text.length).toBeGreaterThan(200);
    expect(pages[0]!.text).toMatch(/MASTER SERVICES AGREEMENT/i);
  }, 120_000);

  it('reports OcrRequired when a page needs OCR but no OCR function is given', async () => {
    await expect(pdfToPages(fixture('scanned.pdf'), { requireOcr: true })).rejects.toBeInstanceOf(
      OcrRequired,
    );
  });
});
