import CatalogProduct from "../models/CatalogProduct.js";
import { visibleStatuses, toCard, applySale } from "./catalog.service.js";
import { selectVariant } from "./aiEligibility.js";
import { toChatProduct } from "./aiSearch.js";
import { compareVariants } from "./aiComparison.js";
import { priceTradeoff } from "./aiRecommendations.js";

// Resolve only storefront records. Prices, options and stock are never taken from chat history.
export async function resolveSelection(items, question, sale) {
  const products = await CatalogProduct.find(
    { slug: { $in: items.map((i) => i.slug) }, status: { $in: visibleStatuses() }, inStock: true },
    { embedding: 0, embeddingShadow: 0, description: 0, specs: 0, source: 0, reviews: 0 }
  ).lean();
  const docs = [];
  const cards = [];
  for (const item of items) {
    const p = products.find((d) => d.slug === item.slug);
    if (!p) return null;
    const sku = item.sku || toCard(p).sku;
    const doc = selectVariant(p, {}, sale, sku);
    if (!doc) return null;
    docs.push(doc);
    const card = toChatProduct(doc);
    card.choices = applySale(p, sale)
      .product.variants.filter((v) => v.stock > 0 && v.keySpecs?.available !== false)
      .map((v) => ({ sku: v.sku, options: v.options, price: v.price }));
    cards.push(card);
  }
  const { comparison, ...response } = compareVariants(question, docs);
  if (docs.length === 2) response.points.push(...priceTradeoff(docs, question));
  if (docs.length === 1) {
    const d = docs[0];
    if (/warranty/i.test(question))
      response.points.push(d.warranty || "Warranty information is unavailable.");
    if (/return/i.test(question))
      response.points.push(d.returnPolicy || "Check the return terms on your order.");
    if (/stock|available/i.test(question))
      response.points.push("This variant is currently in stock.");
  }
  const category = docs.every((d) => d.category === docs[0].category) ? docs[0].category : null;
  return {
    products: cards,
    structured: {
      outcome: "comparison",
      response,
      comparison,
      search: { query: category || "products", category },
    },
  };
}
