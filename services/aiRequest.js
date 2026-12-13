import { AsyncLocalStorage } from "node:async_hooks";

// Disconnecting one shopper must never cancel another shopper's generation.
export const requests = new AsyncLocalStorage();
export function answerRequest(req, res, next) {
  res.set("Cache-Control", "no-store");
  const controller = new AbortController();
  res.once("close", () => {
    if (!res.writableEnded) controller.abort();
  });
  requests.run(controller.signal, next);
}
