import { AsyncLocalStorage } from "node:async_hooks";
import mongoose from "mongoose";
import { Feedback } from "./aiFeedback.js";

// Only aggregate counters, timings and fixed labels may cross this boundary.
const context = new AsyncLocalStorage();
const stages = [
  "intent",
  "embedding",
  "vector",
  "keyword",
  "ranking",
  "storage",
  "validation",
  "service",
];
const outcomes = [
  "matches",
  "no_match",
  "incomplete",
  "unavailable",
  "unranked",
  "comparison",
  "expired",
  "other",
  "cancelled",
  "initial",
];
export const Metric = mongoose.model(
  "AssistantMetric",
  new mongoose.Schema(
    {
      createdAt: { type: Date, default: Date.now, expires: 90 * 86400 },
      outcome: { type: String, enum: outcomes },
      failures: [{ type: String, enum: stages }],
      calls: Number,
      input: Number,
      output: Number,
      priced: Number,
      usd: Number,
      reported: Number,
      firstMs: Number,
      completeMs: Number,
    },
    { versionKey: false }
  )
);
export const startedAt = () => context.getStore()?.start;
export function resume(start) {
  const m = context.getStore();
  if (m && Number.isFinite(start) && start <= m.start && start >= m.start - 610000) m.start = start;
}
export function failure(stage) {
  const m = context.getStore();
  if (m && stages.includes(stage) && !m.failures.includes(stage)) m.failures.push(stage);
}
export function attempt() {
  const m = context.getStore();
  if (m) m.calls++;
}
export function tokens(input, output, usd) {
  const m = context.getStore();
  if (!m) return;
  m.input += input ?? 0;
  m.output += output ?? 0;
  if (input != null && output != null) m.reported++;
  if (usd != null) {
    m.priced++;
    m.usd += usd;
  }
}
export function recordAnswer(result) {
  const m = context.getStore();
  if (!m) return;
  const elapsed = Math.max(0, Date.now() - m.start);
  if (!result) {
    m.outcome = "expired";
    failure("storage");
    return;
  }
  if (!m.rank && result.products?.length) m.firstMs = elapsed;
  if (result.rank) {
    m.outcome = "initial";
    return;
  }
  const outcome = result.structured?.outcome;
  m.outcome = outcomes.includes(outcome) ? outcome : "other";
  if (m.outcome === "no_match" && m.failures.length) m.outcome = "incomplete";
  if (m.outcome === "unavailable" && !m.failures.length) failure("service");
  if (m.outcome !== "unavailable") m.completeMs = elapsed;
}
export function monitor(req, res, next) {
  const m = {
    start: Date.now(),
    rank: req.path.endsWith("/rank"),
    failures: [],
    outcome: "other",
    calls: 0,
    input: 0,
    output: 0,
    reported: 0,
    priced: 0,
    usd: 0,
  };
  res.once("close", () => {
    if (res.statusCode === 400) return;
    if (!res.writableFinished) {
      m.outcome = "cancelled";
      delete m.completeMs;
      delete m.firstMs;
    } else if (res.statusCode >= 500) {
      m.outcome = "unavailable";
      m.failures.push("service");
    }
    // Analytics must not delay or fail a shopper request.
    Metric.create(m).catch(() => console.warn("[assistant] metric unavailable"));
  });
  context.run(m, next);
}
const percentiles = (key) => [
  { $match: { [key]: { $gte: 0 } } },
  {
    $group: {
      _id: null,
      n: { $sum: 1 },
      ms: { $percentile: { input: "$" + key, p: [0.5, 0.95], method: "approximate" } },
    },
  },
];
export async function report(days) {
  const match = { $match: { createdAt: { $gte: new Date(Date.now() - days * 86400000) } } };
  const sums = Object.fromEntries(
    ["calls", "input", "output", "reported", "priced", "usd"].map((key) => [
      key,
      { $sum: "$" + key },
    ])
  );
  const [[data], votes] = await Promise.all([
    Metric.aggregate([
      match,
      {
        $facet: {
          usage: [{ $group: { _id: null, ...sums } }],
          outcomes: [{ $group: { _id: "$outcome", count: { $sum: 1 } } }],
          failures: [
            { $unwind: "$failures" },
            { $group: { _id: "$failures", count: { $sum: 1 } } },
          ],
          first: percentiles("firstMs"),
          complete: percentiles("completeMs"),
        },
      },
    ]),
    Feedback.aggregate([match, { $group: { _id: "$helpful", count: { $sum: 1 } } }]),
  ]);
  const counts = (rows) => Object.fromEntries(rows.map((r) => [r._id, r.count]));
  const ratings = counts(votes);
  const latency = (rows) => ({
    samples: rows[0]?.n || 0,
    median: rows[0]?.ms[0] ?? null,
    p95: rows[0]?.ms[1] ?? null,
  });
  return {
    days,
    usage: data.usage[0] || { calls: 0, input: 0, output: 0, reported: 0, priced: 0, usd: 0 },
    outcomes: counts(data.outcomes),
    failures: counts(data.failures),
    first: latency(data.first),
    complete: latency(data.complete),
    feedback: { helpful: ratings.true || 0, unhelpful: ratings.false || 0 },
  };
}
export async function dashboard(req, res) {
  res.set("Cache-Control", "private, no-store");
  const days = Number(req.query.days || 30);
  if (![7, 30, 90].includes(days)) return res.sendStatus(400);
  try {
    return res.json(await report(days));
  } catch {
    return res.sendStatus(503);
  }
}
