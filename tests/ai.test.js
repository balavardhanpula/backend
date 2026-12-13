import { jest } from "@jest/globals";
import { createStatefulRedisMock, registerAndLogin } from "./helpers.js";

const redisMock = createStatefulRedisMock(jest);
jest.unstable_mockModule("../utils/redis.js", () => ({
  default: redisMock,
  CACHE_TTL: {
    PRODUCTS_LIST: 300,
    PRODUCT_DETAIL: 600,
    PROFILE: 3600,
    SALE: 60,
    HOME: 300,
    TWO_FA: 300,
    COMPARE_SUMMARY: 3600,
  },
  invalidatePattern: jest.fn(),
}));

jest.unstable_mockModule("resend", () => ({
  Resend: class {
    constructor() {
      this.emails = { send: jest.fn().mockResolvedValue({ id: "mock" }) };
    }
  },
}));

// Thin contract tests only, per explicit scope: mock the AI service entirely
// (it wraps @google/genai): never assert on LLM output content,
// only request validation / auth / error-handling / response-shape contract.
const handleChatMock = jest.fn();
const parseSearchQueryMock = jest.fn();
const rankChatMock = jest.fn();
jest.unstable_mockModule("../services/ai.service.js", () => ({
  handleChat: handleChatMock,
  rankChat: rankChatMock,
  parseSearchQuery: parseSearchQueryMock,
}));

const { default: request } = await import("supertest");
const { default: app } = await import("../app.js");

beforeEach(() => {
  handleChatMock.mockReset();
  parseSearchQueryMock.mockReset();
});

describe("AI: GET /api/ai/health", () => {
  it("reports online status without requiring auth", async () => {
    const res = await request(app).get("/api/ai/health");
    expect(res.statusCode).toBe(200);
    expect(res.body.status).toBe("online");
  });
});

describe("AI: POST /api/ai/chat", () => {
  it("rejects a too-short message", async () => {
    const res = await request(app).post("/api/ai/chat").send({ message: "h" });
    expect(res.statusCode).toBe(400);
  });

  it("rejects a non-array history payload", async () => {
    const res = await request(app)
      .post("/api/ai/chat")
      .send({ message: "hello there", history: "not-an-array" });
    expect(res.statusCode).toBe(400);
  });

  it("works for a guest (optionalAuth, no token required) and forwards the mocked response shape", async () => {
    handleChatMock.mockResolvedValueOnce({
      structured: { response: { summary: "ok", points: [] } },
      products: [],
    });
    const res = await request(app).post("/api/ai/chat").send({ message: "best budget laptop" });
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      structured: { response: { summary: "ok", points: [] } },
      products: [],
    });
    expect(handleChatMock).toHaveBeenCalledWith("best budget laptop", [], { twoPhase: false });
  });

  it("keeps only the last 10 history turns", async () => {
    handleChatMock.mockResolvedValueOnce({
      structured: { response: { summary: "ok", points: [] } },
      products: [],
    });
    const history = Array.from({ length: 14 }, (_, i) => ({
      role: i % 2 ? "assistant" : "user",
      content: `turn ${i}`,
    }));
    const res = await request(app).post("/api/ai/chat").send({ message: "gaming phone", history });
    expect(res.statusCode).toBe(200);
    expect(handleChatMock).toHaveBeenCalledWith("gaming phone", history.slice(-10), {
      twoPhase: false,
    });
  });

  it("asks for a two-phase answer when the client supports it", async () => {
    handleChatMock.mockResolvedValue({
      structured: { response: { summary: "ok", points: [] } },
      products: [],
      rank: { token: "t" },
    });
    await request(app).post("/api/ai/chat").send({ message: "gaming phone", twoPhase: true });
    expect(handleChatMock).toHaveBeenLastCalledWith("gaming phone", [], { twoPhase: true });
  });
});

describe("AI: POST /api/ai/chat/rank", () => {
  const token = crypto.randomUUID();

  it("rejects a malformed token", async () => {
    const res = await request(app).post("/api/ai/chat/rank").send({ token: "nope" });
    expect(res.statusCode).toBe(400);
  });

  it("returns 404 for an unknown or expired token", async () => {
    rankChatMock.mockResolvedValueOnce(null);
    const res = await request(app).post("/api/ai/chat/rank").send({ token });
    expect(res.statusCode).toBe(404);
  });

  it("streams status and a verified answer without internal state", async () => {
    rankChatMock.mockImplementationOnce(async (_, progress) => {
      progress();
      return { structured: { response: { summary: "Best" } }, products: [], secret: "private" };
    });
    const res = await request(app)
      .post("/api/ai/chat/rank")
      .set("Accept", "application/x-ndjson")
      .send({ token });
    expect(
      res.text
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line))
    ).toEqual([
      { type: "ranking" },
      { type: "validating" },
      { type: "answer", structured: { response: { summary: "Best" } }, products: [] },
    ]);
  });
  it("returns the ranked answer", async () => {
    rankChatMock.mockResolvedValueOnce({
      structured: { response: { summary: "best", points: [] } },
      products: [{ _id: "a" }],
      reranked: true,
    });
    const res = await request(app).post("/api/ai/chat/rank").send({ token });
    expect(res.statusCode).toBe(200);
    expect(res.body).toMatchObject({
      structured: { response: { summary: "best" } },
      products: [{ _id: "a" }],
      reranked: true,
    });
    expect(rankChatMock).toHaveBeenCalledWith(token);
  });

  it("returns 500 with a graceful message when the AI service rejects", async () => {
    handleChatMock.mockRejectedValueOnce(new Error("Gemini timed out"));
    const res = await request(app).post("/api/ai/chat").send({ message: "best budget laptop" });
    expect(res.statusCode).toBe(500);
    expect(res.body.error).toMatch(/currently busy/i);
  });

  it("accepts a valid Bearer token too (optionalAuth allows both)", async () => {
    const { token } = await registerAndLogin(request, app, {
      username: "aichatuser",
      email: "aichatuser@test.com",
    });
    handleChatMock.mockResolvedValueOnce({ structured: {}, products: [] });
    const res = await request(app)
      .post("/api/ai/chat")
      .set("Authorization", `Bearer ${token}`)
      .send({ message: "hello world" });
    expect(res.statusCode).toBe(200);
  });
});

describe("AI: POST /api/ai/parse-search", () => {
  it("rejects a too-short query", async () => {
    const res = await request(app).post("/api/ai/parse-search").send({ query: "ab" });
    expect(res.statusCode).toBe(400);
  });

  it("returns the parsed filters on success, grounded on the storefront categories", async () => {
    parseSearchQueryMock.mockResolvedValueOnce({
      q: "gaming",
      category: "laptops",
      minPrice: null,
      maxPrice: 50000,
      minRating: null,
      sort: "price_asc",
    });

    const res = await request(app)
      .post("/api/ai/parse-search")
      .send({ query: "gaming laptop under 50000" });
    expect(res.statusCode).toBe(200);
    expect(res.body.category).toBe("laptops");
    expect(res.body.sort).toBe("price_asc");
    const [, categories] = parseSearchQueryMock.mock.calls[0];
    expect(categories).toEqual(
      expect.arrayContaining([
        { slug: "laptops", name: "Laptops" },
        { slug: "fashion-women", name: "Women's Fashion" },
      ])
    );
  });

  it("returns 503 with a graceful message when the AI service rejects", async () => {
    parseSearchQueryMock.mockRejectedValueOnce(new Error("AI request timed out"));
    const res = await request(app)
      .post("/api/ai/parse-search")
      .send({ query: "gaming laptop under 50000" });
    expect(res.statusCode).toBe(503);
    expect(res.body.error).toMatch(/currently busy/i);
  });
});

describe("AI: POST /api/ai/compare", () => {
  it("is gone along with the old catalog", async () => {
    const res = await request(app)
      .post("/api/ai/compare")
      .send({ ids: ["a", "b"] });
    expect(res.statusCode).toBe(404);
  });
});

describe("AI: POST /api/ai/chat/selection", () => {
  const route = "/api/ai/chat/selection";
  const load = async () => {
    const { default: Product } = await import("../models/CatalogProduct.js");
    return Product.create({
      title: "Test phone",
      slug: "test-phone",
      brand: "Brand",
      category: "mobiles",
      status: "active",
      inStock: true,
      priceRange: { min: 10000, max: 16000 },
      variants: [
        {
          sku: "base",
          price: 10000,
          mrp: 12000,
          stock: 3,
          isDefault: true,
          options: { Storage: "128GB" },
          keySpecs: { storageGB: 128 },
        },
        {
          sku: "plus",
          price: 16000,
          mrp: 18000,
          stock: 1,
          options: { Storage: "256GB" },
          keySpecs: { storageGB: 256 },
        },
        { sku: "empty", price: 13000, mrp: 14000, stock: 0 },
        { sku: "unavailable", price: 13000, mrp: 14000, stock: 5, keySpecs: { available: false } },
      ],
    });
  };
  it("returns exact SKU options and ordered comparisons using catalog prices", async () => {
    await load();
    const res = await request(app)
      .post(route)
      .send({
        items: [{ slug: "test-phone", sku: "plus", price: 1 }, { slug: "test-phone" }],
        question: "storage",
      });
    expect(res.status).toBe(200);
    expect(res.body.products.map((p) => p.price)).toEqual([16000, 10000]);
    expect(res.body.products[0].choices.map((c) => c.sku)).toEqual(["base", "plus"]);
    expect(res.body.structured.comparison.rows.find((r) => r.label === "Storage").values).toEqual([
      "256 GB",
      "128 GB",
    ]);
    expect(handleChatMock).not.toHaveBeenCalled();
  });
  it("refuses unavailable selections and archived products without silently changing SKU", async () => {
    const product = await load();
    for (const sku of ["empty", "unavailable", "unknown"]) {
      expect(
        (
          await request(app)
            .post(route)
            .send({ items: [{ slug: "test-phone", sku }] })
        ).status
      ).toBe(409);
    }
    product.status = "archived";
    await product.save();
    expect(
      (
        await request(app)
          .post(route)
          .send({ items: [{ slug: "test-phone" }] })
      ).status
    ).toBe(409);
  });
  it("validates selection count and types", async () => {
    for (const items of [[], [{ slug: 1 }], Array(5).fill({ slug: "abc" })])
      expect((await request(app).post(route).send({ items })).status).toBe(400);
  });
});

it("accepts one anonymous vote per signed answer and rejects forged receipts", async () => {
  handleChatMock.mockResolvedValueOnce({
    structured: { response: { summary: "Hi" } },
    products: [],
  });
  const answer = await request(app).post("/api/ai/chat").send({ message: "hello" });
  const receipt = answer.headers["x-answer-receipt"];
  expect(receipt).toBeTruthy();
  const vote = (value, helpful) =>
    request(app).post("/api/ai/chat/feedback").send({ receipt: value, helpful });
  expect((await vote(receipt, "yes")).status).toBe(400);
  expect(
    (await vote(receipt.slice(0, -1) + (receipt.endsWith("0") ? "1" : "0"), true)).status
  ).toBe(400);
  const votes = await Promise.all([vote(receipt, true), vote(receipt, false)]);
  expect(votes.map((r) => r.status).sort()).toEqual([201, 409]);
});

it("limits metrics to settings readers and reports redacted latency, failures and votes", async () => {
  const { Metric, attempt, tokens, failure, resume } = await import("../services/aiMetrics.js");
  const { default: User } = await import("../models/User.js");
  const { token, payload } = await registerAndLogin(request, app);
  const metrics = (days = 7) =>
    request(app)
      .get("/api/ai/metrics?days=" + days)
      .set("Authorization", "Bearer " + token);
  expect((await metrics()).status).toBe(403);
  await User.updateOne(
    { username: payload.username },
    { $set: { roles: ["admin"], permissions: { settings: "read" } } }
  );
  expect((await metrics(10)).status).toBe(400);
  handleChatMock.mockImplementationOnce(async () => {
    attempt();
    tokens(100, 25, 0.005);
    failure("vector");
    return {
      structured: { response: { summary: "private answer" } },
      products: [{ sku: "private-sku" }],
      rank: { token: "secret" },
    };
  });
  await request(app).post("/api/ai/chat").send({ message: "private question" });
  rankChatMock.mockImplementationOnce(async () => {
    resume(Date.now() - 1200);
    attempt();
    return { structured: { outcome: "matches" }, products: [{}] };
  });
  const ranked = await request(app)
    .post("/api/ai/chat/rank")
    .send({ token: "aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa" });
  await request(app)
    .post("/api/ai/chat/feedback")
    .send({ receipt: ranked.headers["x-answer-receipt"], helpful: false })
    .expect(201);
  handleChatMock.mockResolvedValueOnce({ structured: { outcome: "no_match" }, products: [] });
  const empty = await request(app).post("/api/ai/chat").send({ message: "unrelated" });
  await request(app)
    .post("/api/ai/chat/feedback")
    .send({ receipt: empty.headers["x-answer-receipt"], helpful: true })
    .expect(201);
  await Metric.create({ outcome: "no_match", createdAt: new Date(Date.now() - 9 * 86400000) });
  const res = await metrics();
  expect(res.status).toBe(200);
  expect(res.body).toMatchObject({
    outcomes: { matches: 1, no_match: 1, initial: 1 },
    usage: { calls: 2, input: 100, output: 25, usd: 0.005, priced: 1, reported: 1 },
    first: { samples: 1 },
    complete: { samples: 2 },
    feedback: { helpful: 1, unhelpful: 1 },
    failures: { vector: 1 },
  });
  expect(res.body.complete.p95).toBeGreaterThanOrEqual(1200);
  expect(JSON.stringify(await Metric.find())).not.toMatch(/private|secret|unrelated/);
});
