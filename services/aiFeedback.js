import mongoose from "mongoose";
import { randomUUID, createHmac, timingSafeEqual } from "node:crypto";

// A signed receipt identifies an answer without retaining the question, account or products.
export const Feedback = mongoose.model(
  "AssistantFeedback",
  new mongoose.Schema(
    {
      _id: String,
      helpful: { type: Boolean, required: true },
      createdAt: { type: Date, default: Date.now, index: true },
    },
    { versionKey: false }
  )
);
const sign = (id) =>
  createHmac("sha256", process.env.JWT_SECRET)
    .update("assistant-feedback/" + id)
    .digest("hex");
export function issueReceipt(res) {
  if (!process.env.JWT_SECRET) return;
  const id = randomUUID();
  res.append("Access-Control-Expose-Headers", "X-Answer-Receipt");
  res.set("X-Answer-Receipt", id + "." + sign(id));
}
export async function feedback(req, res) {
  const { receipt, helpful } = req.body || {};
  if (
    typeof helpful !== "boolean" ||
    typeof receipt !== "string" ||
    !/^([a-f0-9-]{36})\.[a-f0-9]{64}$/.test(receipt) ||
    !process.env.JWT_SECRET
  )
    return res.sendStatus(400);
  const [id, signature] = receipt.split(".");
  if (!timingSafeEqual(Buffer.from(signature), Buffer.from(sign(id)))) return res.sendStatus(400);
  try {
    await Feedback.create({ _id: id, helpful });
    return res.sendStatus(201);
  } catch (error) {
    return res.sendStatus(error.code === 11000 ? 409 : 503);
  }
}
