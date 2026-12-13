import { vectors } from "./gemini.js";
import CatalogProduct from "../models/CatalogProduct.js";
import { buildSearchText } from "../scripts/catalog/lib.js";

// Mark in the same write as the admin edit. Stock-only changes don't affect the text.
// The active vector stays until the refresh replaces it, so the product never drops out of
// vector search. The inactive slot can't be refreshed here: clear it so reindex rebuilds it.
export function invalidateEmbedding(product) {
  const text = buildSearchText(product);
  if (product.searchText === text) return;
  product.searchText = text;
  const inactive = vectors.path === "embedding" ? "embeddingShadow" : "embedding";
  for (const field of [inactive, inactive + "Version"]) {
    product[field] = undefined;
    product.markModified(field);
  }
  product.embeddingPending = true;
}

// The document itself is the durable queue. An overlapping edit wins over an old API response.
export async function refreshEmbeddings(embed) {
  const pending = await CatalogProduct.find(
    { embeddingPending: true, status: { $ne: "archived" } },
    { searchText: 1 }
  )
    .sort({ updatedAt: 1 })
    .limit(10)
    .lean();
  for (const { _id, searchText } of pending) {
    try {
      const vector = await embed(searchText, "RETRIEVAL_DOCUMENT");
      if (
        vector.length !== Number(process.env.EMBEDDING_DIM || 768) ||
        !vector.every(Number.isFinite)
      )
        throw new Error("Invalid embedding");
      await CatalogProduct.updateOne(
        { _id, searchText, embeddingPending: true },
        {
          $set: {
            [vectors.path]: vector,
            [vectors.stamp]: vectors.version,
            embeddingUpdatedAt: new Date(),
          },
          $unset: { embeddingPending: 1 },
        },
        { timestamps: false }
      );
    } catch (err) {
      console.warn("[catalog] embedding refresh deferred", String(_id), err.message);
    }
  }
}

export function startEmbeddingRefresh(embed) {
  if (!process.env.GEMINI_API_KEY) return;
  const run = async () => {
    try {
      await refreshEmbeddings(embed);
    } catch (err) {
      console.warn("[catalog] embedding queue unavailable", err.message);
    } finally {
      setTimeout(run, 60000).unref();
    }
  };
  void run();
}
