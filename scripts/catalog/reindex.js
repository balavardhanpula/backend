import mongoose from "mongoose";
import { pathToFileURL } from "node:url";
import CatalogProduct from "../../models/CatalogProduct.js";
import { embedding, vectors } from "../../services/gemini.js";

// Run against an inactive slot. Never replace a vector if the catalog changed mid-request.
export async function reindex(config, encode, { verify = false } = {}) {
  const stats = { ready: 0, written: 0, missing: 0 };
  const cursor = CatalogProduct.find({ status: { $ne: "archived" } })
    .select("searchText " + config.stamp + " +" + config.path)
    .lean()
    .cursor();
  for await (const doc of cursor) {
    if (
      config.accepts(doc) &&
      doc[config.path]?.length === config.dimensions &&
      doc[config.path].every(Number.isFinite)
    ) {
      stats.ready++;
      continue;
    }
    if (verify || !doc.searchText) {
      stats.missing++;
      continue;
    }
    const values = await encode(doc.searchText);
    if (
      !Array.isArray(values) ||
      values.length !== config.dimensions ||
      !values.every(Number.isFinite)
    )
      throw Error("Invalid vector");
    const result = await CatalogProduct.updateOne(
      { _id: doc._id, searchText: doc.searchText },
      { $set: { [config.path]: values, [config.stamp]: config.version } },
      { timestamps: false }
    );
    if (result.matchedCount) stats.written++;
    else stats.missing++;
  }
  return stats;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const verify = !process.argv.includes("--write");
  if (
    !verify &&
    (!process.env.EMBEDDING_SLOT ||
      process.env.EMBEDDING_SLOT === process.env.ACTIVE_EMBEDDING_SLOT ||
      !["primary", "shadow"].includes(process.env.ACTIVE_EMBEDDING_SLOT))
  )
    throw Error("Set distinct target EMBEDDING_SLOT and ACTIVE_EMBEDDING_SLOT");
  await mongoose.connect(process.env.MONGO_URI);
  try {
    const stats = await reindex(vectors, (text) => embedding(text, "RETRIEVAL_DOCUMENT"), {
      verify,
    });
    console.log(vectors.index, vectors.version, stats);
    if (stats.missing) process.exitCode = 1;
  } finally {
    await mongoose.disconnect();
  }
}
