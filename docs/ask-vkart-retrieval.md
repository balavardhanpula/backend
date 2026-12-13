# Ask VKart preview checks

Use the same Phase 5 preview for both repositories. The rank route accepts JSON as before.
With `Accept: application/x-ndjson` it sends ranking progress, a validation signal when model data starts arriving and a complete answer only after checking the selected SKUs. The browser discards incomplete replies. No model fragments go to the UI.

## Retrieval quality

Run `npm run catalog:eval -- --offline --mode=keyword --verbose` to create a temporary local MongoDB and import the catalog without credentials. Add `--holdout` to evaluate three close names and three unrelated queries separately. Recall@4 and MRR cover positive cases. The unrelated column counts correct empty results. These are retrieval metrics before ranking.

For live evaluation, set MONGO_URI and GEMINI_API_KEY on the preview backend and run `npm run catalog:eval -- --mode=all --verbose` and the same command with `--holdout`. A failed retrieval channel aborts the run. Compare the default AI_V2_RRF_K of 60 with 30 and 90, then AI_V2_VECTOR_MIN_SCORE of 0.55 with 0.50 and 0.60. Tune on the main fixtures. Reserve new unseen examples for a final check. Record false positives, latency and relevance before changing defaults. Keyword overlap can return unrelated candidates even with a higher vector cutoff.

The process caches query vectors for five minutes and first-turn candidate IDs and SKUs for 30 seconds, capped at 256 entries each. Restart to flush. Reused candidates pass fresh price, eligibility and stock checks. Sale and contextual searches bypass the candidate cache.

Group aiUsage records by trace across intent, embedding and ranking. Configure AI_INPUT_USD_PER_M, AI_OUTPUT_USD_PER_M and AI_EMBED_USD_PER_M with rates for the selected models. Output includes thinking. A null value means missing usage or pricing. Keep incomplete cost records separate from measured totals. The estimate excludes retries with no reported usage. Compare the same query set with cold and warm caches.

## Stage and roll back an index

1. Keep the current primary configuration. Create a separate Atlas index matching the existing filters and similarity, using path `embeddingShadow` and the target dimension. Set CATALOG_SHADOW_VECTOR_INDEX to its name.
2. In an isolated job set ACTIVE_EMBEDDING_SLOT=primary, EMBEDDING_SLOT=shadow and the target GEMINI_EMBEDDING_MODEL, EMBEDDING_DIM and EMBEDDING_REVISION. Run `node scripts/catalog/reindex.js --write` to populate the inactive field. This uses paid API calls when applicable. It skips current documents and guards against concurrent edits.
3. Repeat without --write to check coverage. Require zero missing, a ready Atlas index and passing live evaluations using that configuration. The verifier checks document coverage only.
4. Deploy the shadow configuration to preview API and import workers together. Catalog text changes invalidate both slots. Refresh and verify the inactive primary slot with the original model settings before rollback if edits have occurred. Use ACTIVE_EMBEDDING_SLOT=shadow and EMBEDDING_SLOT=primary for that job.
5. Roll back by restoring the original primary environment and restarting API and workers. Check both chat and similar products. Unversioned primary vectors are accepted only with gemini-embedding-001, 768 dimensions and revision 1.
