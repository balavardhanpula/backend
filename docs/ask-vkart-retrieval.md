# Ask VKart preview checks

Use the same Phase 7 preview for both repositories. The rank route accepts JSON as before.
With `Accept: application/x-ndjson` it sends ranking progress, a validation signal when model data starts arriving and a complete answer only after checking the selected SKUs. The browser discards incomplete replies. No model fragments go to the UI.

## Retrieval quality

Run `npm run catalog:eval -- --offline --mode=keyword --verbose` to create a temporary local MongoDB and import the catalog without credentials. Add `--holdout` to evaluate 26 reserved queries separately. Hit@4 and MRR cover positive cases. The unrelated column counts correct empty results. These are retrieval metrics before ranking.

For live evaluation, set MONGO_URI and GEMINI_API_KEY on the preview backend and run `npm run catalog:eval -- --mode=all --verbose` and the same command with `--holdout`. A failed retrieval channel aborts the run. Compare the default AI_V2_RRF_K of 60 with 30 and 90, then AI_V2_VECTOR_MIN_SCORE of 0.55 with 0.50 and 0.60. Tune on the main fixtures. Reserve new unseen examples for a final check. Record false positives, latency and relevance before changing defaults. Keyword overlap can return unrelated candidates even with a higher vector cutoff.

The process caches query vectors for five minutes and first-turn candidate IDs and SKUs for 30 seconds, capped at 256 entries each. Restart to flush. Reused candidates pass fresh price, eligibility and stock checks. Sale and contextual searches bypass the candidate cache.

Group aiUsage records by trace across intent, embedding and ranking. Configure AI_INPUT_USD_PER_M, AI_OUTPUT_USD_PER_M and AI_EMBED_USD_PER_M with rates for the selected models. Output includes thinking. A null value means missing usage or pricing. Keep incomplete cost records separate from measured totals. The estimate excludes retries with no reported usage. Compare the same query set with cold and warm caches.

## Stage and roll back an index

1. Keep the current primary configuration. Create a separate Atlas index matching the existing filters and similarity, using path `embeddingShadow` and the target dimension. Set CATALOG_SHADOW_VECTOR_INDEX to its name.
2. In an isolated job set ACTIVE_EMBEDDING_SLOT=primary, EMBEDDING_SLOT=shadow and the target GEMINI_EMBEDDING_MODEL, EMBEDDING_DIM and EMBEDDING_REVISION. Run `node scripts/catalog/reindex.js --write` to populate the inactive field. This uses paid API calls when applicable. It skips current documents and guards against concurrent edits.
3. Repeat without --write to check coverage. Require zero missing, a ready Atlas index and passing live evaluations using that configuration. The verifier checks document coverage only.
4. Deploy the shadow configuration to preview API and import workers together. Catalog text changes clear the inactive slot. Admin edits keep the active vector until the refresh job replaces it. Refresh and verify the inactive primary slot with the original model settings before rollback if edits have occurred. Use ACTIVE_EMBEDDING_SLOT=shadow and EMBEDDING_SLOT=primary for that job.
5. Roll back by restoring the original primary environment and restarting API and workers. Check both chat and similar products. Unversioned primary vectors are accepted only with gemini-embedding-001, 768 dimensions and revision 1.

## Phase 7 quality checks

The pull request workflow already runs Jest. The new aiQuality suite imports 264 catalog items into temporary MongoDB and checks 139 labelled development queries. The separate 26-query file has 20 new queries and the six earlier calibration examples. Keep its results out of tuning. The split is by query, so products can recur.

- Run `node scripts/catalog/eval-answers.js` for the offline report. It uses keyword retrieval, the real chat filters and two-stage answer assembly with no generated rankings. Offline results describe fallback behavior.
- Append `--live` to test the shared Gemini provider and hybrid retrieval using GEMINI_API_KEY and MONGO_URI on a preview catalog. The live run can incur charges. It uses the base catalog without sale or personalisation, with in-memory handover between stages. Run it against an unchanged preview dataset with the labelled SKUs. Append `--holdout` only for a reserved evaluation.
- Retrieval uses the labelled filters. The independent chat path receives the shopper text with any implicit numeric limits written out. The reference run returned an expected product in the first four for 123 of 127 positive searches in each path. The first card matched for 112. Ten of 12 negative searches correctly returned nothing. Keep the list of misses for manual review. These scores do not measure live Gemini performance.
- CI flags changes to reference counts. A drop of more than one positive hit per metric, any drop in correct empty answers, unavailable retrieval or any failed card audit fails the check. Update baselines only after reviewing changes to fixtures, catalog and ranking.
- The card audit checks SKU identity, title, brand, price and the displayed reason against catalog fields. It counts stock, availability, applicable price limits, RAM, battery, brand, mobile category and 5G constraints. It does not judge every sentence of review advice. Inspect generated rankings and comparison answers separately.

## Admin monitoring

Open Store overview with Settings read permission or a super admin account. Select 7, 30 or 90 days and use the refresh button on Ask VKart. The API uses MongoDB percentile aggregation and requires MongoDB 7 or later. The metric collection has a 90-day TTL index. Ensure the indexes are provisioned on deployments with automatic index creation disabled.

The panel counts Gemini calls made by chat and ranking, including retry attempts. It excludes catalog imports, listing search parsing and the evaluation runner. Token totals cover calls with reported usage. Cost estimates cover calls with both usage and configured pricing. Check the coverage counts before comparing totals.

First cards measure server time through the initial product response. Completed answers measure from the original request through ranking, including the client's delay between stages. These are approximate server-side percentiles. Client rendering time is excluded. A request can fail at multiple stages and still return products. A genuine empty result, an incomplete search and a disconnected client have separate counters. Feedback totals count signed votes in the selected period. The metrics store contains no prompts, generated text, product IDs, account details or rank tokens.
