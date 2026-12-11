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

## Run the real model (eval only)

The tests never call a model. To run the real one on a few contracts:

```
GEMINI_API_KEY=... npm run eval -- data/raw 3
```

`scripts/eval-gemini.ts` is the only caller of Gemini. It reads the key from
`GEMINI_API_KEY` and takes the folder and the contract count from the command
line. `GEMINI_MODEL` sets the model; the default is `gemini-3.8-flash`. The
script prints one record per contract and keeps going when one document fails.
It needs the CUAD PDFs from `npm run fetch:data`.

## Run the pipeline over a folder

To turn a folder of PDFs into JSON records:

```
GEMINI_API_KEY=... npm run pipeline -- data/raw out/records
```

The first path is the input folder. The second is where the records go; the
folder is created when missing. Each contract gives one file named after the
PDF, for example `clean.json`. A document that fails is printed and skipped, so
the other documents still get records, and the command exits with an error.

The run also writes `run-report.json` in the same folder. It holds the document
count, the record count, and every failure with its error name and message. The
score command skips that file.

The output folder `out/` is in `.gitignore`.

## Score the records against CUAD

```
npm run score -- out/records data/labels/CUAD_v1.json
```

This prints precision, recall and F1 per clause type, then the total under
`ALL`. A record is matched to its CUAD label by letters and digits only, because
the PDF file names and the CUAD titles differ in punctuation and spaces. A
record with no label is listed and not scored.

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
