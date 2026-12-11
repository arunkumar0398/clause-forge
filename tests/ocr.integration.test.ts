import { describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { createTesseractOcr, pdfToPages } from '../src/pdfToPages';

/**
 * Optional integration test. It needs tesseract and, on the first run, a 5 MB
 * model download. It is off unless RUN_OCR_INTEGRATION=1, so the default suite
 * stays offline. Run it with: npm run test:ocr
 */
const enabled = process.env.RUN_OCR_INTEGRATION === '1';

const fixture = (name: string) =>
  fileURLToPath(new URL(`../data/fixtures/${name}`, import.meta.url));

describe.skipIf(!enabled)('OCR integration', () => {
  it('reads a scanned page through tesseract', async () => {
    const ocr = createTesseractOcr();
    const pages = await pdfToPages(fixture('scanned.pdf'), { ocr });
    expect(pages[0]!.needsOcr).toBe(false);
    expect(pages[0]!.ocrUsed).toBe(true);
    expect(pages[0]!.text.length).toBeGreaterThan(200);
    expect(pages[0]!.text).toMatch(/MASTER SERVICES AGREEMENT/i);
  }, 120_000);
});
