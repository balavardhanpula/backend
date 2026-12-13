import { jest } from "@jest/globals";

const {
  searchTurn,
  sanitizeIntent,
  answerPrompt,
  buildFilters,
  rrfFuse,
  applyRanking,
  chatTurn,
  rankStoredTurn,
  diversify,
  needsIntent,
  MAX_RESULTS,
} = await import("../services/aiSearch.js");
const { default: CatalogProduct } = await import("../models/CatalogProduct.js");

const doc = (slug, extra = {}) => ({
  slug,
  title: `Brand ${slug}`,
  brand: "Brand",
  category: "mobiles",
  categoryPath: ["electronics", "mobiles"],
  status: "draft",
  keySpecs: { batteryMah: 5000 },
  media: {
    groupBy: "Color",
    groups: { Black: [{ key: `mobiles/${slug}/black-1`, alt: slug }] },
    common: [],
  },
  variants: [
    {
      sku: `${slug}-1`,
      options: { Color: "Black" },
      price: extra.priceRange?.min ?? 20000,
      mrp: 25000,
      stock: 5,
      isDefault: true,
    },
  ],
  priceRange: { min: 20000, max: 20000 },
  inStock: true,
  ...extra,
});

const { enforceLimits } = await import("../services/aiEligibility.js");
describe("aiSearch helpers", () => {
  it("distinguishes catalog brand names from ordinary search terms", () => {
    const brands = ["Noise", "Red Tape", "Samsung"];
    expect(enforceLimits({}, "noise cancelling earbuds", brands).brand).toBeFalsy();
    expect(enforceLimits({}, "Noise earbuds", brands).brand).toBe("Noise");
    expect(enforceLimits({}, "red tape shoes", brands).color).toBeUndefined();
    expect(enforceLimits({}, "prefer Samsung", brands)).toMatchObject({
      brand: null,
      preferredBrand: "Samsung",
    });
    expect(enforceLimits({}, "under 1 kg", brands).maxPrice).toBeUndefined();
  });
  it("keeps the constraints on a declined suggestion without searching again", async () => {
    const result = await chatTurn("no thanks", [{ role: "user", content: "phones under 10k" }], {});
    expect(result.products).toEqual([]);
    expect(result.structured.response.summary).toMatch(/unchanged/);
  });
  it("sanitizes the intent the model returns", () => {
    const intent = sanitizeIntent(
      {
        query: "gaming phone",
        category: "mobiles",
        minPrice: 40000,
        maxPrice: 20000,
        minRamGB: "lots",
        is5G: "yes",
        sort: "random",
      },
      "msg"
    );
    expect(intent).toMatchObject({
      query: "gaming phone",
      category: "mobiles",
      minPrice: 20000,
      maxPrice: 40000,
      minRamGB: null,
      is5G: null,
      sort: null,
    });
    expect(sanitizeIntent({ category: "spaceships" }, "raw message")).toMatchObject({
      query: "raw message",
      category: null,
    });
    expect(sanitizeIntent(null, "x y")).toMatchObject({ query: "x y" });
  });

  it("puts indexed filters in the vector pre-filter and the rest in a post-match", () => {
    const f = buildFilters({
      category: "fashion-women",
      maxPrice: 3000,
      minRamGB: null,
      brand: null,
    });
    expect(f.pre).toMatchObject({
      category: "fashion",
      inStock: true,
      "priceRange.min": { $lte: 3000 },
    });
    expect(f.post).toMatchObject({ "keySpecs.gender": "Women" });
    expect(buildFilters({ category: "appliances" }).pre.category).toEqual({
      $in: ["refrigerators", "washing-machines", "air-conditioners"],
    });
    // Variant-specific specs are evaluated after retrieval.
    expect(buildFilters({ minRamGB: 12 }).pre).not.toHaveProperty("keySpecs.ramGB");
  });

  it("fuses ranked lists with RRF", () => {
    const a = { _id: "a" },
      b = { _id: "b" },
      c = { _id: "c" };
    const fused = rrfFuse([
      [a, b],
      [b, c],
    ]);
    expect(fused.map((e) => e.doc._id)).toEqual(["b", "a", "c"]);
    expect(fused[0].score).toBeCloseTo(1 / 62 + 1 / 61);
  });

  it("validates the model ranking and falls back to fused order", () => {
    const list = ["p1", "p2", "p3", "p4", "p5"].map((s) => ({ slug: s }));
    const ok = applyRanking(list, {
      rankedIndexes: [3, 3, 9, 1, "x"],
      reasons: { 3: "best battery" },
    });
    expect(ok.items.map((i) => i.doc.slug)).toEqual(["p3", "p1"]);
    expect(ok.items[0].reason).toBeUndefined();
    const bad = applyRanking(list, { rankedIndexes: "nope" });
    expect(bad.reranked).toBe(false);
    expect(bad.items).toHaveLength(MAX_RESULTS);
  });
});

describe("needsIntent", () => {
  it("skips the intent call for plain names and descriptions, not for prices, specs or follow-ups", () => {
    for (const m of ["OnePlus 15R", "iPhone 16", "noise cancelling earbuds for flights"])
      expect(needsIntent(m)).toBe(false);
    for (const m of [
      "phone under 40k",
      "phone 25000",
      "phone with 12gb ram",
      "saree for women",
      "cheaper ones",
    ])
      expect(needsIntent(m)).toBe(true);
    expect(needsIntent("OnePlus 15R", [{ role: "user", content: "hi" }])).toBe(true);
  });
});

describe("chatTurn", () => {
  beforeEach(async () => {
    await CatalogProduct.syncIndexes();
    await CatalogProduct.insertMany([
      doc("galaxy-gaming", {
        title: "Samsung Galaxy Gaming Phone",
        brand: "Samsung",
        searchText: "gaming phone big battery 6000mAh",
        priceRange: { min: 35000, max: 35000 },
      }),
      doc("budget-phone", {
        title: "Redmi Budget Phone",
        brand: "Redmi",
        searchText: "budget phone 5000mAh",
        priceRange: { min: 9000, max: 9000 },
      }),
      doc("flagship", {
        title: "Apple Flagship Phone",
        brand: "Apple",
        searchText: "premium phone camera",
        priceRange: { min: 90000, max: 90000 },
      }),
      doc("sold-out-gaming", {
        title: "Old Gaming Phone",
        searchText: "gaming phone",
        inStock: false,
      }),
    ]);
  });

  // Without Atlas, $vectorSearch fails; the keyword side must carry the answer on its own
  const ai = (intent, answer) => ({
    intent: jest.fn(async () => intent),
    answer: jest.fn(async () => answer),
    embed: jest.fn(async () => {
      throw new Error("no vector index here");
    }),
  });

  it("answers from keyword search with filters, in stock only, in the model order", async () => {
    const fake = ai(
      { query: "gaming phone", category: "mobiles", maxPrice: 40000 },
      {
        rankedIndexes: [1],
        reasons: { 1: "Fits the budget" },
        response: { summary: "One good pick.", points: [] },
      }
    );
    const res = await chatTurn("gaming phone under 40k", [], fake);
    expect(res.products.map((p) => p.slug)).toEqual(["galaxy-gaming"]);
    expect(res.products[0]).toMatchObject({
      catalog: "v2",
      sku: "galaxy-gaming-1",
      price: 35000,
      stock: 1,
      reason: "Battery (mAh): 5000",
    });
    expect(res.products[0].thumbnail).toMatch(/black-1-md\.webp$/);
    expect(res.structured.response.summary).toMatch(/is ₹/);
    expect(fake.answer).toHaveBeenCalledTimes(1);
  });

  it("keeps all constraints and asks before changing a budget", async () => {
    const fake = ai(
      { query: "gaming phone", category: "mobiles", maxPrice: 1000 },
      { rankedIndexes: [1], response: { summary: "Closest." } }
    );
    const res = await chatTurn("gaming phone under 1000", [], fake);
    expect(res.products).toEqual([]);
    expect(res.structured.response.points.join(" ")).toMatch(/change your budget/);
  });

  it("still answers when the model calls fail", async () => {
    const fake = {
      intent: jest.fn(async () => {
        throw new Error("quota");
      }),
      answer: jest.fn(async () => {
        throw new Error("quota");
      }),
      embed: jest.fn(async () => {
        throw new Error("quota");
      }),
    };
    const res = await chatTurn("budget phone", [], fake);
    expect(res.products.map((p) => p.slug)).toContain("budget-phone");
  });

  it("refreshes cached SKUs and never reuses the pool across a history boundary", async () => {
    const fake = ai({ query: "flagship" }, null);
    fake.embed.mockResolvedValue([1]);
    const original = CatalogProduct.aggregate.bind(CatalogProduct);
    const spy = jest
      .spyOn(CatalogProduct, "aggregate")
      .mockImplementation((pipeline) =>
        pipeline[0].$vectorSearch ? Promise.resolve([]) : original(pipeline)
      );
    try {
      const first = await searchTurn("flagship", [], fake, null);
      expect(first.products).toHaveLength(1);
      await CatalogProduct.updateOne({ slug: "flagship" }, { $set: { "variants.0.price": 81000 } });
      const cached = await searchTurn("flagship", [], fake, null);
      expect(cached.timings.cached).toBe(true);
      expect(cached.products[0].priceRange.min).toBe(81000);
      await searchTurn("flagship", [{ role: "user", content: "help" }], fake, null);
      expect(fake.embed).toHaveBeenCalledTimes(2);
      await CatalogProduct.updateOne({ slug: "flagship" }, { $set: { inStock: false } });
      expect((await searchTurn("flagship", [], fake, null)).products).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });
  it("skips all model calls for an exact title", async () => {
    const fake = ai({}, { rankedIndexes: [1] });
    fake.embed = jest.fn(async () => {
      throw new Error("no vector index here");
    });
    const res = await chatTurn("Samsung Galaxy Gaming Phone", [], fake);
    expect(fake.intent).not.toHaveBeenCalled();
    expect(fake.embed).not.toHaveBeenCalled();
    expect(fake.answer).not.toHaveBeenCalled();
    expect(res.products[0].slug).toBe("galaxy-gaming");
  });

  it.each([
    ["under ₹9,000", 0],
    ["up to ₹9,000", 1],
    ["below 9k", 0],
    ["within 9k", 1],
    ["around 10k", 1],
    ["above 90k", 0],
    ["under 1 lakh", 3],
    ["minimum 12 GB RAM", 0],
    ["under 9k with 5G", 0],
    ["Samsung only under 20k", 0],
    ["prefer Samsung under 20k", 1],
    ["between 10k and 40k", 1],
  ])("enforces %s even when intent fails", async (limit, count) => {
    const fake = ai({}, null);
    fake.intent.mockRejectedValue(new Error("timeout"));
    const result = await chatTurn("phone " + limit, [], fake);
    expect(result.products).toHaveLength(count);
  });

  it("filters the real catalog by product type when Gemini is unavailable", async () => {
    const { loadProducts, withStock, derive, buildSearchText } = await import(
      "../scripts/catalog/lib.js"
    );
    const docs = loadProducts().map(({ doc }) => withStock(doc, 50));
    await CatalogProduct.insertMany(
      docs.map((p) => ({ ...p, ...derive(p), searchText: buildSearchText(p) }))
    );
    const fake = ai({}, null);
    const earbuds = await chatTurn("noise cancelling earbuds", [], fake);
    expect(earbuds.products.length).toBeGreaterThan(0);
    for (const card of earbuds.products) {
      const doc = docs.find((p) => p.slug === card.slug);
      expect(doc.category).toBe("audio");
      expect(doc.keySpecs.type).toMatch(/tws|earbuds/i);
      expect(doc.keySpecs.anc).toBe(true);
    }
    const shoes = await chatTurn("Red Tape shoes", [], fake);
    expect(shoes.products.length).toBeGreaterThan(0);
    for (const card of shoes.products) expect(card.title).toMatch(/shoes|sneakers/i);
  });

  it("honours a deliberate no-fit and ignores invented model claims", async () => {
    const fake = ai({}, { rankedIndexes: [], response: { summary: "Free phone" } });
    const result = await chatTurn("phone", [], fake);
    expect(result.products).toEqual([]);
    expect(result.structured.outcome).toBe("no_match");
    expect(JSON.stringify(result)).not.toContain("Free phone");
    expect(
      answerPrompt(
        "phone",
        [doc("x", { searchText: "a".repeat(500), keySpecs: { chip: "A18" } })],
        []
      )
    ).toContain("A18");
  });

  it("distinguishes total failure from zero matches", async () => {
    const spy = jest.spyOn(CatalogProduct, "find").mockImplementationOnce(() => {
      throw new Error("offline");
    });
    try {
      const result = await chatTurn("phone", [], ai({}, null));
      expect(result.structured.outcome).toBe("unavailable");
    } finally {
      spy.mockRestore();
    }
  });

  it("matches options, stock and budget on one SKU, including live discounts", async () => {
    await CatalogProduct.create(
      doc("dual", {
        title: "Dual Phone",
        keySpecs: { ramGB: 8 },
        priceRange: { min: 19999, max: 24999 },
        variants: [
          {
            sku: "small",
            price: 19999,
            mrp: 20000,
            stock: 3,
            keySpecs: { ramGB: 8 },
            isDefault: true,
          },
          {
            sku: "large",
            price: 24999,
            mrp: 25000,
            stock: 2,
            keySpecs: { ramGB: 12 },
            options: { Color: "Black" },
          },
          { sku: "sold", price: 19000, mrp: 20000, stock: 0, keySpecs: { ramGB: 12 } },
          {
            sku: "blocked",
            price: 19000,
            mrp: 20000,
            stock: 1,
            keySpecs: { ramGB: 12, available: false },
          },
        ],
      })
    );
    const fake = ai(
      { query: "phone" },
      { rankedIndexes: [1], factKeys: { 1: ["ramGB", "invented"] }, reasons: { 1: "Free charger" } }
    );
    const query = "black phone 12 GB RAM under 20k";
    expect((await chatTurn(query, [], fake)).products).toEqual([]);
    const sale = { categories: [{ category: "mobiles", discountPercent: 25 }] };
    const res = await chatTurn(query, [], fake, { sale });
    expect(res.products[0]).toMatchObject({
      sku: "large",
      price: 18750,
      reason: "RAM (GB): 12",
      options: { Color: "Black" },
    });
    fake.getSale = async () => null;
    expect((await chatTurn(query, [], fake, { sale })).products).toEqual([]);
  });

  it("rejects a SKU sold during ranking and an archived candidate between calls", async () => {
    const fake = ai({ query: "phone" }, null);
    const store = {
      save: async (d) => {
        store.saved = d;
        return "tok";
      },
      load: async () => store.saved,
    };
    await chatTurn("phone under 10k", [], fake, { store });
    await CatalogProduct.updateOne({ slug: "budget-phone" }, { $set: { status: "archived" } });
    expect((await rankStoredTurn("tok", fake, store)).products).toEqual([]);
    fake.answer.mockImplementation(async () => {
      await CatalogProduct.updateOne(
        { slug: "galaxy-gaming" },
        { $set: { "variants.0.stock": 0 } }
      );
      return { rankedIndexes: [1] };
    });
    expect((await chatTurn("Samsung phone", [], fake)).products).toEqual([]);
  });

  const remember = (result) => [
    {
      role: "assistant",
      content: result.structured.response.summary,
      search: result.structured.search,
      picks: result.products.map(({ _id, sku }) => ({ _id, sku })),
    },
  ];

  it("compares exact displayed SKUs in the requested order, then answers follow-ups without Gemini", async () => {
    await CatalogProduct.create(
      doc("fourth-phone", { title: "Fourth Phone", brand: "Poco", keySpecs: { batteryMah: 6000 } })
    );
    const fake = ai({ query: "phone", category: "mobiles" }, { rankedIndexes: [4, 2, 3, 1] });
    const store = {
      save: async (data) => {
        store.saved = data;
        return "tok";
      },
      load: async () => store.saved,
    };
    await chatTurn("phones under 1 lakh", [], fake, { store });
    const ranked = await rankStoredTurn("tok", fake, store);
    expect(ranked.products).toHaveLength(4);
    const selected = [ranked.products[1], ranked.products[3]];
    const result = await chatTurn("compare the second and fourth", remember(ranked), {});
    expect(result.products.map((p) => p.sku)).toEqual(selected.map((p) => p.sku));
    expect(result.structured.comparison.titles).toEqual(selected.map((p) => p.title));
    const next = await chatTurn("Which is cheaper?", remember(result), {});
    const cheapest = selected.slice().sort((a, b) => a.price - b.price)[0];
    expect(next.structured.response.summary).toContain(cheapest.title);
    const single = await chatTurn("second one", remember(result), {});
    expect(single.products[0].sku).toBe(selected[1].sku);
    const camera = await chatTurn("Which has the best camera?", remember(result), {});
    expect(camera.structured.response.summary).toMatch(/can’t verify/);
    expect(camera.structured.comparison.rows.find((r) => r.label === "Main camera").values).toEqual(
      ["Unknown", "Unknown"]
    );
    const telugu = await chatTurn("రెండో మరియు నాలుగో పోల్చండి", remember(ranked), {});
    expect(telugu.products.map((p) => p.sku)).toEqual(selected.map((p) => p.sku));
    const hinglish = await chatTurn("pehla aur doosra compare karo", remember(result), {});
    expect(hinglish.products.map((p) => p.sku)).toEqual(selected.map((p) => p.sku));
  });

  it("answers why one displayed pick was listed above another instead of filtering to a brand", async () => {
    await CatalogProduct.create(
      doc("cmf-phone-2-pro", {
        title: "CMF Phone 2 Pro",
        brand: "Nothing",
        searchText: "budget phone 120Hz",
        priceRange: { min: 18999, max: 18999 },
        keySpecs: { ramGB: 8, batteryMah: 5000, refreshRateHz: 120 },
      }),
      doc("vivo-y31-5g", {
        title: "vivo Y31 5G",
        brand: "vivo",
        searchText: "budget phone big battery",
        priceRange: { min: 19999, max: 19999 },
        keySpecs: { ramGB: 4, batteryMah: 6500, refreshRateHz: 120 },
      })
    );
    const fake = ai({ query: "phone", category: "mobiles", maxPrice: 19999 }, null);
    const first = await chatTurn("phones under 20k", [], fake);
    const titles = first.products.map((p) => p.title);
    expect(titles).toEqual(expect.arrayContaining(["CMF Phone 2 Pro", "vivo Y31 5G"]));
    const history = remember(first);
    for (const question of [
      "Why u suggested cmf over vivo y31",
      "Phone under 20k when i asked this question u suggested cmf over vivo y31",
    ]) {
      const answer = await chatTurn(question, history, {});
      expect(answer.structured.outcome).toBe("comparison");
      expect(answer.products.map((p) => p.title)).toEqual(["CMF Phone 2 Pro", "vivo Y31 5G"]);
      expect(answer.structured.search.brand).toBeFalsy();
      const upper = titles.indexOf("CMF Phone 2 Pro") < titles.indexOf("vivo Y31 5G");
      expect(answer.structured.response.summary).toBe(
        "I listed " +
          (upper ? "CMF Phone 2 Pro above vivo Y31 5G" : "vivo Y31 5G above CMF Phone 2 Pro") +
          " for this search. Here’s how they compare on verified details."
      );
      expect(answer.structured.response.points.join(" ")).toMatch(/costs ₹1,000 more/);
    }
    const single = await chatTurn("why did you suggest vivo?", history, {});
    expect(single.structured.outcome).toBe("comparison");
    expect(single.products[0].title).toBe("vivo Y31 5G");
    expect(single.products).toHaveLength(2);
    expect((await chatTurn("cmf or vivo y31?", history, {})).structured.outcome).toBe("comparison");
    // Asking for more of one brand is still a search
    const vivo = await chatTurn("show me vivo phones instead", history, fake);
    expect(vivo.structured.outcome).not.toBe("comparison");
    expect(vivo.structured.search.brand).toBe("vivo");
  });

  it("matches a displayed product only by a name that singles it out", async () => {
    const { namedPicks } = await import("../services/aiSearch.js");
    const shown = [
      { ref: 1, title: "Samsung Galaxy S25", brand: "Samsung" },
      { ref: 2, title: "Samsung Galaxy S26", brand: "Samsung" },
      { ref: 3, title: "OnePlus 15", brand: "OnePlus" },
      { ref: 4, title: "OnePlus 15R", brand: "OnePlus" },
    ];
    const refs = (m) => namedPicks(m, shown).map((n) => n.ref);
    expect(refs("why s26 over s25")).toEqual([2, 1]);
    expect(refs("samsung or galaxy?")).toEqual([]);
    expect(refs("is oneplus 15 better than 15r")).toEqual([3, 4]);
    expect(refs("phones under 15k")).toEqual([]);
  });

  it("rechecks stock and never renumbers missing or invalid references", async () => {
    const res = await chatTurn("phones", [], ai({}, null));
    const history = remember(res);
    for (const message of ["fourth one", "is it good?", "compare the first"]) {
      expect((await chatTurn(message, history, {})).structured.outcome).toBe("clarify");
    }
    await CatalogProduct.updateOne(
      { _id: res.products[0]._id },
      { $set: { "variants.0.stock": 0 } }
    );
    expect((await chatTurn("first one", history, {})).structured.outcome).toBe("clarify");
    history[0].picks[0]._id = { $ne: null };
    expect((await chatTurn("second one", history, {})).structured.outcome).toBe("clarify");
  });

  it("increases a strict budget, keeps gaming and brand preferences, resets on a new category", async () => {
    const fake = ai({ query: "gaming phone", category: "mobiles" }, null);
    const first = await chatTurn("gaming phone under 30k prefer Samsung", [], fake);
    const second = await chatTurn("increase my budget by 5k", remember(first), fake);
    expect(second.structured.search).toMatchObject({
      maxPrice: 34999,
      category: "mobiles",
      preferredBrand: "Samsung",
      query: "gaming phone",
    });
    expect(second.products.every((p) => p.price < 35000)).toBe(true);
    const third = await chatTurn("raise it to 40k", remember(second), fake);
    expect(third.products[0].brand).toBe("Samsung");
    const cheaper = await chatTurn("show cheaper options", remember(third), fake);
    expect(cheaper.structured.search.maxPrice).toBe(8999);
    const laptop = await chatTurn("laptop for coding", remember(third), ai({}, null));
    expect(laptop.structured.search).toMatchObject({ category: "laptops", maxPrice: null });
    expect(laptop.structured.search.preferredBrand).toBeUndefined();
    expect((await chatTurn("start over", remember(third), {})).structured.outcome).toBe("reset");
  });

  it("keeps the requested price after clarification and rejects an impossible reduction", async () => {
    const first = await chatTurn("under 10k", [], {});
    expect(first.structured.outcome).toBe("clarify");
    const next = await chatTurn("phones", remember(first), ai({}, null));
    expect(next.products.map((p) => p.slug)).toEqual(["budget-phone"]);
    expect((await chatTurn("reduce by 20k", remember(next), {})).structured.outcome).toBe(
      "clarify"
    );
  });

  it.each([
    "phone under 30k",
    "30k ke andar phn dikhao",
    "30k lopu phone kavali",
    "₹౩౦,౦౦౦ లోపు ఫోన్ చూపించండి",
    "gamming phne undr 30k",
  ])("applies the same ceiling for %s", async (message) => {
    const result = await chatTurn(message, [], ai({}, null));
    expect(result.products.map((p) => p.slug)).toEqual(["budget-phone"]);
    expect(result.structured.search.maxPrice).toBe(29999);
  });

  it("handles a direct new budget, retains gaming through a filter change and preserves generation numbers", async () => {
    const fake = ai({ query: "gaming phone", category: "mobiles" }, null);
    const first = await chatTurn("gaming phone under 30k", [], fake);
    const changed = await chatTurn("make it 40k", remember(first), fake);
    expect(changed.structured.search.maxPrice).toBe(40000);
    const filtered = await chatTurn(
      "Samsung only",
      remember(changed),
      ai({ query: "Samsung phone" }, null)
    );
    expect(filtered.structured.search.query).toMatch(/gaming/);
    expect(filtered.products.map((p) => p.brand)).toEqual(["Samsung"]);
    const laptop = await chatTurn("12th gen laptop", [], ai({}, null));
    expect(laptop.structured.search.category).toBe("laptops");
  });

  it("shows the actual upgrade price and relative pros, value and budget for two variants", async () => {
    await CatalogProduct.updateOne(
      { slug: "budget-phone" },
      { $set: { keySpecs: { ramGB: 8, batteryMah: 6000 } } }
    );
    await CatalogProduct.updateOne(
      { slug: "galaxy-gaming" },
      { $set: { keySpecs: { ramGB: 12, batteryMah: 5000 } } }
    );
    const result = await chatTurn(
      "gaming phone under 40k",
      [],
      ai({ query: "gaming phone" }, { rankedIndexes: [1, 2] })
    );
    expect(result.products[0].advice.badges).toContain("Best overall");
    const cheap = result.products.find((p) => p.price === 9000);
    expect(cheap.advice.badges).toEqual(expect.arrayContaining(["Budget pick", "Best value"]));
    expect(cheap.advice.tradeoffs.join(" ")).toContain("RAM 8 GB vs 12 GB");
    const next = await chatTurn("Is it worth the extra 5000?", remember(result), {});
    expect(next.structured.response.points.join(" ")).toContain("₹26,000 more");
    expect(next.structured.response.points.join(" ")).toContain("12 GB RAM");
  });

  it("summarises conflicting verified reviews, excludes hidden ones and does not forward raw comments", async () => {
    const { default: Review } = await import("../models/CatalogReview.js");
    const product = await CatalogProduct.findOne({ slug: "budget-phone" });
    const id = () => new CatalogProduct()._id;
    await Review.insertMany(
      [5, 1, 2, 5].map((stars, i) => ({
        productId: product._id,
        slug: product.slug,
        orderId: id(),
        userId: id(),
        displayName: "Private name",
        stars,
        body: "Battery discussion with private text",
        status: i === 3 ? "hidden" : "published",
      }))
    );
    const fake = ai({ query: "phone" }, { rankedIndexes: [1], reviewTopics: { 1: "made up" } });
    const result = await chatTurn("phone under 10000", [], fake);
    const summary = result.products[0].advice.review;
    expect(summary).toContain("3 verified reviews");
    expect(summary).toContain("3 mention battery (1 high, 2 low)");
    expect(summary).not.toContain("made up");
    const prompt = fake.answer.mock.calls[0][0];
    expect(prompt).toContain("verifiedReviews");
    expect(prompt).not.toMatch(/private text|Private name/i);
    await Review.deleteMany({ stars: { $lt: 5 } });
    const sparse = await chatTurn("reviews of the first one", remember(result), {});
    expect(sparse.products[0].advice.review).toContain("Too few reviews");
  });

  it("finds similar and cheaper alternatives to one specific card and respects its constraints", async () => {
    const fake = ai({ query: "phone" }, null);
    const initial = await chatTurn("phone under 40k", [], fake);
    const n = initial.products.findIndex((c) => c.price === 35000) + 1;
    for (const request of ["similar to #" + n, "cheaper than #" + n]) {
      const res = await chatTurn(request, remember(initial), fake);
      expect(res.products.map((c) => c.slug)).toEqual(["budget-phone"]);
    }
  });

  it("offers only confirmed Bluetooth accessories for an available device", async () => {
    const fake = ai({ query: "phone" }, null);
    const first = await chatTurn("phone under 10k", [], fake);
    const history = remember(first);
    expect(
      (await chatTurn("accessories for the first one", history, fake)).structured.outcome
    ).toBe("clarify");
    await CatalogProduct.updateOne(
      { slug: "budget-phone" },
      { $set: { specs: { Connectivity: { bluetooth: "Bluetooth 5.3" } } } }
    );
    await CatalogProduct.insertMany(
      ["Bluetooth", "USB"].map((c, i) =>
        doc("audio-" + i, { category: "audio", title: "headphones", keySpecs: { connectivity: c } })
      )
    );
    const next = await chatTurn("accessories for the first one", history, fake);
    expect(next.products.map((c) => c.slug)).toEqual(["audio-0"]);
    expect(next.structured.response.points.join(" ")).toMatch(/Bluetooth/);
  });

  it("applies browsing hints only to eligible results and separates conditional Prime pricing", async () => {
    const fake = ai({ query: "phone" }, { rankedIndexes: [1] });
    const preferences = [{ brand: "Apple", category: "mobiles" }];
    const picked = await chatTurn("phone", [], fake, { preferences });
    expect(picked.products[0].brand).toBe("Apple");
    expect(picked.products[0].advice.benefits).toContain("Brand you recently viewed");
    const sale = {
      categories: [{ category: "mobiles", discountPercent: 70, primeDiscountPercent: 80 }],
    };
    const res = await chatTurn("Redmi phone under 10k", [], fake, { sale, preferences });
    expect(res.products[0].price).toBe(7500);
    expect(res.products[0].advice.sale).toContain("₹1,500");
    expect(res.products[0].advice.prime).toContain("₹5,000");
    expect((await chatTurn("Redmi phone under 6k", [], fake, { sale })).products).toEqual([]);
  });
  it("answers in two phases: diversified results first, model picks with the token", async () => {
    const saved = new Map();
    const store = {
      save: jest.fn(async (d) => {
        saved.set("tok", d);
        return "tok";
      }),
      load: jest.fn(async (t) => saved.get(t) || null),
    };
    const fake = ai(
      { query: "phone" },
      { rankedIndexes: [2], reasons: { 2: "Cheapest" }, response: { summary: "Picked." } }
    );

    const first = await chatTurn("phone", [], fake, { store });
    expect(first.rank).toEqual({ token: "tok" });
    expect(first.products.length).toBeGreaterThan(0);
    expect(first.products.every((p) => !p.reason)).toBe(true);
    expect(fake.answer).not.toHaveBeenCalled();

    const second = await rankStoredTurn("tok", fake, store);
    expect(fake.answer).toHaveBeenCalledTimes(1);
    expect(second.reranked).toBe(true);
    expect(second.products).toHaveLength(1);
    expect(second.products[0].reason).toBe("Battery (mAh): 5000");
    expect(second.structured.response.summary).toMatch(/is ₹/);
    expect(await rankStoredTurn("missing", fake, store)).toBeNull();
  });
});

describe("diversify", () => {
  it("keeps at most two products per brand in the top results", () => {
    const docs = ["A", "A", "A", "B", "A", "C"].map((brand, i) => ({ brand, i }));
    expect(diversify(docs).map((d) => d.i)).toEqual([0, 1, 3, 5]);
    expect(
      diversify([
        { brand: "A", i: 0 },
        { brand: "A", i: 1 },
        { brand: "A", i: 2 },
      ]).map((d) => d.i)
    ).toEqual([0, 1, 2]);
  });
});
it("rejects model substitutions, boolean picks and unsupported fact keys", () => {
  expect(sanitizeIntent({ query: "S24", maxPrice: true }, "S25 under 40k")).toMatchObject({
    query: "S25 under 40k",
    maxPrice: null,
  });
  const result = applyRanking([doc("a"), doc("b")], {
    rankedIndexes: [true, "2", {}, -1],
    factKeys: { 1: "free gift" },
  });
  expect(result.reranked).toBe(false);
  expect(result.items[0].keys).toEqual([]);
});

it("removes only the chosen chip and keeps hard limits", async () => {
  const { planTurn } = await import("../services/aiConversation.js");
  const intent = { query: "phone", brand: "Samsung", maxPrice: 40000, minPrice: 10000, is5G: true };
  expect(planTurn("Remove brand filter", { intent }).adjusted).toEqual({
    query: "phone",
    maxPrice: 40000,
    minPrice: 10000,
    is5G: true,
  });
  expect(planTurn("Remove budget filter", { intent }).adjusted).toEqual({
    query: "phone",
    brand: "Samsung",
    is5G: true,
  });
});

it("keeps model searches and ingredient names separate from accessory and colour filters", () => {
  expect(enforceLimits({}, "iPhone 16 under ₹500", [])).toMatchObject({
    category: "mobiles",
    maxPrice: 499,
  });
  expect(enforceLimits({}, "case for iPhone 16", []).category).toBeUndefined();
  expect(enforceLimits({}, "green tea toner", []).color).toBeUndefined();
  expect(enforceLimits({}, "green phone", []).color).toBe("green");
});
