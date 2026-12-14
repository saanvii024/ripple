import "dotenv/config";
import OpenAI from "openai";
import { z } from "zod";
import { hybridSearch } from "./qdrantIndexer.js";
import {
  buildReviewCacheKey,
  getCachedReview,
  setCachedReview,
} from "./reviewCache.js";

export const PrRiskReviewSchema = z.object({
  riskLevel: z.enum(["LOW", "MEDIUM", "HIGH", "CRITICAL"]),
  summary: z.string().min(1),
  affectedModules: z.array(z.string()),
  reviewComments: z.array(
    z.object({
      file: z.string(),
      lineHint: z.string(),
      severity: z.enum(["info", "warning", "blocker"]),
      issue: z.string(),
      suggestion: z.string(),
    })
  ),
  confidence: z.number().min(0).max(1),
});

const PR_RISK_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["riskLevel", "summary", "affectedModules", "reviewComments", "confidence"],
  properties: {
    riskLevel: {
      type: "string",
      enum: ["LOW", "MEDIUM", "HIGH", "CRITICAL"],
    },
    summary: {
      type: "string",
    },
    affectedModules: {
      type: "array",
      items: { type: "string" },
    },
    reviewComments: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["file", "lineHint", "severity", "issue", "suggestion"],
        properties: {
          file: { type: "string" },
          lineHint: { type: "string" },
          severity: {
            type: "string",
            enum: ["info", "warning", "blocker"],
          },
          issue: { type: "string" },
          suggestion: { type: "string" },
        },
      },
    },
    confidence: {
      type: "number",
    },
  },
};

function createLlmClient() {
  const apiKey = process.env.GROQ_API_KEY || process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error("Missing GROQ_API_KEY (or OPENAI_API_KEY) in environment.");
  }

  return new OpenAI({
    apiKey,
    baseURL: process.env.LLM_BASE_URL || "https://api.groq.com/openai/v1",
  });
}

async function callModelWithSchema(client, { model, messages, timeoutMs }) {
  const completion = await client.chat.completions.create(
    {
      model,
      temperature: 0.1,
      messages,
      response_format: {
        type: "json_schema",
        json_schema: {
          name: "pr_risk_review",
          strict: true,
          schema: PR_RISK_JSON_SCHEMA,
        },
      },
    },
    {
      signal: AbortSignal.timeout(timeoutMs),
    }
  );

  const rawText = completion.choices?.[0]?.message?.content;
  if (!rawText) {
    throw new Error(`Model ${model} returned empty content.`);
  }

  const parsedJson = JSON.parse(rawText);
  const validated = PrRiskReviewSchema.parse(parsedJson);

  return {
    review: validated,
    modelUsed: model,
    tokensUsed: completion.usage?.total_tokens ?? 0,
  };
}

export async function analyzePrRisk({
  diff,
  blastRadius = [],
  changedFiles = [],
  primaryModel = process.env.PRIMARY_MODEL || "openai/gpt-oss-20b",
  fallbackModel = process.env.FALLBACK_MODEL || "openai/gpt-oss-120b",
  timeoutMs = Number(process.env.LLM_TIMEOUT_MS || 12000),
  useCache = true,
}) {
  const startTime = Date.now();
  const cacheKey = buildReviewCacheKey({ diff, blastRadius, changedFiles });

  if (useCache) {
    const cached = await getCachedReview(cacheKey);
    if (cached) {
      const latencyMs = Date.now() - startTime;
      const saved = cached.tokensUsed || 0;
      console.log(
        `[telemetry] cacheHit=true key=${cacheKey.slice(0, 24)}... latencyMs=${latencyMs} tokensSaved=${saved}`
      );
      return {
        ...cached,
        cacheHit: true,
        cacheKey,
        tokensUsed: 0,
        tokensSaved: saved,
        latencyMs,
      };
    }
  }

  const client = createLlmClient();

  let ragChunks = [];
  try {
    const ragQuery = [
      ...changedFiles,
      ...blastRadius,
      String(diff || "").slice(0, 500),
    ]
      .filter(Boolean)
      .join(" ");
    ragChunks = await hybridSearch(ragQuery || "pull request code change", 3);
  } catch (err) {
    console.error(`[prReviewer] Qdrant RAG lookup skipped: ${err.message}`);
  }

  const ragContextText =
    ragChunks.length > 0
      ? ragChunks
          .map(
            (c, idx) =>
              `[${idx + 1}] ${c.filePath}:${c.startLine}-${c.endLine} (symbols: ${
                c.symbols.join(", ") || "none"
              })\n${c.snippet}`
          )
          .join("\n\n")
      : "No retrieved codebase context available.";

  const messages = [
    {
      role: "system",
      content:
        "You are a senior staff software engineer reviewing a GitHub Pull Request. Analyze the git diff, cross-file AST blast radius, and retrieved codebase context. Identify breaking changes, missing edge cases, or downstream contract mismatches. Return strictly valid JSON matching the schema.",
    },
    {
      role: "user",
      content: [
        "### Changed Files",
        changedFiles.length ? changedFiles.join(", ") : "(not specified)",
        "",
        "### AST Downstream Blast Radius",
        blastRadius.length ? blastRadius.join(", ") : "No downstream dependents detected",
        "",
        "### Retrieved Codebase Context (Hybrid RAG)",
        ragContextText,
        "",
        "### Git Diff",
        String(diff || "").slice(0, 8000),
      ].join("\n"),
    },
  ];

  let result;
  let fallbackTriggered = false;
  let primaryError = null;

  try {
    result = await callModelWithSchema(client, {
      model: primaryModel,
      messages,
      timeoutMs,
    });
  } catch (err) {
    fallbackTriggered = true;
    primaryError = err.message;
    console.error(
      `[prReviewer] Primary model (${primaryModel}) failed: ${err.message}. Retrying with fallback (${fallbackModel})...`
    );
    result = await callModelWithSchema(client, {
      model: fallbackModel,
      messages,
      timeoutMs,
    });
  }

  const latencyMs = Date.now() - startTime;
  const responsePayload = {
    ...result,
    fallbackTriggered,
    primaryError,
    ragChunksUsed: ragChunks.length,
    cacheHit: false,
    cacheKey,
    tokensSaved: 0,
    latencyMs,
  };

  if (useCache) {
    await setCachedReview(cacheKey, responsePayload);
  }

  console.log(
    `[telemetry] cacheHit=false key=${cacheKey.slice(0, 24)}... latencyMs=${latencyMs} tokensUsed=${result.tokensUsed}`
  );

  return responsePayload;
}