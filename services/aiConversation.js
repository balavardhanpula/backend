// Normalize whole shopping terms only. Keep model names and model numbers intact.
const terms = [
  [/ఫోన్లు|ఫోన్స్|ఫోన్|\b(?:phn|fone|phne|moblie|mobail)s?\b/gi, "phone"],
  [/ల్యాప్‌టాప్|ల్యాప్టాప్|\b(?:laptp|laptpo|labtop)\b/gi, "laptop"],
  [/గేమింగ్|\b(?:gamming|gamng)\b/gi, "gaming"],
  [/కెమెరా|కెమేరా|\b(?:camra|cammera)\b/gi, "camera"],
  [/బ్యాటరీ|\b(?:batery|battrey)\b/gi, "battery"],
  [/బడ్జెట్|\b(?:budjet|bugdet)\b/gi, "budget"],
  [/మొదటి|\bpehl[ai]\b/gi, "first"],
  [/రెండో|రెండవ|\b(?:dusra|doosra)\b/gi, "second"],
  [/మూడో|మూడవ|\bteesra\b/gi, "third"],
  [/నాలుగో|నాలుగవ|\bchautha\b/gi, "fourth"],
  [/పోల్చండి|పోల్చు|\b(?:polchu|comapre|compre)\b/gi, "compare"],
  [/ఏది|\b(?:kaunsa|kaun sa|edi)\b/gi, "which"],
  [/చౌకగా|\b(?:sasta|saste|cheap[e]?r)\b/gi, "cheaper"],
  [/వేలు|వేల|\b(?:hazar|hazaar|velu)\b/gi, "thousand"],
  [/లోపు|\b(?:lopu|ke andar|ke neeche|se kam)\b/gi, "belowLimit"],
  [/చూపించు|చూపించండి|కావాలి|\b(?:chahiye|dikhao|kavali|chupinchu)\b/gi, "show"],
];

export function normalizeShoppingText(raw) {
  let text = raw.replace(/[౦-౯]/g, (c) => String(c.charCodeAt(0) - 0xc66));
  for (const [pattern, word] of terms) text = text.replace(pattern, " " + word + " ");
  return text
    .replace(/\bundr\b/gi, "under")
    .replace(/(₹?\s*\d[\d,.]*\s*(?:k|thousand|lakh)?)\s+(belowLimit)\b/gi, " under $1 ")
    .replace(/belowLimit/g, "under")
    .replace(/\s+/g, " ")
    .trim();
}

// Only retain typed filters and catalog references, never client prices or specs.
export function readContext(history, sanitize) {
  const turn = history
    ?.slice(history.findLastIndex((m) => m?.reset === true) + 1)
    .findLast((m) => m?.role === "assistant" && m.search);
  if (!turn || typeof turn.search.query !== "string" || !turn.search.query.trim()) return null;
  const s = turn.search;
  const intent = sanitize(s, s.query.slice(0, 200));
  if (s.category === "fashion") intent.category = "fashion";
  for (const k of ["size", "color", "preferredBrand", "audioType", "productType"])
    if (typeof s[k] === "string") intent[k] = s[k].slice(0, 50);
  for (const k of ["shoes", "anc", "wirelessCharging", "approximate", "bluetooth"])
    if (s[k] === true) intent[k] = true;
  if (Number.isInteger(s.storageGB) && s.storageGB > 0) intent.storageGB = s.storageGB;
  if (s.maxPrice === 0) intent.maxPrice = 0;
  const refs = Array.isArray(turn.picks) ? turn.picks.slice(0, 4) : [];
  const valid = refs.every(
    (p) =>
      typeof p?._id === "string" &&
      /^[a-f\d]{24}$/i.test(p._id) &&
      typeof p.sku === "string" &&
      p.sku.length > 0 &&
      p.sku.length <= 150
  );
  return { intent, refs: valid ? refs.map(({ _id, sku }) => ({ _id, sku })) : [] };
}

export function clarify(summary, search) {
  return {
    structured: {
      outcome: "clarify",
      response: { summary, points: [] },
      ...(search ? { search } : {}),
    },
    products: [],
  };
}

const topics = [
  [/\b(?:phones?|smartphones?|mobiles?|iphone)\b/i, "mobiles"],
  [/\blaptops?\b/i, "laptops"],
  [/\btablets?\b/i, "tablets"],
  [/\b(?:earbuds?|headphones?|tws)\b/i, "audio"],
  [/\b(?:shoes?|sneakers?|shirts?|jeans|sarees?|dresses)\b/i, "fashion"],
  [/\b(?:smartwatches|watch|watches)\b/i, "wearables"],
  [/\btvs?\b/i, "tvs"],
  [/\bmonitors?\b/i, "monitors"],
];

export function planTurn(message, context) {
  const previous = context?.intent;
  const topic = topics.find(([re]) => re.test(message))?.[1];
  if (/^(?:start over|new search|reset|clear filters)[.!]?$/i.test(message))
    return {
      reply: {
        products: [],
        structured: {
          outcome: "reset",
          response: { summary: "What would you like to shop for?", points: [] },
        },
      },
    };
  if (
    previous &&
    !/\b(accessories|accessory|pair with|goes with)\b/i.test(message) &&
    ((topic && previous.category && topic !== previous.category.split("-")[0]) ||
      /\b(?:start over|new search|forget (?:that|those|it)|switch to)\b/i.test(message))
  )
    return { fresh: true };
  // Filter chips change one typed constraint without asking the model to infer it again.
  const remove = message.match(
    /^remove (budget|brand|colour|size|storage|ram|5g|battery|wireless charging|noise cancellation) filter$/i
  );
  if (previous && remove) {
    const fields = {
      budget: ["minPrice", "maxPrice", "approximate"],
      brand: ["brand", "preferredBrand"],
      colour: ["color"],
      size: ["size"],
      storage: ["storageGB"],
      ram: ["minRamGB"],
      "5g": ["is5G"],
      battery: ["minBatteryMah"],
      "wireless charging": ["wirelessCharging"],
      "noise cancellation": ["anc"],
    };
    const adjusted = { ...previous };
    for (const key of fields[remove[1].toLowerCase()]) delete adjusted[key];
    return { adjusted };
  }
  // Keep numerical specifications (e.g. "increase RAM to 12GB") out of budget arithmetic.
  const budget = message.match(
    /\b(increase|raise|change|set|make|add|reduce|decrease|lower|extend|bump)\s+(?:(?:my|the|our|current|maximum|price|budget|limit|it|another|an|extra|up)\s+)*(?:(to|by)\s+)?(?:₹|rs\.?|inr)?\s*(\d[\d,]*(?:\.\d+)?)\s*(k|thousand|lakh)?\b(?!\s*(?:gb|mah|hz|inch|kg|mp)\b)/i
  );
  if (budget) {
    const [, action, operator, n, unit] = budget;
    const absolute = operator?.toLowerCase() === "to" || /^(make|change|set)$/i.test(action);
    if (!absolute && !previous?.maxPrice)
      return { reply: clarify("What maximum budget should I use?") };
    const amount = parsePrice(n + (unit || ""));
    const maxPrice = absolute
      ? amount
      : previous.maxPrice + (/reduce|decrease|lower/i.test(action) ? -amount : amount);
    if (
      !Number.isSafeInteger(maxPrice) ||
      maxPrice <= 0 ||
      maxPrice > 10000000 ||
      maxPrice < (previous?.minPrice || 0)
    )
      return { reply: clarify("What price range should I use instead?") };
    if (!previous)
      return {
        reply: clarify("What are you shopping for within that budget?", {
          query: message,
          maxPrice,
        }),
      };
    return { adjusted: { ...previous, maxPrice, approximate: false } };
  }
  const positions = [];
  const ordinal = ["first", "second", "third", "fourth", "fifth", "sixth"];
  const compare = /\b(compare|versus|vs|difference|comparison)\b/i.test(message);
  for (const m of message
    .toLowerCase()
    .matchAll(/\b(first|second|third|fourth|fifth|sixth|last|\d+(?:st|nd|rd|th))\b|#(\d+)\b/g)) {
    if (/^\s*(gen(?:eration)?|edition)\b/i.test(message.slice(m.index + m[0].length))) continue;
    const n =
      m[0] === "last"
        ? context?.refs.length
        : ordinal.includes(m[0])
          ? ordinal.indexOf(m[0]) + 1
          : parseInt(m[1] || m[2], 10);
    if (!positions.includes(n)) positions.push(n);
  }
  if (compare && !positions.length && /\bcompare\s+\d+\s*(?:and|vs|,|&)\s*\d+\b/i.test(message))
    positions.push(...new Set(message.match(/\d+/g).map(Number)));
  const metric =
    /\b(camera|battery|ram|display|screen|storage|price|cheapest|lightest|cheaper|processor|charging|refresh rate|5g)\b/i.test(
      message
    );
  const chooser = /\b(which|among|these|those|them|both|of the|it|that one)\b/i.test(message);
  if (
    !positions.length &&
    !compare &&
    !topic &&
    /\b(which|what)\b/i.test(message) &&
    !previous &&
    !metric
  )
    return {};
  // Product-relative searches act on the displayed order, including individual SKUs.
  if (context?.refs.length) {
    const accessories = /\b(accessories|accessory|pair with|goes with)\b/i.test(message);
    const similar = /\b(similar|alternatives?|more like)\b/i.test(message);
    const cheaperRequest =
      /\bcheaper\b/i.test(message) && !/\b(which|compare|vs|versus)\b/i.test(message);
    const tradeoff = /\b(worth|extra|trade.?offs?|pros and cons|upgrade|reviews?)\b/i.test(message);
    if (accessories || similar || cheaperRequest || tradeoff) {
      if (positions.some((n) => !n || n > context.refs.length))
        return { reply: clarify("Which of the displayed options do you mean?") };
      const refs = positions.length ? positions.map((n) => context.refs[n - 1]) : context.refs;
      if (accessories && refs.length !== 1)
        return {
          reply: clarify(
            "Which product do you want accessories for? Try “accessories for the first one”."
          ),
        };
      if (accessories) return { accessory: refs[0] };
      if (refs.length !== 2 && /\b(worth|extra|upgrade)\b/i.test(message))
        return {
          reply: clarify(
            "Which two options should I compare? For example, ask if the second is worth the extra cost over the first."
          ),
        };
      if (cheaperRequest) return { cheaper: true, source: refs };
      if (similar) return { similar: true, source: refs };
      return { selected: refs };
    }
  }

  if (
    previous &&
    !positions.length &&
    !compare &&
    /\b(instead|only|prefer|budget|change|make it|show me more)\b/i.test(message)
  )
    return { refine: true };
  if (
    positions.length ||
    compare ||
    ((!topic || (previous && chooser)) &&
      (chooser || (metric && previous && !/\d/.test(message))) &&
      !/\b(show|find|want|under|instead|more like)\b/i.test(message))
  ) {
    const refs = context?.refs || [];
    if (!refs.length)
      return {
        reply: clarify(
          "Which products should I look at? Search for them first so I can check their current variants."
        ),
      };
    if (positions.some((n) => !n || n > refs.length))
      return {
        reply: clarify("I have " + refs.length + " options here. Which positions did you mean?"),
      };
    if (!positions.length && refs.length > 1 && /\b(it|that one)\b/i.test(message))
      return { reply: clarify("Which option do you mean? You can say “the second one”.") };
    const selected = positions.length ? positions.map((n) => refs[n - 1]) : refs;
    if (compare && selected.length < 2)
      return { reply: clarify("Which other option should I compare it with?") };
    return { selected };
  }
  if (
    !topic &&
    !previous &&
    /^(?:show |find |best |want |some |me |products? |options? |something |for )*(?:under|within|up to|budget|around)\s*₹?\s*[\d,.]+\s*(k|thousand|lakh)?[?.! ]*$/i.test(
      message
    )
  )
    return { reply: clarify("What are you shopping for within that budget?", { query: message }) };
  return { refine: !!previous };
}

export function refineIntent(previous, current, message, explicit) {
  const next = { ...previous };
  for (const [k, v] of Object.entries(explicit))
    if (v != null && k !== "query" && k !== "clarify") next[k] = v;
  if (explicit.brand) delete next.preferredBrand;
  if (explicit.preferredBrand) next.brand = null;
  if (/\b(any brand|all brands|other brands)\b/i.test(message)) {
    next.brand = null;
    delete next.preferredBrand;
  }
  if (/\b(no budget|any price|remove (?:the )?budget)\b/i.test(message)) {
    next.minPrice = null;
    next.maxPrice = null;
    next.approximate = false;
  }
  if (explicit.maxPrice != null && !explicit.approximate) {
    if (previous.approximate && explicit.minPrice == null) next.minPrice = null;
    next.approximate = false;
  }
  if (!next.category) next.category = current.category;

  if (current.minRamGB && !next.minRamGB) next.minRamGB = current.minRamGB;
  if (current.is5G) next.is5G = true;
  if (current.sort) next.sort = current.sort;
  if (current.maxPrice && !next.maxPrice && !/any price|no budget|remove/i.test(message))
    next.maxPrice = current.maxPrice;
  if (current.minBatteryMah && !next.minBatteryMah) next.minBatteryMah = current.minBatteryMah;
  if (!next.brand && !next.preferredBrand && !/brands?/i.test(message)) next.brand = current.brand;
  if (explicit.maxPrice == null && /^\s*₹?\s*[\d,]+\s*k?\s*$/i.test(message))
    next.maxPrice = parsePrice(message);
  next.query =
    current.query === message ? (previous.query + " " + message).slice(-200) : current.query;
  if (
    /\b(gaming|coding|photography|running)\b/i.test(previous.query) &&
    !/\b(instead|gaming|coding|photography|running)\b/i.test(next.query)
  ) {
    next.query = (previous.query + " " + next.query).slice(0, 200);
  }
  return next;
}

function parsePrice(text) {
  const scale = /lakh/i.test(text) ? 100000 : /k|thousand/i.test(text) ? 1000 : 1;
  return Number(text.replace(/[^0-9.]/g, "")) * scale;
}
