/**
 * Build the five fixtures in data/fixtures:
 *   clean.pdf       one column, all six clause types, clear wording
 *   scanned.pdf     an image-only CUAD contract (no text layer)
 *   two-column.pdf  two independent text columns
 *   table.pdf       a payment table plus clause text
 *   three-ways.pdf  the same termination clause written three ways
 * Run: node scripts/make-fixtures.mjs
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import * as mupdf from 'mupdf';
import { extractText, getDocumentProxy } from 'unpdf';

const OUT = 'data/fixtures';
const PAGE = { width: 612, height: 792 };

const CLEAN = [
  'MASTER SERVICES AGREEMENT',
  '',
  'This Master Services Agreement is made and entered into as of March 3, 2021 (the "Effective Date") by and between Acme Corporation, a Delaware corporation ("Provider"), and Northwind Traders LLC, a New York limited liability company ("Customer").',
  '',
  '1. TERM. The initial term of this Agreement is two (2) years from the Effective Date, and it renews automatically for successive one (1) year periods unless either party gives notice of non-renewal.',
  '',
  '2. TERMINATION. Either party may terminate this Agreement for convenience upon thirty (30) days prior written notice to the other party.',
  '',
  '3. PAYMENT TERMS. Customer shall pay each invoice within thirty (30) days after receipt. All amounts are stated and payable in US Dollars (USD 1,500 per month).',
  '',
  '4. GOVERNING LAW. This Agreement shall be governed by and construed in accordance with the laws of the State of New York, without regard to its conflict of laws rules.',
];

const LEFT = [
  'SECTION A - SERVICES',
  '',
  'The Provider shall deliver the services described in each statement of work.',
  'Each statement of work is governed by this Agreement.',
  'The Customer shall give the Provider reasonable access to its systems.',
];

const RIGHT = [
  'SECTION B - FEES',
  '',
  'The Customer shall pay a monthly fee of USD 1,500.',
  'Invoices are payable within thirty days of receipt.',
  'Late payments accrue interest at one percent per month.',
];

const THREE_WAYS = [
  'TERMINATION CLAUSES - THREE WORDINGS',
  '',
  'Wording 1: Either party may terminate this Agreement upon thirty (30) days written notice.',
  '',
  'Wording 2: This Agreement may be terminated by either party on 30 days prior written notice.',
  '',
  'Wording 3: Termination for convenience: a party may end this Agreement with thirty days notice in writing.',
];

/** Draw wrapped text into a box. Returns the y position under the last line. */
function drawBlock(page, font, text, { x, y, maxWidth, size = 10, lineHeight = 14 }) {
  let cursor = y;
  for (const paragraph of text) {
    if (paragraph === '') {
      cursor -= lineHeight;
      continue;
    }
    const words = paragraph.split(/\s+/);
    let line = '';
    for (const word of words) {
      const next = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(next, size) > maxWidth && line) {
        page.drawText(line, { x, y: cursor, size, font, color: rgb(0, 0, 0) });
        cursor -= lineHeight;
        line = word;
      } else {
        line = next;
      }
    }
    if (line) {
      page.drawText(line, { x, y: cursor, size, font, color: rgb(0, 0, 0) });
      cursor -= lineHeight;
    }
    cursor -= 4;
  }
  return cursor;
}

async function newDoc() {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.TimesRoman);
  const bold = await pdf.embedFont(StandardFonts.TimesRomanBold);
  return { pdf, font, bold };
}

async function writeClean() {
  const { pdf, font, bold } = await newDoc();
  const page = pdf.addPage([PAGE.width, PAGE.height]);
  const [title, ...rest] = CLEAN;
  page.drawText(title, { x: 50, y: 720, size: 14, font: bold });
  drawBlock(page, font, rest, { x: 50, y: 690, maxWidth: 500 });
  await writeFile(`${OUT}/clean.pdf`, await pdf.save());
}

async function writeTwoColumn() {
  const { pdf, font, bold } = await newDoc();
  const page = pdf.addPage([PAGE.width, PAGE.height]);
  page.drawText('TWO COLUMN AGREEMENT', { x: 50, y: 730, size: 14, font: bold });
  drawBlock(page, font, LEFT, { x: 50, y: 700, maxWidth: 240 });
  drawBlock(page, font, RIGHT, { x: 320, y: 700, maxWidth: 240 });
  await writeFile(`${OUT}/two-column.pdf`, await pdf.save());
}

async function writeTable() {
  const { pdf, font, bold } = await newDoc();
  const page = pdf.addPage([PAGE.width, PAGE.height]);
  page.drawText('PAYMENT SCHEDULE', { x: 50, y: 730, size: 14, font: bold });

  const rows = [
    ['Milestone', 'Due date', 'Amount'],
    ['Signature', 'March 3, 2021', 'USD 500'],
    ['Delivery', 'June 3, 2021', 'USD 500'],
    ['Acceptance', 'September 3, 2021', 'USD 500'],
  ];
  const cols = [50, 250, 430];
  let y = 690;
  rows.forEach((row, index) => {
    row.forEach((cell, col) => {
      page.drawText(cell, { x: cols[col], y, size: 10, font: index === 0 ? bold : font });
    });
    y -= 22;
  });

  drawBlock(
    page,
    font,
    [
      '',
      '3. PAYMENT TERMS. Customer shall pay each invoice within thirty (30) days after receipt.',
      'The total contract value is USD 1,500.',
    ],
    { x: 50, y, maxWidth: 500 },
  );
  await writeFile(`${OUT}/table.pdf`, await pdf.save());
}

async function writeThreeWays() {
  const { pdf, font, bold } = await newDoc();
  const page = pdf.addPage([PAGE.width, PAGE.height]);
  const [title, ...rest] = THREE_WAYS;
  page.drawText(title, { x: 50, y: 730, size: 14, font: bold });
  drawBlock(page, font, rest, { x: 50, y: 700, maxWidth: 500 });
  await writeFile(`${OUT}/three-ways.pdf`, await pdf.save());
}

/**
 * Build an image-only PDF: render the clean fixture to a PNG, then wrap the PNG in a
 * new PDF. This gives us a page with no text layer, the same as a scanned contract.
 */
async function writeScanned() {
  const source = await readFile(`${OUT}/clean.pdf`);
  const doc = mupdf.Document.openDocument(new Uint8Array(source), 'application/pdf');
  const page = doc.loadPage(0);
  const pixmap = page.toPixmap(mupdf.Matrix.scale(2, 2), mupdf.ColorSpace.DeviceRGB);
  const png = pixmap.asPNG();

  const pdf = await PDFDocument.create();
  const image = await pdf.embedPng(png);
  const target = pdf.addPage([PAGE.width, PAGE.height]);
  target.drawImage(image, { x: 0, y: 0, width: PAGE.width, height: PAGE.height });
  await writeFile(`${OUT}/scanned.pdf`, await pdf.save());

  // Prove the result really has no text layer.
  const check = await getDocumentProxy(new Uint8Array(await readFile(`${OUT}/scanned.pdf`)));
  const { text } = await extractText(check, { mergePages: true });
  const characters = (Array.isArray(text) ? text.join('') : text).trim().length;
  if (characters !== 0) throw new Error(`scanned.pdf still has ${characters} characters of text`);
  console.log('scanned.pdf rendered from clean.pdf, 0 text characters');
}

await mkdir(OUT, { recursive: true });
await writeClean();
await writeTwoColumn();
await writeTable();
await writeThreeWays();
await writeScanned();
console.log('fixtures written to', OUT);
