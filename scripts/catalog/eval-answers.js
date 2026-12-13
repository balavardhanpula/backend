import "dotenv/config";
import mongoose from "mongoose";
import { evaluate, casesFor } from "./quality.js";
import { searchAi } from "../../services/aiProvider.js";

const live = process.argv.includes("--live");
const split = process.argv.includes("--holdout") ? "holdout" : "eval";
let server;
try {
  if (live) {
    if (!process.env.MONGO_URI || !process.env.GEMINI_API_KEY)
      throw Error("Live evaluation requires a preview catalog and Gemini credentials");
    await mongoose.connect(process.env.MONGO_URI, { autoIndex: false, autoCreate: false });
  } else {
    const { MongoMemoryServer } = await import("mongodb-memory-server");
    const { loadProducts } = await import("./lib.js");
    const { runImport } = await import("./import.js");
    const { default: Product } = await import("../../models/CatalogProduct.js");
    server = await MongoMemoryServer.create();
    await mongoose.connect(server.getUri());
    await Product.syncIndexes();
    const stats = await runImport({ entries: loadProducts(), status: "active", log: () => {} });
    if (stats.failed) throw Error("Catalog import failed");
  }
  const result = await evaluate(
    casesFor(split),
    live
      ? () => searchAi()
      : () => ({ retrievalMode: "keyword", intent: async () => ({}), answer: async () => null })
  );
  console.log(
    live ? "Live hybrid and Gemini" : "Offline keyword and fallback",
    split,
    JSON.stringify(result)
  );
  const t = result.totals;
  if (t.violations || t.unsupported || t.degraded || t.unavailable || (live && t.unranked))
    process.exitCode = 1;
} finally {
  await mongoose.disconnect();
  await server?.stop();
}
