import { saleFor, salePrice } from "./catalog.service.js";

// Explicit limits survive a failed intent call. Never interpret "under 1 kg" as ₹1.
const amount =
  /(?:₹|rs\.?|inr)?\s*([\d,]+(?:\.\d+)?)\s*(k|lakh|lac|thousand)?\b(?!\s*(?:gb|tb|kg|mah|hz|inch|watt|mp)\b)/i;
const money = (n, unit) =>
  Number(n.replaceAll(",", "")) *
  ({ k: 1000, thousand: 1000, lakh: 100000, lac: 100000 }[unit] || 1);
const bound = new RegExp(
  "\\b(no more than|not more than|up to|upto|within|maximum|max|budget(?: of)?|at most|under|below|less than|around|about|above|over|more than|at least|minimum|min)\\s*" +
    amount.source,
  "gi"
);

export function enforceLimits(intent, message, brands) {
  const out = { ...intent };
  const text = message.toLowerCase();
  const range = text.match(
    new RegExp(
      "\\b(?:between|from)\\s*" + amount.source + "\\s*(?:and|to|-)\\s*" + amount.source,
      "i"
    )
  );
  if (range) {
    const a = money(range[1], range[2]),
      b = money(range[3], range[4]);
    out.minPrice = Math.min(a, b);
    out.maxPrice = Math.max(a, b);
  }
  for (const [, op, n, unit] of text.matchAll(bound)) {
    const price = money(n, unit);
    if (!Number.isFinite(price) || price <= 0) continue;
    if (["around", "about"].includes(op)) {
      out.minPrice = Math.ceil(price * 0.8);
      out.maxPrice = Math.floor(price * 1.2);
      out.approximate = true;
    } else if (["above", "over", "more than", "at least", "minimum", "min"].includes(op)) {
      out.minPrice = ["above", "over", "more than"].includes(op)
        ? Math.floor(price) + 1
        : Math.ceil(price);
    } else {
      out.maxPrice = ["under", "below", "less than"].includes(op)
        ? Math.ceil(price) - 1
        : Math.floor(price);
    }
  }
  const ram = text.match(/\b(\d+)\s*gb\s*(?:of\s+)?ram\b|\bram\s*(?:of\s*)?(\d+)\s*gb\b/);
  if (!out.category) {
    if (/\b(phones?|mobiles?|smartphones?)\b/.test(text)) out.category = "mobiles";
    else if (/\blaptops?\b/.test(text)) out.category = "laptops";
    else if (/\btablets?\b/.test(text)) out.category = "tablets";
  }
  // Text search matches any word, so a matching brand cannot establish product type.
  if (/\b(earbuds?|tws|headphones?)\b/.test(text)) {
    out.category = "audio";
    if (!/\bheadphones?\b/.test(text)) out.audioType = "earbuds";
    else if (!/\b(earbuds?|tws)\b/.test(text)) out.audioType = "headphones";
    if (/\b(anc|noise[- ]cancel(?:l?ing|lation))\b/.test(text)) out.anc = true;
  }
  if (/\b(shoes?|sneakers?)\b/.test(text)) {
    out.shoes = true;
    if (!out.category?.startsWith("fashion-")) out.category = "fashion";
  }
  // An iPhone model number can otherwise match unrelated products with the same number.
  if (
    /\biphone(?:s|\s*\d+\w*)?\b/i.test(text) &&
    !/\b(?:for|compatible with|like|alternatives? to) (?:an? |my )?iphone|\b(?:cases?|covers?|chargers?|accessories|cables?|protectors?|earbuds?|headphones?)\b/i.test(
      text
    )
  ) {
    out.category = "mobiles";
  }
  if (ram) out.minRamGB = Number(ram[1] || ram[2]);
  const battery = text.match(/\b(\d+)\s*mah\b/);
  if (battery) out.minBatteryMah = Number(battery[1]);
  if (/\b5g\b/.test(text)) out.is5G = true;
  if (/\b(?:with|must (?:have|support)|require) wireless charging\b/.test(text))
    out.wirelessCharging = true;
  const storage = text.match(/\b(\d+)\s*gb\s*(?:storage|rom)\b/);
  if (storage) out.storageGB = Number(storage[1]);
  const size = text.match(/\bsize\s*(?:uk\s*)?(\d+(?:\.5)?|xs|s|m|l|xl|xxl)\b/);
  if (size) out.size = size[1];
  const color = text
    .replace(/\b(?:red tape|green tea|black rice)\b/g, "")
    .match(
      /\b(black|white|blue|red|green|pink|purple|silver|gold|grey|gray|yellow|orange|brown)\b/
    );
  if (color) out.color = color[1];
  const brandText = text.replace(
    /\bnoise[- ](?:cancel(?:l?ing|lation)|reduction|isolation)\b/g,
    ""
  );
  const words = " " + brandText.replace(/[^a-z0-9]+/g, " ") + " ";
  const mentioned = brands.filter((b) =>
    words.includes(" " + b.toLowerCase().replace(/[^a-z0-9]+/g, " ") + " ")
  );
  if (mentioned.length === 1) out.brand = mentioned[0];
  if (out.brand?.toLowerCase() === "noise" && !mentioned.includes("Noise")) out.brand = null;
  if (
    !out.brand &&
    !mentioned.length &&
    /\bonly\b/.test(text) &&
    !out.color &&
    !out.size &&
    !/\b(under|below|above|5g|within|upto|up to)\b/.test(text) &&
    !/\d/.test(text)
  ) {
    // A strict, unrecognised brand must not turn into an unrestricted search.
    out.clarify = true;
  }
  if (
    out.brand &&
    /\b(prefer|preferably|preferred|ideally)\b/.test(text) &&
    !/\bonly\b/.test(text)
  ) {
    out.preferredBrand = out.brand;
    out.brand = null;
  }
  return out;
}

export function selectVariant(product, intent, sale, sku) {
  if (intent.productType && product.keySpecs?.productType !== intent.productType) return null;
  if (intent.bluetooth && !/^Bluetooth/i.test(product.keySpecs?.connectivity || "")) return null;
  const terms = saleFor(product, sale);
  let best;
  for (const v of product.variants) {
    if ((sku && v.sku !== sku) || !(v.stock > 0) || v.keySpecs?.available === false) continue;
    const specs = { ...product.keySpecs, ...v.keySpecs };
    const price = salePrice(v, terms);
    if (
      !Number.isFinite(price) ||
      (intent.shoes && !/\b(shoes?|sneakers?)\b/i.test(specs.productType || product.title)) ||
      (intent.audioType === "earbuds" && !/tws|earbuds/i.test(specs.type || product.title)) ||
      (intent.audioType === "headphones" && !/headphones?/i.test(specs.type || product.title)) ||
      (intent.anc && specs.anc !== true) ||
      (intent.minPrice != null && price < intent.minPrice) ||
      (intent.maxPrice != null && price > intent.maxPrice) ||
      (intent.minRamGB && !(specs.ramGB >= intent.minRamGB)) ||
      (intent.minBatteryMah && !(specs.batteryMah >= intent.minBatteryMah)) ||
      (intent.wirelessCharging && specs.wirelessCharging !== true) ||
      (intent.is5G && specs.is5G !== true) ||
      (intent.storageGB && specs.storageGB !== intent.storageGB) ||
      (intent.size && String(v.options?.Size).toLowerCase() !== intent.size) ||
      (intent.color &&
        !String(v.options?.Color || specs.color || "")
          .toLowerCase()
          .split(/\W+/)
          .includes(intent.color))
    )
      continue;
    if (!best || price < best.price)
      best = {
        ...v,
        price,
        keySpecs: specs,
        saleSaving: v.price - price,
        primePrice: salePrice(v, terms, true),
      };
  }
  if (!best) return null;
  return {
    ...product,
    variants: [best],
    variantCount: product.variants.length,
    keySpecs: best.keySpecs,
    priceRange: { min: best.price, max: best.price },
  };
}
