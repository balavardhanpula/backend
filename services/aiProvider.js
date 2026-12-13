import { embedding, generate } from "./gemini.js";
import crypto from "node:crypto";
export const CHAT_MODEL = process.env.GEMINI_CHAT_MODEL || "gemini-flash-lite-latest";
const model = process.env.AI_V2_MODEL || CHAT_MODEL;
const timeout = Number(process.env.AI_V2_TIMEOUT_MS || 7000);
export function searchAi(progress, getSale) {
  const ai = {
    trace: crypto.randomUUID(),
    getSale,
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
