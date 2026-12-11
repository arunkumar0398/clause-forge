import { readFile } from 'node:fs/promises';
import { createWorker } from 'tesseract.js';
import * as mupdf from 'mupdf';
import { extractText, getDocumentProxy } from 'unpdf';
import { CorruptFile, OcrRequired } from './types';

export interface Page {
  pageNumber: number;
  text: string;
  /** True when the page has no usable text layer, so OCR must supply the text. */
  needsOcr: boolean;
  /** True when the text on this page came from OCR. */
  ocrUsed?: boolean;
}

/** Turn one rendered page image (PNG bytes) into text. */
export type OcrFunction = (image: Uint8Array, pageNumber: number) => Promise<string>;

export interface PdfToPagesOptions {
  /** OCR runs only on pages with no text layer. */
  ocr?: OcrFunction;
  /** Below this many characters a page counts as empty. */
  minTextLength?: number;
  /** Throw OcrRequired instead of returning an empty page. */
  requireOcr?: boolean;
}

/** Real OCR, backed by tesseract. The worker is created once per process. */
export function createTesseractOcr(languages = 'eng'): OcrFunction {
  let workerPromise: ReturnType<typeof createWorker> | undefined;
  // Keep the language model in data/models so a second run needs no download.
  const worker = () => (workerPromise ??= createWorker(languages, undefined, { cachePath: 'data/models' }));

  return async (image) => {
    const w = await worker();
    const result = await w.recognize(Buffer.from(image));
    return result.data.text;
  };
}

/** Render one page to a PNG at 2x, which is enough resolution for tesseract. */
function renderPage(bytes: Uint8Array, pageIndex: number): Uint8Array {
  // mupdf takes ownership of the buffer, so hand it a copy.
  const doc = mupdf.Document.openDocument(new Uint8Array(bytes), 'application/pdf');
  const page = doc.loadPage(pageIndex);
  const pixmap = page.toPixmap(mupdf.Matrix.scale(2, 2), mupdf.ColorSpace.DeviceRGB);
  return pixmap.asPNG();
}

export async function pdfToPages(
  filePath: string,
  options: PdfToPagesOptions = {},
): Promise<Page[]> {
  const minTextLength = options.minTextLength ?? 1;
  const bytes = new Uint8Array(await readFile(filePath));
  // unpdf transfers the buffer to its worker, so keep our own copy for rendering.
  const renderBytes = new Uint8Array(bytes);

  let rawText: string[];
  try {
    const doc = await getDocumentProxy(bytes);
    const { text } = await extractText(doc, { mergePages: false });
    rawText = Array.isArray(text) ? text : [text];
  } catch (error) {
    throw new CorruptFile(
      `cannot read PDF: ${error instanceof Error ? error.message : String(error)}`,
      filePath,
    );
  }

  const pages: Page[] = [];
  for (const [index, text] of rawText.entries()) {
    const pageNumber = index + 1;
    const trimmed = (text ?? '').trim();
    const page: Page = { pageNumber, text: trimmed, needsOcr: trimmed.length < minTextLength };

    if (page.needsOcr) {
      if (options.ocr) {
        page.text = (await options.ocr(renderPage(renderBytes, index), pageNumber)).trim();
        page.needsOcr = false;
        page.ocrUsed = true;
      } else if (options.requireOcr) {
        throw new OcrRequired(`page ${pageNumber} has no text layer`, pageNumber);
      }
    }

    pages.push(page);
  }

  return pages;
}
