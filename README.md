# clause-forge

Turns messy contract PDFs into clean JSON records, then scores those records
against CUAD labels.

For each contract, the pipeline reads the pages as text, sends the text to one
model through an `Extractor` adapter, and keeps the answer only if it matches
the fixed `DocumentRecord` shape. v1 handles six clause types: parties,
effective date, term, termination, governing law and payment terms.

Text comes from `unpdf`. A page with no text layer goes through one OCR pass
with `tesseract.js`.

## Requirements

- Node.js 22 or newer.

## Install

```
npm install
```

## Run the tests

```
npm test
npm run typecheck
```

The tests use a fake extractor and run offline. No API key is needed.

## Download the CUAD data

```
npm run fetch:data
```

This downloads `data/labels/CUAD_v1.json` and the first 50 contracts to
`data/raw`. To take a different number, pass a count:

```
node scripts/fetch-cuad.mjs 10
```

Both folders are in `.gitignore`, because the files are large. Run the script
again on a new clone to get them back.

## Test fixtures

The five PDFs in `data/fixtures` are in the repo:

| File | What it holds |
| --- | --- |
| `clean.pdf` | One column, all six clause types |
| `scanned.pdf` | An image-only page with no text layer |
| `two-column.pdf` | Two independent text columns |
| `table.pdf` | A payment table plus clause text |
| `three-ways.pdf` | One termination clause in three wordings |

To build them again:

```
npm run fixtures
```

The first OCR run downloads the English model (about 5 MB) into `data/models`.
That one run needs a network connection. Later runs use the saved copy.
