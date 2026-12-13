import { embedding, generate } from "./gemini.js";
import crypto from "crypto";
import redis from "../utils/redis.js";
import { chatTurn, rankStoredTurn } from "./aiSearch.js";
import { getActiveSale } from "../controllers/sale.controller.js";
import dotenv from "dotenv";

dotenv.config();

if (!process.env.GEMINI_API_KEY) {
  console.error("Error: GEMINI_API_KEY is missing in .env file");
}

const CHAT_MODEL = process.env.GEMINI_CHAT_MODEL || "gemini-flash-lite-latest";
// Circuit breaker
const circuit = { failures: 0, lastFailure: 0, threshold: 3, resetMs: 60000 };

function isCircuitOpen() {
  if (circuit.failures >= circuit.threshold) {
    if (Date.now() - circuit.lastFailure < circuit.resetMs) return true;
    circuit.failures = 0; // reset after cooldown
  }
  return false;
}

function recordFailure() {
  circuit.failures++;
  circuit.lastFailure = Date.now();
}

function recordSuccess() {
  circuit.failures = 0;
}

const FALLBACK_RESPONSE = {
  structured: {
    response: {
      summary: "AI assistant is temporarily unavailable. Please use the search bar instead.",
      points: [],
    },
    followUp: "Try again in a minute.",
  },
  products: [],
};

export const embedText = (text, taskType) => embedding(text, taskType);
const SORT_VALUES = new Set(["price_asc", "price_desc", "rating_desc", "newest"]);

/**
 * Parses a free-text search query into the listing's filters. Grounded against the storefront
 * categories ([{ slug, name }]) so the model can't invent one; every field is validated before returning.
 */
export async function parseSearchQuery(nlQuery, categories) {
  const slugs = categories.map((c) => c.slug);
  const prompt = `
    You are a search-query parser for an Indian e-commerce store (prices in INR, ₹).

    Valid categories (answer with the slug before the colon, or null if none clearly match):
    ${categories.map((c) => `${c.slug}: ${c.name}`).join("\n    ")}

    User query: "${nlQuery}"

    Extract structured search filters. Only include a value if the user's text actually implies it -
    do not guess a price range or rating if the user didn't mention one.

    Required Output JSON Format:
    {
      "q": "residual free-text keywords to still search on (brand/product terms), or empty string",
      "category": "<one slug from the valid categories list, or null>",
      "minPrice": number or null,
      "maxPrice": number or null,
      "minRating": number (1-5) or null,
      "sort": "price_asc" | "price_desc" | "rating_desc" | "newest" | null
    }
  `;

  const parsed = await generate(prompt, { model: CHAT_MODEL, label: "parse" });
  const category =
    typeof parsed.category === "string" && slugs.includes(parsed.category) ? parsed.category : null;
  const sort = SORT_VALUES.has(parsed.sort) ? parsed.sort : null;
  const clampRating = (n) => (Number.isFinite(n) ? Math.min(5, Math.max(1, Math.round(n))) : null);
  const positiveOrNull = (n) => (Number.isFinite(n) && n >= 0 ? n : null);

  return {
    q: typeof parsed.q === "string" ? parsed.q.trim() : "",
    category,
    minPrice: positiveOrNull(parsed.minPrice),
    maxPrice: positiveOrNull(parsed.maxPrice),
    minRating: clampRating(parsed.minRating),
    sort,
  };
}

const model = process.env.AI_V2_MODEL || CHAT_MODEL;
const timeout = Number(process.env.AI_V2_TIMEOUT_MS || 7000);
function searchAi(progress) {
  const ai = {
    trace: crypto.randomUUID(),
    getSale: getActiveSale,
    intent: (prompt) => call(prompt, "intent", timeout),
    answer: (prompt, opts) => call(prompt, "answer", opts?.timeoutMs || timeout, progress),
    embed: (text) => embedding(text, "RETRIEVAL_QUERY", { timeout, trace: ai.trace }),
  };
  async function call(prompt, label, timeout, progress) {
    const options = { model, label, timeout, progress, trace: ai.trace };
    const level = process.env.AI_V2_THINKING_LEVEL;
    const thinkingConfig = model.includes("gemini-2.5")
      ? { thinkingBudget: 0 }
      : level
        ? { thinkingLevel: level.toUpperCase() }
        : undefined;
    try {
      return await generate(prompt, { ...options, thinkingConfig });
    } catch (error) {
      if (!thinkingConfig || !/thinking|invalid argument/i.test(error.message)) throw error;
      return generate(prompt, options);
    }
  }
  return ai;
}
// Phase-two state for two-phase answers: the rerank pool, kept in Redis for 10 minutes.
// The phase-two call may wait longer for the model (AI_V2_RANK_TIMEOUT_MS) because results are already shown.
const RANK_TTL_S = 600;
const RANK_TIMEOUT_MS = Number(process.env.AI_V2_RANK_TIMEOUT_MS || 25000);
const rankStore = {
  save: async (data) => {
    const token = crypto.randomUUID();
    await redis.set(`ai:rank:${token}`, JSON.stringify(data), "EX", RANK_TTL_S);
    return token;
  },
  load: async (token) => {
    const raw = await redis.get(`ai:rank:${token}`);
    return raw ? JSON.parse(raw) : null;
  },
};

/** Phase two of a two-phase answer: model picks and reasons, or null when the token is unknown. */
export async function rankChat(token, progress) {
  return rankStoredTurn(token, searchAi(progress), rankStore, {
    timeoutMs: RANK_TIMEOUT_MS,
    sale: await getActiveSale(),
  });
}

/** Main chat handler with circuit breaker. `twoPhase` returns results first and the model's picks via rankChat. */
export async function handleChat(
  message,
  history = [],
  { twoPhase = false, preferences = [] } = {}
) {
  try {
    if (!message) throw new Error("Empty message received");

    if (isCircuitOpen()) {
      console.warn("[WARN] AI circuit breaker is open, returning fallback");
      return FALLBACK_RESPONSE;
    }

    const greetingPatterns =
      /^(h+i+|hello|hey+|hola|greetings|namaste|sup|wassup|thanks|thank\s*you|ty|bye|good\s*(morning|afternoon|evening)|ok(?:ay)?|cool|awesome|nice|help)[\s.!?]*$/i;

    if (greetingPatterns.test(message.trim())) {
      return {
        structured: {
          response: {
            summary:
              "Hello! Welcome to VKart. I'm your digital shopping assistant. I can help you find products, compare specs, and check prices.",
            points: ["Try 'Best gaming laptop'", "Or 'Running shoes under 2000'"],
          },
          followUp: "What are you looking for today?",
        },
        products: [],
      };
    }

    const sale = await getActiveSale();
    const result = await chatTurn(
      message,
      history,
      searchAi(),
      twoPhase ? { store: rankStore, sale, preferences } : { sale, preferences }
    );
    recordSuccess();
    return {
      structured: result.structured,
      products: result.products,
      ...(result.rank ? { rank: result.rank } : {}),
    };
  } catch (error) {
    console.error("Chat error:", error.message);
    recordFailure();
    return FALLBACK_RESPONSE;
  }
}
