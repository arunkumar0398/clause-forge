# clause-forge

Turns messy contract PDFs into clean JSON records, then scores those records
against CUAD labels.

For each contract, the pipeline reads the pages as text, sends the text to one
model through an `Extractor` adapter, and keeps the answer only if it matches
the fixed `DocumentRecord` shape. v1 handles six clause types: parties,
effective date, term, termination, governing law and payment terms.

Text comes from `unpdf`. A page with no text layer goes through one OCR pass
with `tesseract.js`.

## What the benchmark measures

CUAD labels **answer spans**: short pieces of contract text a lawyer marked. Our
records hold **one short text per field**. Those are not the same unit. The
evaluator treats each field value as one prediction and each CUAD answer as one
gold span, and it never calls a field result "CUAD span accuracy".

CUAD v1 has 41 categories. Only three have the same meaning as a product field:

| CUAD category | Product field | Why it is the same thing |
| --- | --- | --- |
| `Parties` | `parties` | Both name the parties to the contract. |
| `Effective Date` | `effective_date` | Both give the date the agreement takes effect. |
| `Governing Law` | `governing_law` | Both give the law that governs the agreement. |

Three product fields are **not benchmarked by CUAD**:

| Product field | Why not |
| --- | --- |
| `term` | CUAD has no `Term` category. `Expiration Date` and `Renewal Term` are different things. |
| `termination` | CUAD has no generic `Termination` category, only `Termination For Convenience`, notice periods and post-termination duties. |
| `payment_terms` | CUAD has no `Payment Terms` category. |

Six more categories are close but not equal, so they are **not scored**:
`Agreement Date`, `Expiration Date`, `Renewal Term`,
`Termination For Convenience`, `Notice Period To Terminate Renewal`,
`Post-Termination Services`. The other 32 categories have no product field.

Every category is listed in `src/taxonomy.ts` as `mapped`, `review` or
`unsupported`, with a reason. Categories in a label file that the crosswalk does
not know appear in the report as `unknown`. Nothing is silently dropped.

## Scoring rules

The code lives in `src/score.ts` (`exact-span-v1`).

- Normalization: NFKC, lower case, only letters and digits kept, whitespace
  collapsed (`nfkc-lower-alnum-v1`).
- Exact match: normalized equality. A prediction inside a gold span is **not** a
  match, and a gold span inside a prediction is **not** a match.
- One-to-one: each prediction can match one gold span, and each gold span can be
  matched once. Greedy in prediction order. Joining two answers into one string
  gives one false positive and two false negatives, not two matches.
- Counts: `tp` = matched span pairs, `fp` = predictions with no gold span,
  `fn` = gold spans with no prediction. Precision = tp/(tp+fp), recall =
  tp/(tp+fn), F1 = harmonic mean. Empty denominators give 0, never NaN.
- No gold and no prediction: the field is absent. It adds nothing to the counts
  and is not a correct answer.
- Aggregation: micro (counts summed over documents, then ratios) is the table.
  Macro F1 (mean over fields with a gold span or prediction) is in the report.
- Overlap: a separate metric, never the headline. Token Dice with threshold
  `0.8`, greedy one-to-one. It says two spans use the same words, not that the
  answer is right.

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

Default tests use fake extractors and fake OCR, need no API key and no network,
and download no OCR model. The OCR check is an opt-in integration test:

```
npm run test:ocr
```

That test needs tesseract and, on the first run, a 5 MB model download.

## Download the CUAD data

```
npm run fetch:data
```

The script pins one dataset commit, downloads `data/labels/CUAD_v1.json` and the
first 50 contracts, checks each file's size and sha256, and writes through a
`.part` file so an interrupted download is never used as input. It records what
it used in `data/labels/dataset.json` and `data/manifest.json`, so a score report
can name the exact revision and files.

To take a different number, pass a count. To repeat a download at a known
revision, set `CUAD_REVISION`:

```
node scripts/fetch-cuad.mjs 10
CUAD_REVISION=<sha> node scripts/fetch-cuad.mjs 50
```

Both data folders are in `.gitignore`, because the files are large.

## Run the pipeline over a folder

```
GEMINI_API_KEY=... npm run pipeline -- data/raw out/records
```

Each contract gives one record file named after the PDF. The run also writes
`run-report.json`, which holds:

- the full manifest (every document id the run was asked to process),
- counts and every failure with its error name and message,
- the provider, model, prompt hash and parameters,
- a map from opaque prompt id to document id.

The model sees `doc-<hash>`, not the contract file name. The map stays local.

## Score the records against CUAD

```
npm run score -- out/records data/labels/CUAD_v1.json
```

The command prints, in order:

1. one line per scored field with `tp`, `fp`, `fn`, precision, recall and F1,
   then the `ALL` total,
2. the macro F1 for exact and for overlap, then the end-to-end exact score,
3. the crosswalk status counts and the product fields CUAD does not benchmark,
4. coverage: input documents, processed, failed, missing outputs, stale records,
   documents with a gold label, matched and unmatched identities, scored
   documents, unscorable documents, duplicate keys, and label coverage per field,
5. the failures from the run report.

It also writes `score-report.json` next to the records. One report per run, so
the inputs can be reconstructed later.

Coverage rules:

- A record is scored only when exactly one label shares its key.
- A stale record (a file not in the run manifest) is reported and not scored.
- Two records with the same key are both unscorable; neither overwrites the
  other.
- Two labels with the same key make the record unscorable.
- A failed document or a missing output stays in the denominator and is listed.
  Failures never disappear to improve the table.
- Without a run report, the manifest is unknown and the report says so. A run
  report that exists but is not valid stops the command; it is not ignored.
- The `endToEnd` block counts every gold span in the manifest. A failed,
  missing, collided or unmatched document adds its gold spans as false
  negatives there, so a bad run cannot look better than it is.

## Report schema

`score-report.json` (schema version 1) holds:

```
schemaVersion, generatedAt, repository
dataset   { source, revision, labelsPath, labelsVersion, labelsSha256, filesRecorded }
taxonomy  { version, mapped[], review[], unsupported[], unknown[], unsupportedProductFields[] }
scoring   { version, normalization, exactRule, overlapRule, overlapThreshold, aggregation, macroRule, unit }
run       { manifestKnown, manifest[], model, provider, promptHash, promptHashSource, parameters }
coverage  { inputDocuments, processed, failed, missingOutputs[], staleRecords[],
            documentsWithGold, documentsWithMappedGold, matchedIdentities,
            unmatchedIdentities[], scoredDocuments, unscorable[], duplicate keys,
            labelCoverage[] }
fields    [{ field, tp, fp, fn, goldSpans, predictions, precision, recall, f1 }]
endToEnd { fields[], macroF1 }
overlap   { threshold, fields[], macroF1 }
macro     { exactF1, overlapF1 }
documents [{ documentId, goldTitle, exact[], overlap[] }]
failures  [{ documentId, error, message }]
```

No absolute paths and no API keys are written. `repository` and `dataset.revision`
read `unknown` when the caller or the downloader could not supply them.

## Real model metrics

No live model request is made by any test or by `npm run score`. To get real
metrics you must set `GEMINI_API_KEY`, run `npm run pipeline` over `data/raw`,
then `npm run score`. Without that, the repository has the evaluator but no live
model metrics.

The eval script `npm run eval -- data/raw 3` also calls Gemini. It is for a quick
look, not for scoring.

## Test fixtures

| File | What it holds |
| --- | --- |
| `clean.pdf` | One column, all six clause types |
| `scanned.pdf` | An image-only page with no text layer |
| `table.pdf` | A payment table plus clause text |
| `two-column.pdf` | Two independent text columns |
| `three-ways.pdf` | One termination clause in three wordings |

To build them again:

```
npm run fixtures
```
