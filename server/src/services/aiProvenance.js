import { AsyncLocalStorage } from "node:async_hooks";

/*
 * Per-request AI provenance.
 *
 * One interview request can trigger several Gemini calls (for example
 * evaluate + generate-next-question). Every call records how it was
 * resolved, and the request is summarized with worst-wins semantics:
 *
 *   any "fallback"  -> "fallback"
 *   else any "mock" -> "mock"
 *   else any "live" -> "live"
 *   no AI call      -> "none"
 *
 * A request is therefore only "live" if EVERY AI call in it was live.
 *
 * Only fixed reason codes are stored, never raw provider error text.
 */

const storage = new AsyncLocalStorage();

export const runWithProvenance = (fn) =>
  storage.run({ calls: [] }, fn);

export const recordAiCall = ({ mode, reason }) => {
  const store = storage.getStore();

  if (!store) {
    return;
  }

  store.calls.push(reason ? { mode, reason } : { mode });
};

export const classifyCalls = (calls) => {
  const live = calls.filter((call) => call.mode === "live").length;
  const mock = calls.filter((call) => call.mode === "mock").length;
  const fallback = calls.filter((call) => call.mode === "fallback").length;

  let source = "none";

  if (fallback > 0) {
    source = "fallback";
  } else if (mock > 0) {
    source = "mock";
  } else if (live > 0) {
    source = "live";
  }

  const reasons = [
    ...new Set(calls.map((call) => call.reason).filter(Boolean)),
  ];

  return {
    source,
    calls: calls.length,
    live,
    mock,
    fallback,
    reasons,
  };
};

export const summarizeProvenance = () => {
  const store = storage.getStore();

  return classifyCalls(store ? store.calls : []);
};