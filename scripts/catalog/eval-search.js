import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import mongoose from "mongoose";
import dotenv from "dotenv";
import { embedding } from "../../services/gemini.js";
import { hybridSearch, sanitizeIntent, MAX_RESULTS } from "../../services/aiSearch.js";

// Retrieval quality for the catalog Ask VKart search.
//
//   node scripts/catalog/eval-search.js [--mode=all|keyword|vector|hybrid] [--verbose]
//
// Each case in tests/fixtures/catalog-search-eval.json gives a query, the filters the intent
// step should extract, and the products that count as a correct answer. Prints, per mode:
//   Recall@4 - share of cases with at least one expected product in the top 4
//   MRR      - mean of 1 / rank of the first expected product (0 when none in the top 10)
// Needs MONGO_URI, GEMINI_API_KEY and the Atlas index catalog_v2_vector.

dotenv.config();

const here = path.dirname(fileURLToPath(import.meta.url));
const CASES = JSON.parse(
  fs.readFileSync(
    path.join(
      here,
      process.argv.includes("--holdout")
        ? "../../tests/fixtures/catalog-search-holdout.json"
        : "../../tests/fixtures/catalog-search-eval.json"
    ),
    "utf8"
  )
);
const args = process.argv.slice(2);
const modeArg = args.find((a) => a.startsWith("--mode="))?.split("=")[1] || "all";
const MODES = modeArg === "all" ? ["keyword", "vector", "hybrid"] : [modeArg];
const verbose = args.includes("--verbose");

const embed = (text) => embedding(text, "RETRIEVAL_QUERY");
async function main() {
  let mongo;
  if (args.includes("--offline")) {
    if (modeArg !== "keyword") throw Error("Offline evaluation requires --mode=keyword");
    const { MongoMemoryServer } = await import("mongodb-memory-server");
    const { loadProducts } = await import("./lib.js");
    const { runImport } = await import("./import.js");
    const { default: Product } = await import("../../models/CatalogProduct.js");
    mongo = await MongoMemoryServer.create();
    await mongoose.connect(mongo.getUri());
    await Product.syncIndexes();
    const stats = await runImport({ entries: loadProducts(), status: "active", log: () => {} });
    if (stats.failed) throw Error("Import failed");
    console.log(stats.created, "products");
  } else {
    if (!process.env.MONGO_URI || (modeArg !== "keyword" && !process.env.GEMINI_API_KEY))
      throw Error("Missing evaluation credentials");
    await mongoose.connect(process.env.MONGO_URI);
  }
  const rows = [];
  for (const mode of MODES) {
    let positives = 0;
    const start = Date.now();
    let hits = 0;
    let rr = 0;
    const byType = {};
    for (const c of CASES) {
      const intent = sanitizeIntent({ query: c.query, ...(c.filters || {}) }, c.query);
      const { products, unavailable, degraded } = await hybridSearch(intent, { embed, mode });
      if (unavailable || degraded) throw Error(mode + " retrieval unavailable");
      const slugs = products.map((p) => p.slug);
      const rank = slugs.findIndex((s) => c.expected.includes(s)) + 1;
      const hit = c.expected.length ? rank > 0 && rank <= MAX_RESULTS : !slugs.length;
      if (c.expected.length) positives++;
      hits += hit && c.expected.length ? 1 : 0;
      rr += rank > 0 ? 1 / rank : 0;
      byType[c.type] = byType[c.type] || { n: 0, hits: 0 };
      byType[c.type].n += 1;
      byType[c.type].hits += hit && c.expected.length ? 1 : 0;
      if (verbose)
        console.log(
          `${mode.padEnd(7)} ${hit ? "✓" : "✗"} rank ${rank || "-"}  ${c.query}  →  ${slugs.slice(0, 4).join(", ")}`
        );
    }
    rows.push({
      mode,
      meanMs: Math.round((Date.now() - start) / CASES.length),
      "Recall@4": `${((hits / positives) * 100).toFixed(1)}%`,
      MRR: (rr / positives).toFixed(3),
      ...Object.fromEntries(Object.entries(byType).map(([t, v]) => [t, `${v.hits}/${v.n}`])),
    });
  }
  console.log(`\n${CASES.length} cases`);
  console.table(rows);
  await mongoose.disconnect();
  await mongo?.stop();
}

main().catch((err) => {
  console.error("Eval failed:", err);
  process.exit(1);
});
