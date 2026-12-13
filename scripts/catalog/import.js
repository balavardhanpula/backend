import path from "path";
import { fileURLToPath } from "url";
import mongoose from "mongoose";
import dotenv from "dotenv";
import { GoogleGenAI } from "@google/genai";
import { embedding, vectors } from "../../services/gemini.js";
import CatalogProduct from "../../models/CatalogProduct.js";
import { syncRatings } from "../../services/catalog.ratings.js";
import {
  loadProducts,
  validateCatalog,
  withStock,
  derive,
  buildSearchText,
  contentHash,
} from "./lib.js";

// Imports data/catalog/*/*.json into the catalog_products collection.
//
//   node scripts/catalog/import.js [--dry-run] [--no-embed] [--force] [--category=mobiles] [--status=active]
//
// --dry-run   validate and print what would change, write nothing
// --no-embed  upsert documents without calling Gemini (embeddings can be filled on a later run)
// --force     re-import and re-embed even when the content hash is unchanged
// --status    override the status stored in the files (they are all "draft")
//
// Safe to re-run: unchanged products (same content hash, embedding present) are skipped.
// Run scripts/catalog/images.js first so media items carry S3 keys instead of the brands' URLs.

dotenv.config();

const DEFAULT_STOCK = Number(process.env.CATALOG_DEFAULT_STOCK || 50);
const BATCH_DELAY = 100;
const MAX_RETRIES = 5;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function makeEmbedder(apiKey = process.env.GEMINI_API_KEY) {
  const client = new GoogleGenAI({ apiKey });
  return async (text) => {
    for (let attempt = 0; ; attempt++) {
      try {
        return await embedding(text, "RETRIEVAL_DOCUMENT", { client });
      } catch (err) {
        if (!String(err.message).includes("429") || attempt >= MAX_RETRIES) throw err;
        await sleep(1000 * (attempt + 1));
      }
    }
  };
}

/**
 * Upserts every catalog file. `embed` is injected so tests can run without Gemini.
 * Returns counts: { created, updated, skipped, embedded, failed }.
 */
export async function runImport({
  entries,
  embed = null,
  dryRun = false,
  force = false,
  status = null,
  log = console.log,
}) {
  const stats = { created: 0, updated: 0, skipped: 0, embedded: 0, failed: 0 };
  const existing = new Map(
    (
      await CatalogProduct.find(
        {},
        {
          slug: 1,
          contentHash: 1,
          searchText: 1,
          embeddingUpdatedAt: 1,
          embeddingVersion: 1,
          embeddingShadowVersion: 1,
        }
      ).lean()
    ).map((p) => [p.slug, p])
  );

  for (const { file, doc: raw } of entries) {
    const doc = withStock(status ? { ...raw, status } : raw, DEFAULT_STOCK);
    const hash = contentHash(doc);
    const prev = existing.get(doc.slug);
    const searchText = buildSearchText(doc);
    // Only the search text is embedded, so image or stock changes don't cost a Gemini call.
    const needsEmbed =
      embed &&
      (force ||
        !prev?.embeddingUpdatedAt ||
        !vectors.accepts(prev) ||
        (vectors.path === "embedding" && !prev.embeddingVersion && prev.embeddingShadowVersion) ||
        prev.searchText !== searchText);

    if (prev && prev.contentHash === hash && !force && !needsEmbed) {
      stats.skipped++;
      continue;
    }
    if (dryRun) {
      log(`[dry-run] ${prev ? "update" : "create"} ${doc.slug}`);
      stats[prev ? "updated" : "created"]++;
      continue;
    }

    const update = { ...doc, ...derive(doc), searchText, contentHash: hash };
    try {
      if (needsEmbed) {
        update[vectors.stamp] = vectors.version;
        update[vectors.path] = await embed(update.searchText);
        update.embeddingUpdatedAt = new Date();
        stats.embedded++;
        await sleep(embed.delay ?? BATCH_DELAY);
      }
      const write = { $set: update };
      if (needsEmbed) write.$unset = { embeddingPending: 1 };
      else if (prev?.searchText !== searchText) {
        write.$unset = { embeddingUpdatedAt: 1 };
        update.embeddingPending = true;
      }
      if (prev?.searchText !== searchText) {
        write.$unset ??= {};
        for (const field of ["embedding", "embeddingShadow"])
          if (!needsEmbed || vectors.path !== field) {
            write.$unset[field] = 1;
            write.$unset[field + "Version"] = 1;
          }
      }
      await CatalogProduct.updateOne({ slug: doc.slug }, write, {
        upsert: true,
        runValidators: true,
      });
      stats[prev ? "updated" : "created"]++;
    } catch (err) {
      stats.failed++;
      log(`[ERROR] ${file}: ${err.message}`);
    }
  }
  return stats;
}

async function main() {
  const args = process.argv.slice(2);
  const flag = (name) => args.includes(`--${name}`);
  const value = (name) => args.find((a) => a.startsWith(`--${name}=`))?.split("=")[1];
  const dryRun = flag("dry-run");
  const noEmbed = flag("no-embed");

  const entries = loadProducts(undefined, { category: value("category") });
  const errors = validateCatalog(entries);
  if (errors.length) {
    console.error(`[ERROR] ${errors.length} validation error(s):\n  ${errors.join("\n  ")}`);
    process.exit(1);
  }
  console.log(`[INFO] ${entries.length} product files valid.`);

  if (!process.env.MONGO_URI) {
    console.error("Error: Missing MONGO_URI.");
    process.exit(1);
  }
  if (!noEmbed && !dryRun && !process.env.GEMINI_API_KEY) {
    console.error("Error: Missing GEMINI_API_KEY (or pass --no-embed).");
    process.exit(1);
  }

  await mongoose.connect(process.env.MONGO_URI);
  console.log("[INFO] MongoDB Connected.");
  await CatalogProduct.syncIndexes();

  const stats = await runImport({
    entries,
    embed: noEmbed || dryRun ? null : makeEmbedder(),
    dryRun,
    force: flag("force"),
    status: value("status") || null,
  });
  console.log("[INFO] Done.", stats);
  if (!dryRun) console.log(`[INFO] Ratings updated for ${await syncRatings()} products.`);
  if (!dryRun && process.env.REDIS_URL && (stats.created || stats.updated)) {
    // Drop cached /api/v2 responses so the shop shows the new data straight away
    const { default: redis, invalidatePattern } = await import("../../utils/redis.js");
    await invalidatePattern("catalog:*");
    redis.disconnect();
    console.log("[INFO] Cleared the catalog API cache.");
  }
  await mongoose.disconnect();
  process.exit(stats.failed ? 1 : 0);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  main().catch((err) => {
    console.error("Critical Script Failure:", err);
    process.exit(1);
  });
}
