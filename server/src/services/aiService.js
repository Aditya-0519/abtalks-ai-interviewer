import { GoogleGenAI } from "@google/genai";
import { env } from "../config/env.js";
import { recordAiCall } from "./aiProvenance.js";

let clientFactoryOverride = null;

// Test-only hook: lets automated tests inject a mocked provider so no real
// Gemini client is ever created. Production code never sets this.
export const __setAiClientFactoryForTests = (factory) => {
  clientFactoryOverride = factory;
};

const createClient = () => {
  if (clientFactoryOverride) {
    return clientFactoryOverride();
  }

  if (!env.GEMINI_API_KEY) {
    throw new Error("GEMINI_API_KEY is not configured");
  }

  return new GoogleGenAI({
    apiKey: env.GEMINI_API_KEY,
  });
};

const extractJsonObject = (prompt, label) => {
  const start = prompt.indexOf(label);
  if (start === -1) return null;

  const jsonStart = prompt.indexOf("{", start);
  if (jsonStart === -1) return null;

  let depth = 0;
  let inString = false;
  let escaped = false;

  for (let index = jsonStart; index < prompt.length; index += 1) {
    const character = prompt[index];

    if (escaped) {
      escaped = false;
      continue;
    }

    if (character === "\\") {
      escaped = true;
      continue;
    }

    if (character === '"') {
      inString = !inString;
      continue;
    }

    if (inString) continue;

    if (character === "{") depth += 1;

    if (character === "}") {
      depth -= 1;

      if (depth === 0) {
        try {
          return JSON.parse(prompt.slice(jsonStart, index + 1));
        } catch {
          return null;
        }
      }
    }
  }

  return null;
};

const extractTopic = (prompt) => {
  const topic =
    extractJsonObject(prompt, "Current curriculum topic:") ||
    extractJsonObject(prompt, "Target curriculum topic:") ||
    extractJsonObject(prompt, "Curriculum topic:");

  return topic?.title || topic?.topic || "Technical Engineering";
};

const extractAnswer = (prompt) => {
  const answer = extractJsonObject(prompt, "Candidate's latest answer:");
  return answer?.text || "";
};

const mockQuestion = (topic, difficulty) => ({
  text: `In a real engineering system, how would you explain and apply ${topic} at a ${difficulty} level? Include the key concept, one practical use case, and an important trade-off.`,
  difficulty,
});

const mockEvaluation = ({ prompt, includeNextQuestion = false }) => {
  const answer = extractAnswer(prompt);
  const normalizedAnswer = answer.toLowerCase();
  const answerLength = answer.trim().length;

  let score = 5;

  if (answerLength >= 120) {
    score = 8;
  } else if (answerLength >= 60) {
    score = 7;
  }

  const hasTechnicalSignal =
    /because|trade-?off|example|latency|accuracy|scalab|embedding|retriev|vector|model|database|api|system|index/i.test(
      normalizedAnswer
    );

  if (hasTechnicalSignal && score < 9) {
    score += 1;
  }

  const topic = extractTopic(prompt);

  const currentDifficulty = prompt.includes('"advanced"')
    ? "advanced"
    : prompt.includes('"intermediate"')
      ? "intermediate"
      : "foundational";

  const nextDifficulty =
    score >= 8
      ? currentDifficulty === "foundational"
        ? "intermediate"
        : "advanced"
      : currentDifficulty;

  const gaps =
    score >= 9
      ? [`Consider exploring deeper engineering trade-offs and edge cases in ${topic}.`]
      : score >= 8
        ? [`Add more implementation-level detail and explain the trade-offs involved in ${topic}.`]
        : [`Strengthen the technical explanation of ${topic} with a concrete example and clearer engineering reasoning.`];

  const strengths =
    score >= 8
      ? ["Clear technical explanation", "Relevant engineering reasoning"]
      : ["Attempted the core concept"];

  const result = {
    score: Math.min(score, 10),
    understanding:
      score >= 8 ? "strong" : score >= 6 ? "developing" : "weak",
    strengths,
    gaps,
    technicalAccuracy:
      score >= 8 ? "strong" : score >= 6 ? "partial" : "weak",
    depth:
      score >= 8 ? "deep" : score >= 6 ? "moderate" : "shallow",
    needsFollowUp: false,
    followUpFocus: "",
    recommendedAction: "change_topic",
  };

  if (includeNextQuestion) {
    result.nextQuestion = mockQuestion(topic, nextDifficulty);
  }

  return result;
};

const mockResponse = ({ prompt, responseSchema }) => {
  const hasNextQuestion = responseSchema?.properties?.nextQuestion;
  const isEvaluation = responseSchema?.properties?.score;

  if (isEvaluation) {
    return mockEvaluation({
      prompt,
      includeNextQuestion: Boolean(hasNextQuestion),
    });
  }

  const difficulty = prompt.includes('"advanced"')
    ? "advanced"
    : prompt.includes('"intermediate"')
      ? "intermediate"
      : "foundational";

  return mockQuestion(extractTopic(prompt), difficulty);
};

const isQuotaOrRateLimitError = (error) => {
  const message =
    error?.message || error?.error?.message || String(error);

  const status =
    error?.status ||
    error?.statusCode ||
    error?.code ||
    error?.error?.code;

  return (
    Number(status) === 429 ||
    /429|quota|rate.?limit|resource.?exhausted|too many requests|exceeded.*limit/i.test(
      message
    )
  );
};

const isTemporaryProviderError = (error) => {
  const message =
    error?.message || error?.error?.message || String(error);

  const status =
    error?.status ||
    error?.statusCode ||
    error?.code ||
    error?.error?.code;

  // Network-level failures (DNS lookup failed, connection reset, request
  // aborted by the timeout above) carry their real reason in error.cause.
  const networkDetail = `${error?.cause?.code || ""} ${error?.cause?.message || ""}`;

  return (
    [408, 429, 500, 502, 503, 504].includes(Number(status)) ||
    /timeout|temporarily unavailable|service unavailable|internal server error|bad gateway|gateway timeout|fetch failed|aborted|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN/i.test(
      `${message} ${networkDetail}`
    )
  );
};

// ---------------------------------------------------------------------------
// Rate limiting and retry-on-429
// ---------------------------------------------------------------------------
// The Gemini free tier allows 15 requests per minute per model. Without a
// limiter, a burst of interview turns exceeds it and users silently get mock
// fallback answers. Two protections:
//   1. A sliding-window limiter keeps us under GEMINI_RPM requests per minute.
//   2. A per-minute 429 is retried after the delay Gemini asks for (up to
//      GEMINI_MAX_429_RETRIES times). Daily-quota errors are not retried.

// Read at call time so tests and deployments can change them. GEMINI_RPM=0 disables the limiter.
const geminiRpm = () => {
  const value = Number(process.env.GEMINI_RPM ?? 14);
  return Number.isFinite(value) && value >= 0 ? value : 14;
};
const maxRetries429 = () => Math.max(0, Number(process.env.GEMINI_MAX_429_RETRIES ?? 2) || 0);
const MAX_RETRY_WAIT_MS = 65000;

const recentCalls = [];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const waitForRateLimitSlot = async () => {
  const rpm = geminiRpm();
  if (rpm === 0) return;
  for (;;) {
    const now = Date.now();
    while (recentCalls.length && now - recentCalls[0] >= 60000) recentCalls.shift();
    if (recentCalls.length < rpm) {
      recentCalls.push(now);
      return;
    }
    const waitMs = 60000 - (now - recentCalls[0]) + 50;
    console.log(`RATE LIMIT: waiting ${Math.ceil(waitMs / 1000)}s to stay under ${rpm} requests/min`);
    await sleep(waitMs);
  }
};

// Reads Gemini's suggested wait ("retryDelay": "21s" / "Please retry in 21.5s").
// Returns null for errors that should not be retried (e.g. daily quota).
const retryDelayMs = (error) => {
  const text = `${error?.message || ""} ${JSON.stringify(error?.error || "")}`;
  if (/per.?day|PerDay|daily/i.test(text)) return null;
  const match = text.match(/retry(?:Delay"?\s*:\s*"|\s+in\s+)(\d+(?:\.\d+)?)s/i);
  // No suggested delay means we can't tell when the quota resets: don't retry.
  if (!match) return null;
  const ms = Math.ceil(Number(match[1]) * 1000) + 500;
  return ms <= MAX_RETRY_WAIT_MS ? ms : null;
};

const callGeminiWithRateLimit = async (makeCall) => {
  for (let attempt = 0; ; attempt += 1) {
    await waitForRateLimitSlot();
    try {
      return await makeCall();
    } catch (error) {
      const waitMs = isQuotaOrRateLimitError(error) ? retryDelayMs(error) : null;
      if (waitMs === null || attempt >= maxRetries429()) throw error;
      console.warn(`GEMINI 429: retrying in ${Math.ceil(waitMs / 1000)}s (attempt ${attempt + 2})`);
      await sleep(waitMs);
    }
  }
};

const generateMockFallback = ({ prompt, responseSchema, reason, cause }) => {
  recordAiCall({ mode: "fallback", reason: cause });

  console.warn(
    `⚠️ AI provider unavailable (${reason}). Using mock fallback.`
  );

  return mockResponse({ prompt, responseSchema });
};

export const generateStructuredResponse = async ({
  systemInstruction,
  prompt,
  responseSchema,
}) => {
  if (env.INTERVIEW_AI_MODE === "mock") {
    recordAiCall({ mode: "mock" });

    return mockResponse({ prompt, responseSchema });
  }

  try {
    const client = createClient();

    console.log("AI MODE:", env.INTERVIEW_AI_MODE);
    console.log("GEMINI MODEL:", env.GEMINI_MODEL);
    console.log("CALLING GEMINI...");

    const geminiStarted = Date.now();

    const response = await callGeminiWithRateLimit(() => client.models.generateContent({
      model: env.GEMINI_MODEL,
      contents: prompt,
       config: {
        systemInstruction,
        responseMimeType: "application/json",
        responseSchema,
        httpOptions: {
          // Give up on a single hung attempt after 30s instead of waiting minutes.
          timeout: 30000,
          // Retry short provider outages (503 "high demand", 500, 502, 504, 408)
          // before falling back to mock answers.
          // 429 is handled by callGeminiWithRateLimit, not here.
          retryOptions: {
            attempts: 3,
            initialDelay: 2,
            httpStatusCodes: [408, 500, 502, 503, 504],
          },
        },
      },
    }));

    console.log("GEMINI RESPONSE RECEIVED");
    console.log("GEMINI DURATION:", Date.now() - geminiStarted, "ms");

    if (!response.text) {
      throw new Error("AI provider returned an empty response");
    }

    let parsed;

    try {
      parsed = JSON.parse(response.text);
    } catch {
      throw new Error("AI provider returned invalid JSON");
    }

    recordAiCall({ mode: "live" });

    return parsed;
  } catch (error) {
    console.error("GEMINI DEBUG ERROR:", error);

    if (isQuotaOrRateLimitError(error)) {
      return generateMockFallback({
        prompt,
        responseSchema,
        reason: "Gemini quota/rate limit reached",
        cause: "quota_or_rate_limit",
      });
    }

    if (isTemporaryProviderError(error)) {
      return generateMockFallback({
        prompt,
        responseSchema,
        reason: "temporary AI provider failure",
        cause: "temporary_provider_error",
      });
    }

    throw error;
  }
};