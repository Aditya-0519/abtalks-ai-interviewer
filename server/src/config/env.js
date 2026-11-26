import dotenv from "dotenv";

dotenv.config();

export const env = {
  PORT: Number(process.env.PORT) || 5000,
  NODE_ENV: process.env.NODE_ENV || "development",

  GEMINI_API_KEY: process.env.GEMINI_API_KEY || "",
  GEMINI_MODEL:
    process.env.GEMINI_MODEL || "gemini-3.6-flash",

  INTERVIEW_AI_MODE:
    process.env.INTERVIEW_AI_MODE || "live",

  // When "true", interview responses include AI provenance
  // (live | mock | fallback | none). Default: off.
  EXPOSE_AI_PROVENANCE:
    process.env.EXPOSE_AI_PROVENANCE === "true",
};