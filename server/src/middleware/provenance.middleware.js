import { env } from "../config/env.js";
import {
  runWithProvenance,
  summarizeProvenance,
} from "../services/aiProvenance.js";

/*
 * Opens a provenance collector for exactly one HTTP request.
 *
 * Provenance is only added to the response when EXPOSE_AI_PROVENANCE=true,
 * so default responses are unchanged. When enabled, the response carries:
 *
 *   - header  X-AI-Provenance: live | mock | fallback | none
 *   - body    provenance: { source, calls, live, mock, fallback, reasons }
 *
 * The summary is computed when the response is sent, so it covers every AI
 * call made while handling the request.
 */
export const provenanceMiddleware = (req, res, next) => {
  runWithProvenance(() => {
    if (env.EXPOSE_AI_PROVENANCE) {
      const originalJson = res.json.bind(res);

      res.json = (payload) => {
        const provenance = summarizeProvenance();

        if (!res.headersSent) {
          res.set("X-AI-Provenance", provenance.source);
        }

        const body =
          payload &&
          typeof payload === "object" &&
          !Array.isArray(payload)
            ? { ...payload, provenance }
            : payload;

        return originalJson(body);
      };
    }

    next();
  });
};