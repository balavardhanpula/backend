import fs from "node:fs";
import Product from "../../models/CatalogProduct.js";
import { chatTurn, rankStoredTurn, hybridSearch, sanitizeIntent } from "../../services/aiSearch.js";

// These constraints must be in the shopper's message, not silently given to the chat parser.
export function question(c) {
  const f = c.filters || {};
  return [
    c.query,
    f.maxPrice && !c.query.includes("₹") ? "up to ₹" + f.maxPrice : "",
    f.minBatteryMah && !/mah/i.test(c.query) ? f.minBatteryMah + " mAh" : "",
  ]
    .filter(Boolean)
    .join(" ");
}
export const casesFor = (split) =>
  JSON.parse(
    fs.readFileSync(
      new URL("../../tests/fixtures/catalog-search-" + split + ".json", import.meta.url),
      "utf8"
    )
  );
const labels = {
  chip: "Chip",
  processor: "Processor",
  ramGB: "RAM (GB)",
  storageGB: "Storage (GB)",
  batteryMah: "Battery (mAh)",
  is5G: "5G",
  refreshRateHz: "Refresh rate (Hz)",
  mainCameraMP: "Main camera (MP)",
  displayInch: "Display (inches)",
};

// Independent check against source SKUs, never the answer's own filters or price.
export function audit(card, doc, f = {}) {
  const v = doc?.variants.find((item) => item.sku === card.sku);
  if (!v || String(doc._id) !== String(card._id)) return { unsupported: true, violation: true };
  const specs = { ...doc.keySpecs, ...v.keySpecs };
  const facts = new Set(
    Object.entries(specs)
      .filter(([, value]) => ["string", "number", "boolean"].includes(typeof value))
      .map(([k, value]) => {
        const spaced = k.replace(/([a-z])([A-Z])/g, "$1 $2");
        const label = labels[k] || spaced.charAt(0).toUpperCase() + spaced.slice(1);
        return label + ": " + (value === true ? "Yes" : value === false ? "No" : value);
      })
  );
  const unsupported =
    card.title !== doc.title ||
    card.price !== v.price ||
    card.brand !== doc.brand ||
    (!!card.reason && !card.reason.split(" · ").every((x) => facts.has(x)));
  const violation =
    (f.category === "mobiles" && doc.category !== "mobiles") ||
    !(v.stock > 0) ||
    v.keySpecs?.available === false ||
    doc.status === "archived" ||
    (f.maxPrice != null && v.price > f.maxPrice) ||
    (f.minPrice != null && v.price < f.minPrice) ||
    !!(f.minBatteryMah && !(specs.batteryMah >= f.minBatteryMah)) ||
    !!(f.minRamGB && !(specs.ramGB >= f.minRamGB)) ||
    !!(f.brand && doc.brand !== f.brand) ||
    !!(f.is5G && specs.is5G !== true);
  return { unsupported, violation };
}
export async function evaluate(cases, makeAi) {
  const docs = await Product.find(
    {},
    { slug: 1, category: 1, title: 1, status: 1, brand: 1, variants: 1, keySpecs: 1 }
  ).lean();
  const catalog = new Map(docs.map((d) => [d.slug, d]));
  const totals = {
    queries: cases.length,
    positive: 0,
    negative: 0,
    retrievalHit4: 0,
    finalHit4: 0,
    firstChoice: 0,
    correctEmpty: 0,
    cards: 0,
    violations: 0,
    unsupported: 0,
    unavailable: 0,
    unranked: 0,
    degraded: 0,
  };
  const misses = [];
  for (const c of cases) {
    if (c.expected.some((slug) => !catalog.has(slug)))
      throw Error("Missing labelled product for " + c.query);
    const ai = makeAi();
    const raw = await hybridSearch(sanitizeIntent({ query: c.query, ...c.filters }, c.query), {
      mode: ai.retrievalMode,
      embed: ai.embed,
    });
    if (raw.unavailable || raw.degraded) totals.degraded++;
    let saved;
    const store = {
      save: async (value) => {
        saved = value;
        return "local";
      },
      load: async () => saved,
    };
    const initial = await chatTurn(question(c), [], ai, { store });
    const answer = initial.rank ? await rankStoredTurn(initial.rank.token, ai, store) : initial;
    const cards = answer.products;
    const outcome = answer.structured.outcome;
    const failed = ["unavailable", "incomplete"].includes(outcome);
    if (failed) totals.unavailable++;
    if (outcome === "unranked") totals.unranked++;
    const relevant = (p) => c.expected.includes(p.slug);
    if (c.expected.length) {
      totals.positive++;
      if (raw.products.slice(0, 4).some(relevant)) totals.retrievalHit4++;
      if (cards.slice(0, 4).some(relevant)) totals.finalHit4++;
      else misses.push(c.query);
      if (cards.length && relevant(cards[0])) totals.firstChoice++;
    } else {
      totals.negative++;
      if (!failed && !cards.length && outcome === "no_match") totals.correctEmpty++;
      else misses.push(c.query);
    }
    for (const card of cards) {
      totals.cards++;
      const { unsupported, violation } = audit(card, catalog.get(card.slug), c.filters);
      if (unsupported) totals.unsupported++;
      if (violation) totals.violations++;
      if (unsupported || violation)
        console.warn("Review fixture", c.query, card.slug, { unsupported, violation });
    }
  }
  return { totals, misses };
}
