# clause-forge

Turns messy contract PDFs into clean JSON records, then compares those records
with CUAD labels.

For each contract, the pipeline reads the pages as text, sends the text to one
model through an `Extractor` adapter, and keeps the answer only if it matches
the fixed `DocumentRecord` shape. v1 handles six clause types: parties,
effective date, term, termination, governing law and payment terms.

Text comes from `unpdf`. A page with no text layer goes through one OCR pass
with `tesseract.js`.

## Read this first: the metric is exploratory

CUAD annotates **answer spans**: short contract quotes at character offsets that
a lawyer marked. A product record holds **one short text per field**, with no
offsets and no page reference. Those are different units.

So the score in this repository is an **exploratory text comparison**, not CUAD
span accuracy, not extraction accuracy, and not a validated benchmark result.
The code (`METRIC_STATUS`), the CLI, `score-report.json` and this file all say
`exploratory` for that reason.

What that means in practice:

- Every CUAD answer is kept as its own gold span. Two identical quotes at two
  offsets stay two spans.
- A field value is one prediction. A document with four gold party quotes can
  match at most one prediction, so recall is bounded per document.
- No prediction offset is compared with a CUAD offset, and no quote evidence or
  page reference is checked. If that changes, the metric can be renamed and the
  offsets must be proven to refer to the same canonical text.
- A correct but longer or shorter quote counts as a miss unless it is equal
  after normalization.

Follow-up design for an aligned benchmark mode: ask the model for a list of
answers per mapped category with a verbatim quote plus the page number, map each
quote back to the extracted document text, resolve repeated occurrences by the
documented first-match order, store the offsets, and only then score
offset-to-offset against CUAD. That mode needs a benchmark-only prediction shape
and product-schema review, so it is not implemented here.

## What the benchmark measures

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
not know appear as `unknown`. Nothing is silently dropped.

`tests/fixtures/cuad-categories-v1.json` pins the official 41 names (names only,
CC BY 4.0), with its origin and revision. The taxonomy test fails on a missing,
misspelled or unexpected name, so a dataset update cannot drift unnoticed.

## Scoring rules

The code lives in `src/score.ts` (`exact-text-span-v2`, status `exploratory`).

- Normalization: NFKC, lower case, only letters and digits kept, whitespace
  collapsed (`nfkc-lower-alnum-v1`).
- Exact match: normalized equality. A prediction inside a gold span is **not** a
  match, and a gold span inside a prediction is **not** a match.
- One-to-one: each prediction can match one gold span, and each gold span can be
  matched once. Greedy in prediction order. Joining two answers into one string
  gives one false positive and two false negatives, not two matches.
- Gold duplicates are kept: identical text at two offsets is two gold spans.
  Predictions are de-duplicated because a record has one value per field.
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

## Input status and the run report

A run writes `run-report.json` next to the records. It holds:

- `runId`, `startedAt`, `finishedAt`, and `manifestSha256`;
- the input mode (`directory` or `manifest`) and the manifest path when one was
  used;
- the manifest (one entry per unique document id);
- one `status` per manifest entry: `successful`, `failed` or `rejected`;
- preflight issues: `duplicate-id`, `output-collision`, `missing-input`,
  `not-a-pdf`;
- every failure with its error name and message;
- `outputs`: each written record file with its byte count and SHA-256;
- the provider, model, prompt hash, parameters, and the opaque prompt-id map.

The model sees `doc-<hash>`, not the contract file name. The map stays local.

`run-report.json` is a **local** artifact: it holds real document ids, local
paths and exception messages. The shareable artifact is `score-report.json`; see
"Output artifacts" below.

### Preflight

Before any model call, the run checks the input names:

- `foo.pdf` and `foo.PDF` share one document id, so both are **rejected** with
  `duplicate-id`.
- `A.pdf` and `a.pdf` have different ids but the same output file name on a
  case-insensitive disk, so both are rejected with `output-collision`.
- A named manifest input that is missing, or is not a PDF, is rejected too.

Rejected inputs are listed in the report and write no output, so a record can
never be overwritten by a later document. An older record with the same name is
left on disk, and the evaluator treats it as `stale`, not as this run's output.

## Score the records against CUAD

```
npm run score -- out/records data/labels/CUAD_v1.json
npm run score -- out/records data/labels/CUAD_v1.json --manifest data/manifest.json
npm run score -- out/records data/labels/CUAD_v1.json --legacy
```

The run report and its manifest decide which inputs belong to the run. A record
is scored only when all of these hold:

1. the run report is **valid** (schema 2 or newer, a `runId`, one status per
   manifest id, counts and outputs that agree with the statuses),
2. the record file is listed in the run's `outputs` and its bytes and
   `documentId` match the recorded hash,
3. exactly one CUAD label shares its key, and no other record shares that key.

Failing any of these, the input keeps an explicit status and is not scored.
Status precedence, highest first:

| Status | Meaning | Table | End-to-end |
| --- | --- | --- | --- |
| `rejected` | refused before processing | not scored | gold spans are false negatives |
| `failed` | current run reported an error | not scored | gold spans are false negatives |
| `mismatched` | record bytes differ from the run report | not scored | gold spans are false negatives |
| `stale` | record exists but the current run did not write it | not scored | gold spans are false negatives |
| `missing` | run says success, no record file | not scored | gold spans are false negatives |
| `ambiguous` | record or label identity is not unique | not scored | gold spans are false negatives |
| `unmatched` | current-run record has no CUAD label | not scored | no gold to count |
| `scored` | current-run record matched one label | scored | scored once |

End-to-end counts each gold document **once**, keyed by its normalised identity.
If two manifest entries map to one label, its spans enter the denominator once
and the duplicate label key is reported. Unmatched records and unmatched gold
labels are listed separately; neither is silently dropped.

Without a usable run report the command stops. `--legacy` scores the records on
disk as exploratory, non-authoritative input: the report says
`mode.legacy: true`, `manifestKnown: false`, and `endToEnd.authoritative: false`.
Legacy mode never turns invalid provenance into an authoritative result. With
neither a valid report nor any records, the command fails.

`--allow-provenance-mismatch` exists for local debugging only. It does not make
the result authoritative.

Unmatched inputs and unmatched gold labels are listed separately. `entries`
carries one status per manifest input, and `statusCounts` totals them.

## Output artifacts: shareable and local

The score command writes two files:

| File | Share? | Holds |
| --- | --- | --- |
| `score-report.json` | yes | metrics, statuses, counts, hashes, opaque ids |
| `score-report.local.json` | no | real document ids, gold titles, exception messages, prompt-id map |

The shareable report uses `doc-<hash>` ids for its manifest, coverage entries and
documents. It has no absolute paths, no contract or gold titles, no raw exception
messages, and no lookup maps. It does carry dataset revision, the labels hash,
sorted input hashes for the selected dataset files, and the taxonomy.

The local file exists only to debug a run. Do not paste it into an issue.

## Download the CUAD data

```
npm run fetch:data
```

The script pins one dataset commit and records it. For each file it:

- reads the size and every digest the dataset host lists (LFS SHA-256, and the
  git blob id from the file tree),
- downloads through a `.part` file, checks the size, and checks the digests,
- records the SHA-256 of the bytes it wrote.

A local file is reused only when the recorded revision is the requested one and
its bytes still match both the record and the host digests. A revision change
downloads again, even when the new file has the same size. A file the host gives
no digest for is recorded as a local identity hash, never as upstream
verification.

It writes `data/labels/dataset.json` (source, revision, per-file hashes and what
was verified) and `data/manifest.json` (the selected files with dataset paths and
hashes). Both data folders are in `.gitignore`.

To take a different number, pass a count. To repeat at a known revision, set
`CUAD_REVISION`:

```
npx tsx scripts/fetch-cuad.ts 10
CUAD_REVISION=<sha> npx tsx scripts/fetch-cuad.ts 50
```

## Run the pipeline

```
GEMINI_API_KEY=... npm run pipeline -- data/raw out/records
GEMINI_API_KEY=... npm run pipeline -- data/raw out/records data/manifest.json
```

With a dataset manifest, only the files that manifest selected enter the run, and
each one is checked against `dataset.json` and its local bytes first. A PDF left
over from an earlier count or revision is listed as unlisted and never runs. A
mismatch stops the run before anything is sent. Without a manifest, every PDF in
the folder is used and the report says `inputMode: directory`.

## Report schema

`score-report.json` (schema version 2) holds:

```
schemaVersion, generatedAt, repository
metric     { status: "exploratory", reason, unit, limitations[] }
scoring    { version, normalization, exactRule, overlapRule, overlapThreshold,
             aggregation, macroRule, endToEndRule, offsetRule }
mode       { authoritative, legacy, manifestKnown, inputMode, manifestSource?, note }
run        { runId, manifestKnown, manifestSha256, manifestOpaque[],
             model, provider, promptHash, promptHashSource, parameters, startedAt? }
dataset    { source, revision, labelsPath, labelsVersion, labelsSha256,
             recordedLabelsSha256, labelsCheck, filesRecorded, manifest? }
provenance { valid, problems[], notes[], hashes[], outputs{claimed,verified,missing,mismatched} }
taxonomy   { version, mapped[], review[], unsupported[], unknown[], spanTotals,
             unsupportedProductFields[] }
coverage   { authoritative, endToEndAuthoritative, manifestKnown, inputDocuments,
             processed, failed, rejected, missingOutputs[], staleRecords[],
             entries[], statusCounts, documentsWithGold, documentsWithMappedGold,
             matchedIdentities, unmatchedIdentities[], unmatchedGold[], unscorable[],
             scoredDocuments, duplicateRecordKeyCount, duplicateGoldKeyCount,
             labelCoverage[] }
fields     [{ field, tp, fp, fn, goldSpans, predictions, precision, recall, f1 }]
endToEnd   { fields[], macroF1, authoritative }
overlap    { threshold, fields[], macroF1 }
macro      { exactF1, overlapF1 }
documents  [{ documentId, goldTitle, exact[], overlap[] }]
failures   [{ documentId, error }]
```

`dataset.revision` and `repository` read `unknown` when the caller or the
downloader could not supply them.

## Real model metrics

No test and no `npm run score` calls a model. Without `GEMINI_API_KEY` and a
live run, this repository has the evaluator but no model-quality result. Even
with a live run, the metric stays **exploratory** (see the first section).

## Limits before production use

- **Gemini receives contract text.** The pipeline is **not** safe for
  confidential contracts. Use public or approved data only, and check the
  provider's data handling and retention terms first.
- The prompt sends an opaque document id, but it does not defend against
  prompt injection inside the contract text, and no test checks that.
- Records hold no evidence quotes and no page references, so a reviewer cannot
  check an answer against the page it came from.
- There is no human review step. Every field needs review before reliance.
- PDF size, page count and token limits are not enforced. A large contract can
  exceed the model context or the request timeout; the run records the failure
  and continues, but the document is then unscored.
- The pipeline has no redaction, no access control and no audit log.

These are required work before confidential or production use, not finished
features.

## Tests and CI

```
npm test
npm run typecheck
```

Default tests are deterministic and offline: fake extractors, fake OCR, no API
key, no network, no OCR model download. The OCR check is opt-in:

```
npm run test:ocr
```

That test needs tesseract and, on the first run, a 5 MB model download.

CI (`.github/workflows/ci.yml`) runs `npm ci`, `npm run typecheck` and
`npm test` on pushes to `main` and `eval-foundation`, and on pull requests that
target `main`. It never runs the OCR test or any live model command.

## Test fixtures

| File | What it holds |
| --- | --- |
| `clean.pdf` | One column, all six clause types |
| `scanned.pdf` | An image-only page with no text layer |
| `table.pdf` | A payment table plus clause text |
| `two-column.pdf` | Two independent text columns |
| `three-ways.pdf` | One termination clause in three wordings |
| `cuad-sample.json` | Two span-labelled CUAD documents |
| `cuad-categories-v1.json` | The 41 official CUAD category names |

To build the PDFs again:

```
npm run fixtures
```
