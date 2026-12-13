// Price and specifications come from revalidated variants. Never infer camera
// quality from megapixels or runtime from capacity.
const fields = [
  ["price", "Price", "", /\b(price|cheap(?:er|est)?|cost|expensive)\b/i],
  ["mainCameraMP", "Main camera", " MP", /camera/i],
  ["batteryMah", "Battery capacity", " mAh", /battery/i],
  ["batteryHours", "Rated battery life", " h", /battery/i],
  ["ramGB", "RAM", " GB", /\bram\b/i],
  ["storageGB", "Storage", " GB", /storage/i],
  ["displayInch", "Screen", " in", /screen|display/i],
  ["refreshRateHz", "Refresh rate", " Hz", /refresh rate|gaming/i],
  ["chargingW", "Charging", " W", /charging/i],
  ["wirelessCharging", "Wireless charging", "", /wireless charging/i],
  ["weightG", "Weight", " g", /weight|light/i],
  ["is5G", "5G", "", /5g/i],
  ["processor", "Processor", "", /processor|chip/i],
  ["anc", "Noise cancellation", "", /noise|anc/i],
  ["fabric", "Fabric", "", /fabric/i],
  ["fit", "Fit", "", /fit/i],
];

function read(doc, key) {
  const specs = doc.keySpecs;
  if (key === "price") return doc.priceRange.min;
  if (key === "processor") return specs.processor ?? specs.chip;
  if (key === "weightG" && specs.weightG == null && typeof specs.weightKg === "number")
    return Math.round(specs.weightKg * 1000);
  return specs[key];
}

export function compareVariants(message, docs) {
  const wanted = fields.filter(([, , , re]) => re.test(message));
  const selected = [...new Set([fields[0], ...wanted, ...fields])];
  const rows = [];
  for (const field of selected) {
    const [key, label, unit] = field;
    const values = docs.map((d) => read(d, key));
    if (values.every((v) => v == null) && !wanted.includes(field)) continue;
    rows.push({
      label,
      values: values.map((v) => {
        if (v == null || v === "") return "Unknown";
        if (key === "price") return "₹" + v.toLocaleString("en-IN");
        if (typeof v === "boolean") return v ? "Yes" : "No";
        return String(v) + unit;
      }),
    });
    if (rows.length === 7) break;
  }
  let summary =
    docs.length === 1
      ? "Here are the verified details for " + docs[0].title + "."
      : "Here’s how the selected variants compare.";
  const points = [];
  const metric = wanted.find(([k]) => docs.some((d) => read(d, k) != null)) ?? wanted[0];
  if (metric) {
    const [key, label] = metric;
    const values = docs.map((d) => read(d, key));
    if (values.some((v) => v == null))
      summary =
        "I can’t verify " +
        label.toLowerCase() +
        " for every option. Missing values are marked unknown.";
    else if (docs.length > 1 && values.every(Number.isFinite)) {
      const low = key === "weightG" || (key === "price" && !/most expensive/i.test(message));
      const best = low ? Math.min(...values) : Math.max(...values);
      const winners = docs.filter((_, i) => values[i] === best);
      const value = rows.find((row) => row.label === label).values[values.indexOf(best)];
      summary =
        winners.length === 1
          ? winners[0].title +
            " has the " +
            (low ? "lowest " : "highest ") +
            label.toLowerCase() +
            " at " +
            value +
            "."
          : "There’s a tie for " + label.toLowerCase() + " at " + value + ".";
    }
    if (key === "mainCameraMP")
      points.push("Resolution alone can’t establish which camera takes better photos.");
    if (key === "batteryMah")
      points.push("Actual battery life also depends on usage and efficiency.");
  }
  return { summary, points, comparison: { titles: docs.map((d) => d.title), rows } };
}
