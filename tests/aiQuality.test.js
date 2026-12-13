import { jest } from "@jest/globals";
import { loadProducts } from "../scripts/catalog/lib.js";
import { runImport } from "../scripts/catalog/import.js";
import Product from "../models/CatalogProduct.js";
import { evaluate, casesFor, audit } from "../scripts/catalog/quality.js";
it("detects invented facts and broken hard limits independently", () => {
  const doc = {
    title: "Phone",
    brand: "A",
    variants: [{ sku: "A1", price: 999, stock: 1 }],
    keySpecs: { ramGB: 8 },
  };
  const card = { title: "Phone", brand: "A", sku: "A1", price: 999, reason: "RAM (GB): 8" };
  expect(audit(card, doc, { maxPrice: 999 })).toEqual({ unsupported: false, violation: false });
  expect(audit({ ...card, reason: "RAM (GB): 16" }, doc, { maxPrice: 900 })).toEqual({
    unsupported: true,
    violation: true,
  });
});
it("checks keyword retrieval and completed fallback answers on the labelled catalog", async () => {
  const cases = casesFor("eval"),
    holdout = casesFor("holdout");
  expect(new Set([...cases, ...holdout].map((c) => c.query.toLowerCase())).size).toBe(
    cases.length + holdout.length
  );
  expect(cases.length).toBeGreaterThanOrEqual(100);
  await Product.syncIndexes();
  const stats = await runImport({ entries: loadProducts(), status: "active", log: () => {} });
  expect(stats.failed).toBe(0);
  const log = jest.spyOn(console, "log").mockImplementation(() => {});
  let result;
  try {
    result = await evaluate(cases, () => ({
      retrievalMode: "keyword",
      intent: async () => ({}),
      answer: async () => null,
    }));
  } finally {
    log.mockRestore();
  }
  console.log("Offline quality", result);
  // Allow a small margin for MongoDB ties, but report any change from the reference run.
  const reference = { retrievalHit4: 123, finalHit4: 123, firstChoice: 112, correctEmpty: 10 };
  for (const [key, baseline] of Object.entries(reference)) {
    const actual = result.totals[key];
    if (actual !== baseline)
      console.warn("::warning::" + key + " changed from " + baseline + " to " + actual);
    expect(actual).toBeGreaterThanOrEqual(baseline - (key === "correctEmpty" ? 0 : 1));
  }
  expect(result.totals).toMatchObject({
    violations: 0,
    unsupported: 0,
    unavailable: 0,
    degraded: 0,
  });
}, 120000);
