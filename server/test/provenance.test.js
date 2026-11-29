// Phase 1 tests: AI provenance (live / mock / fallback) for ABTalks.
// No Gemini calls: the provider is a mock injected through the test hook,
// and global fetch is replaced with a function that fails if anything
// tries to reach the network.

import { describe, it, beforeEach, afterEach, mock } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

import { env } from "../src/config/env.js";
import {
  runWithProvenance,
  summarizeProvenance,
  classifyCalls,
} from "../src/services/aiProvenance.js";
import {
  generateStructuredResponse,
  __setAiClientFactoryForTests,
} from "../src/services/aiService.js";
import {
  startInterview,
  submitInterviewAnswer,
} from "../src/services/interviewService.js";
import { provenanceMiddleware } from "../src/middleware/provenance.middleware.js";

// ---------- helpers ----------

const questionSchema = {
  type: "object",
  properties: { text: { type: "string" }, difficulty: { type: "string" } },
};

const evaluationSchema = {
  type: "object",
  properties: { score: { type: "number" } },
};

const questionJson = JSON.stringify({
  text: "Explain how an embedding index trades recall for latency.",
  difficulty: "intermediate",
});

const evaluationJson = JSON.stringify({
  score: 7,
  understanding: "developing",
  strengths: ["Clear"],
  gaps: ["Trade-offs"],
  technicalAccuracy: "partial",
  depth: "moderate",
  needsFollowUp: false,
  followUpFocus: "",
  recommendedAction: "change_topic",
});

const isEvaluationCall = (args) =>
  Boolean(args?.config?.responseSchema?.properties?.score);

const liveAnswer = (args) => ({
  text: isEvaluationCall(args) ? evaluationJson : questionJson,
});

const providerError = (status, message) =>
  Object.assign(new Error(message), { status });

// Mock provider: handler(args, callNumber) returns a response or throws.
const makeProvider = (handler) => {
  const calls = [];

  return {
    calls,
    factory: () => ({
      models: {
        generateContent: async (args) => {
          calls.push(args);
          return handler(args, calls.length);
        },
      },
    }),
  };
};

const candidate = {
  name: "Test Candidate",
  role: "Engineer",
  experience: "2 years",
  completedMissions: [],
  attempts: [],
  skippedTopics: [],
  learningSignals: { strengths: [], weaknesses: [], repeatedAttempts: [] },
};

const fakeRes = () => {
  const state = { headers: {}, body: undefined };

  const res = {
    headersSent: false,
    set(name, value) {
      state.headers[name] = value;
      return res;
    },
    status() {
      return res;
    },
    json(payload) {
      state.body = payload;
      res.headersSent = true;
      return res;
    },
  };

  return { res, state };
};

let savedEnv;
let savedFetch;

beforeEach(() => {
  savedEnv = {
    mode: env.INTERVIEW_AI_MODE,
    key: env.GEMINI_API_KEY,
    expose: env.EXPOSE_AI_PROVENANCE,
  };

  env.INTERVIEW_AI_MODE = "live";
  env.GEMINI_API_KEY = "test-key-not-real";
  env.EXPOSE_AI_PROVENANCE = false;

  savedFetch = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error("Network access is disabled in tests");
  };

  process.env.GEMINI_RPM = "0"; // no rate limiting in unit tests
  mock.method(console, "log", () => {});
  mock.method(console, "warn", () => {});
  mock.method(console, "error", () => {});
});

afterEach(() => {
  env.INTERVIEW_AI_MODE = savedEnv.mode;
  env.GEMINI_API_KEY = savedEnv.key;
  env.EXPOSE_AI_PROVENANCE = savedEnv.expose;

  globalThis.fetch = savedFetch;
  __setAiClientFactoryForTests(null);
  mock.restoreAll();
});

// ---------- pure classification ----------

describe("classifyCalls (worst-wins)", () => {
  it("no AI call -> none", () => {
    assert.equal(classifyCalls([]).source, "none");
  });

  it("all live -> live", () => {
    const result = classifyCalls([{ mode: "live" }, { mode: "live" }]);
    assert.equal(result.source, "live");
    assert.equal(result.live, 2);
  });

  it("all mock -> mock", () => {
    assert.equal(classifyCalls([{ mode: "mock" }]).source, "mock");
  });

  it("one fallback among live calls -> fallback", () => {
    const result = classifyCalls([
      { mode: "live" },
      { mode: "fallback", reason: "quota_or_rate_limit" },
    ]);
    assert.equal(result.source, "fallback");
    assert.deepEqual(result.reasons, ["quota_or_rate_limit"]);
  });

  it("mock mixed with live is never live", () => {
    assert.equal(
      classifyCalls([{ mode: "live" }, { mode: "mock" }]).source,
      "mock"
    );
  });
});

// ---------- aiService ----------

describe("aiService provenance", () => {
  it("live: successful provider call is recorded as live", async () => {
    const provider = makeProvider(liveAnswer);
    __setAiClientFactoryForTests(provider.factory);

    await runWithProvenance(async () => {
      const result = await generateStructuredResponse({
        systemInstruction: "s",
        prompt: "p",
        responseSchema: questionSchema,
      });

      assert.equal(result.difficulty, "intermediate");

      const summary = summarizeProvenance();
      assert.equal(summary.source, "live");
      assert.equal(summary.calls, 1);
    });

    assert.equal(provider.calls.length, 1);
  });

  it("mock: INTERVIEW_AI_MODE=mock is recorded as mock and never calls the provider", async () => {
    env.INTERVIEW_AI_MODE = "mock";
    const provider = makeProvider(liveAnswer);
    __setAiClientFactoryForTests(provider.factory);

    await runWithProvenance(async () => {
      await generateStructuredResponse({
        systemInstruction: "s",
        prompt: "p",
        responseSchema: questionSchema,
      });

      assert.equal(summarizeProvenance().source, "mock");
    });

    assert.equal(provider.calls.length, 0);
  });

  it("fallback: 429 quota error returns mock text but is recorded as fallback", async () => {
    const provider = makeProvider(() => {
      throw providerError(429, "429 RESOURCE_EXHAUSTED: quota exceeded");
    });
    __setAiClientFactoryForTests(provider.factory);

    await runWithProvenance(async () => {
      const result = await generateStructuredResponse({
        systemInstruction: "s",
        prompt: "p",
        responseSchema: questionSchema,
      });

      assert.match(result.text, /In a real engineering system/);

      const summary = summarizeProvenance();
      assert.equal(summary.source, "fallback");
      assert.deepEqual(summary.reasons, ["quota_or_rate_limit"]);
    });
  });

  it("fallback: temporary 503 is recorded as fallback with its own reason", async () => {
    const provider = makeProvider(() => {
      throw providerError(503, "Service Unavailable");
    });
    __setAiClientFactoryForTests(provider.factory);

    await runWithProvenance(async () => {
      await generateStructuredResponse({
        systemInstruction: "s",
        prompt: "p",
        responseSchema: questionSchema,
      });

      const summary = summarizeProvenance();
      assert.equal(summary.source, "fallback");
      assert.deepEqual(summary.reasons, ["temporary_provider_error"]);
    });
  });

  it("raw provider error text is never stored in provenance", async () => {
    const provider = makeProvider(() => {
      throw providerError(429, "quota exceeded for key SECRET-DETAIL-123");
    });
    __setAiClientFactoryForTests(provider.factory);

    await runWithProvenance(async () => {
      await generateStructuredResponse({
        systemInstruction: "s",
        prompt: "p",
        responseSchema: questionSchema,
      });

      assert.equal(
        JSON.stringify(summarizeProvenance()).includes("SECRET-DETAIL-123"),
        false
      );
    });
  });

  it("non-recoverable provider error still throws and is not recorded as live", async () => {
    const provider = makeProvider(() => {
      throw providerError(400, "invalid argument");
    });
    __setAiClientFactoryForTests(provider.factory);

    await runWithProvenance(async () => {
      await assert.rejects(
        generateStructuredResponse({
          systemInstruction: "s",
          prompt: "p",
          responseSchema: questionSchema,
        })
      );

      assert.equal(summarizeProvenance().source, "none");
    });
  });
});

// ---------- whole request lifecycle ----------

describe("request lifecycle provenance", () => {
  it("start request with all live calls is live", async () => {
    __setAiClientFactoryForTests(makeProvider(liveAnswer).factory);

    await runWithProvenance(async () => {
      await startInterview({ sessionId: `t-${randomUUID()}`, candidate });
      assert.equal(summarizeProvenance().source, "live");
    });
  });

  it("answer request: evaluation live + next-question fallback => fallback overall", async () => {
    const sessionId = `t-${randomUUID()}`;

    __setAiClientFactoryForTests(makeProvider(liveAnswer).factory);
    await runWithProvenance(() => startInterview({ sessionId, candidate }));

    // 1st call (evaluation) is live, 2nd call (next question) hits quota.
    const provider = makeProvider((args, n) => {
      if (n === 1) return liveAnswer(args);
      throw providerError(429, "quota exceeded");
    });
    __setAiClientFactoryForTests(provider.factory);

    await runWithProvenance(async () => {
      const result = await submitInterviewAnswer({
        sessionId,
        message: "An embedding maps items into a vector space.",
      });

      assert.match(result.reply, /In a real engineering system/);

      const summary = summarizeProvenance();
      assert.equal(summary.source, "fallback");
      assert.equal(summary.calls, 2);
      assert.equal(summary.live, 1);
      assert.equal(summary.fallback, 1);
    });
  });

  it("answer request: evaluation fallback + next-question live => still fallback", async () => {
    const sessionId = `t-${randomUUID()}`;

    __setAiClientFactoryForTests(makeProvider(liveAnswer).factory);
    await runWithProvenance(() => startInterview({ sessionId, candidate }));

    const provider = makeProvider((args, n) => {
      if (n === 1) throw providerError(429, "quota exceeded");
      return liveAnswer(args);
    });
    __setAiClientFactoryForTests(provider.factory);

    await runWithProvenance(async () => {
      await submitInterviewAnswer({
        sessionId,
        message: "An embedding maps items into a vector space.",
      });

      assert.equal(summarizeProvenance().source, "fallback");
    });
  });
});

// ---------- middleware ----------

describe("provenanceMiddleware", () => {
  const runRequest = async (res, work) => {
    let done;

    provenanceMiddleware({}, res, () => {
      done = work();
    });

    await done;
  };

  it("flag off: response is unchanged (no header, no provenance field)", async () => {
    env.EXPOSE_AI_PROVENANCE = false;
    __setAiClientFactoryForTests(makeProvider(liveAnswer).factory);
    const { res, state } = fakeRes();

    await runRequest(res, async () => {
      await generateStructuredResponse({
        systemInstruction: "s",
        prompt: "p",
        responseSchema: questionSchema,
      });
      res.json({ reply: "hello" });
    });

    assert.deepEqual(state.body, { reply: "hello" });
    assert.equal(state.headers["X-AI-Provenance"], undefined);
  });

  it("flag on: header and body carry provenance for the whole request", async () => {
    env.EXPOSE_AI_PROVENANCE = true;

    const provider = makeProvider((args, n) => {
      if (n === 1) return liveAnswer(args);
      throw providerError(429, "quota exceeded");
    });
    __setAiClientFactoryForTests(provider.factory);
    const { res, state } = fakeRes();

    await runRequest(res, async () => {
      for (let i = 0; i < 2; i += 1) {
        await generateStructuredResponse({
          systemInstruction: "s",
          prompt: "p",
          responseSchema: questionSchema,
        });
      }
      res.json({ reply: "hello", done: false });
    });

    assert.equal(state.headers["X-AI-Provenance"], "fallback");
    assert.equal(state.body.reply, "hello");
    assert.equal(state.body.provenance.source, "fallback");
    assert.equal(state.body.provenance.live, 1);
    assert.equal(state.body.provenance.fallback, 1);
  });

  it("flag on: concurrent requests do not mix provenance", async () => {
    env.EXPOSE_AI_PROVENANCE = true;

    // One provider for both requests: prompt "A" succeeds, prompt "B" hits quota.
    const provider = makeProvider((args) => {
      if (args.contents === "B") {
        throw providerError(429, "quota exceeded");
      }
      return liveAnswer(args);
    });
    __setAiClientFactoryForTests(provider.factory);

    const a = fakeRes();
    const b = fakeRes();

    const call = (prompt) =>
      generateStructuredResponse({
        systemInstruction: "s",
        prompt,
        responseSchema: questionSchema,
      });

    // Request A is slow, so B starts and finishes while A is still in flight.
    const reqA = runRequest(a.res, async () => {
      await new Promise((r) => setTimeout(r, 20));
      await call("A");
      a.res.json({ reply: "a" });
    });

    const reqB = runRequest(b.res, async () => {
      await call("B");
      b.res.json({ reply: "b" });
    });

    await Promise.all([reqA, reqB]);

    assert.equal(a.state.body.provenance.source, "live");
    assert.equal(b.state.body.provenance.source, "fallback");
  });
});
// ---------- rate limiting and retry-on-429 ----------

describe("rate limiting and retry-on-429", () => {
  it("a per-minute 429 with a retry delay is retried and the answer is live", async () => {
    process.env.GEMINI_RPM = "0";
    const provider = makeProvider((args, n) => {
      if (n === 1) {
        throw providerError(
          429,
          'RESOURCE_EXHAUSTED: Generate content requests per minute limit exceeded. Please retry in 0.1s.'
        );
      }
      return { text: JSON.stringify({ text: "Live question", difficulty: "easy" }) };
    });
    __setAiClientFactoryForTests(provider.factory);

    await runWithProvenance(async () => {
      const result = await generateStructuredResponse({
        systemInstruction: "x", prompt: "p", responseSchema: questionSchema,
      });
      assert.equal(result.text, "Live question");
      assert.equal(provider.calls.length, 2);
      assert.equal(summarizeProvenance().source, "live");
    });
  });

  it("a daily-quota 429 is not retried and falls back", async () => {
    process.env.GEMINI_RPM = "0";
    const provider = makeProvider(() => {
      throw providerError(429, "Quota exceeded for requests per day. Please retry in 0.1s.");
    });
    __setAiClientFactoryForTests(provider.factory);

    await runWithProvenance(async () => {
      await generateStructuredResponse({
        systemInstruction: "x", prompt: "p", responseSchema: questionSchema,
      });
      assert.equal(provider.calls.length, 1);
      assert.equal(summarizeProvenance().source, "fallback");
    });
  });
});
