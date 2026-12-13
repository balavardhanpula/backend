import CatalogReview from "../models/CatalogReview.js";

const inr = (n) => "₹" + n.toLocaleString("en-IN");
const topics = {
  battery: /battery|charge life/i,
  camera: /camera|photos?/i,
  performance: /performance|speed|lag|slow|fast/i,
  fit: /\bfit\b|size|comfort/i,
  display: /screen|display/i,
  audio: /sound|audio|bass/i,
  durability: /quality|durable|broke|broken/i,
  delivery: /delivery|packaging/i,
};

// The storefront aggregate includes samples. Only published, delivered-order reviews
// belong here. Give Gemini counts and topic names, never shopper text or identifiers.
export async function reviewEvidence(docs) {
  const evidence = new Map();
  const rows = CatalogReview.find({
    productId: { $in: docs.map((d) => d._id) },
    status: "published",
    orderId: { $ne: null },
  })
    .select("productId stars title body")
    .lean()
    .cursor();
  for await (const row of rows) {
    const id = String(row.productId);
    const e = evidence.get(id) || { count: 0, sum: 0, high: 0, low: 0, mentions: {} };
    e.count++;
    e.sum += row.stars;
    if (row.stars >= 4) e.high++;
    if (row.stars <= 2) e.low++;
    for (const [topic, pattern] of Object.entries(topics)) {
      if (!pattern.test(row.title + " " + row.body)) continue;
      const hits = (e.mentions[topic] ??= { total: 0, low: 0, high: 0 });
      hits.total++;
      if (row.stars <= 2) hits.low++;
      if (row.stars >= 4) hits.high++;
    }
    evidence.set(id, e);
  }
  return evidence;
}

export function reviewSummary(e, chosen) {
  if (!e) return null;
  const sentences = [
    (e.sum / e.count).toFixed(1) +
      "/5 from " +
      e.count +
      " verified " +
      (e.count === 1 ? "review." : "reviews."),
  ];
  if (e.count < 3) sentences.push("Too few reviews to establish a pattern.");
  else {
    sentences.push(e.high + " rated 4–5 stars and " + e.low + " rated 1–2.");
    const recurring = Object.entries(e.mentions).filter(([, m]) => m.total >= 2);
    // Include recurring concerns even when the model only selected positive themes.
    recurring.sort(
      ([a, x], [b, y]) =>
        y.low - x.low || Number(b === chosen) - Number(a === chosen) || y.total - x.total
    );
    for (const [topic, m] of recurring.slice(0, 2)) {
      sentences.push(m.total + " mention " + topic + " (" + m.high + " high, " + m.low + " low).");
    }
  }
  return sentences.join(" ");
}

const metrics = [
  ["refreshRateHz", "refresh rate", " Hz", /gaming|game|refresh/i],
  ["ramGB", "RAM", " GB", /gaming|ram|coding|multitask/i],
  ["storageGB", "storage", " GB", /storage|space/i],
  ["batteryMah", "battery capacity", " mAh", /battery|long lasting/i],
  ["batteryHours", "rated battery life", " h", /battery|long lasting/i],
  ["mainCameraMP", "main camera resolution", " MP", /camera|photo/i],
  ["chargingW", "charging power", " W", /charging/i],
  ["weightG", "weight", " g", /light|weight/i, -1],
  ["weightKg", "weight", " kg", /light|weight/i, -1],
];

function comparable(docs, query) {
  return metrics
    .filter(([key]) => docs.every((d) => Number.isFinite(d.keySpecs?.[key]) && d.keySpecs[key] > 0))
    .sort((a, b) => Number(b[3].test(query)) - Number(a[3].test(query)));
}

export function priceTradeoff(docs, query) {
  if (docs.length !== 2 || docs[0].category !== docs[1].category) return [];
  const [low, high] = docs.slice().sort((a, b) => a.priceRange.min - b.priceRange.min);
  const gap = high.priceRange.min - low.priceRange.min;
  const diff = comparable(docs, query).filter(([k]) => high.keySpecs[k] !== low.keySpecs[k]);
  const points = [
    gap
      ? high.title + " costs " + inr(gap) + " more than " + low.title + "."
      : "Both variants cost the same.",
  ];
  for (const [key, label, unit] of diff.slice(0, 3)) {
    points.push(
      high.title +
        " has " +
        high.keySpecs[key] +
        unit +
        " " +
        label +
        " versus " +
        low.keySpecs[key] +
        unit +
        "."
    );
  }
  if (!diff.length) points.push("The listed specifications don’t establish a measurable upgrade.");
  return points;
}

export function annotate(
  cards,
  docs,
  intent,
  evidence,
  selectedTopics = {},
  preferences = [],
  ranked = true
) {
  const byId = new Map(docs.filter(Boolean).map((d) => [String(d._id), d]));
  const ordered = cards.map((c) => byId.get(c._id));
  const cheap = Math.min(...cards.map((c) => c.price));
  const same = ordered.every((d) => d.category === ordered[0].category);
  const fields = same ? comparable(ordered, intent.query) : [];
  const relevant = fields.filter((f) => f[3].test(intent.query));
  const criteria = (relevant.length ? relevant : fields).slice(0, 3);
  const valueScores = cards.map((card, i) => {
    const d = ordered[i];
    const e = evidence.get(card._id);
    const review = reviewSummary(e, selectedTopics[card._id]);
    const benefits = [],
      tradeoffs = [];
    if (intent.maxPrice != null) benefits.push("Within your " + inr(intent.maxPrice) + " limit");
    if (intent.brand === card.brand || intent.preferredBrand === card.brand)
      benefits.push("Matches your brand choice");
    if (preferences.some((p) => p.category === card.category && p.brand === card.brand))
      benefits.push("Brand you recently viewed");
    if (cheap < card.price) tradeoffs.push(inr(card.price - cheap) + " above the lowest pick");
    const scores = criteria.map(([k, label, unit, pattern, direction = 1]) => {
      const values = ordered.map((o) => o.keySpecs[k]);
      const max = Math.max(...values),
        min = Math.min(...values),
        v = d.keySpecs[k];
      const best = direction === 1 ? max : min;
      if (pattern.test(intent.query) || min !== max) {
        const detail = label + " " + v + unit;
        if (best === v) benefits.push(detail);
        else tradeoffs.push(detail + " vs " + best + unit);
      }
      return direction === 1 ? v / max : min / v;
    });
    if (card.price === cheap && cards.length > 1) benefits.push("Lowest price among these picks");
    const { saleSaving, primePrice } = d.variants[0];
    card.advice = { benefits: benefits.slice(0, 4), tradeoffs: tradeoffs.slice(0, 3), review };
    if (saleSaving > 0)
      card.advice.sale = "Sale applied · " + inr(saleSaving) + " off the regular price";
    if (primePrice < card.price) card.advice.prime = "Eligible Prime members · " + inr(primePrice);
    return scores.length && card.price > 0 ? scores.reduce((a, b) => a + b, 0) / card.price : 0;
  });
  if (cards.length > 1 && same) {
    if (ranked && !intent.sort) {
      cards[0].advice.badges = ["Best overall"];
      cards[0].advice.benefits.unshift("Top match for your request among these picks");
    }
    const lowest = cards.find((c) => c.price === cheap);
    if (cards.some((c) => c.price !== cheap)) (lowest.advice.badges ??= []).push("Budget pick");
    const max = Math.max(...valueScores);
    if (max > 0 && valueScores.filter((v) => v === max).length === 1) {
      const best = cards[valueScores.indexOf(max)];
      (best.advice.badges ??= []).push("Best value");
      best.advice.valueReason =
        "Highest relative " +
        criteria.map((f) => f[1]).join(", ") +
        " score per rupee among these picks.";
    }
  }
  return cards;
}
