import crypto from "node:crypto";
import Redis from "ioredis";

const DEFAULT_TTL_SECONDS = Number(process.env.REVIEW_CACHE_TTL_SEC || 86400);
const KEY_PREFIX = "ripple:review:";

let sharedRedisClient = null;

export function getRedisClient() {
  if (sharedRedisClient) return sharedRedisClient;

  const redisUrl = process.env.REDIS_URL || "redis://127.0.0.1:6379";
  sharedRedisClient = new Redis(redisUrl, {
    maxRetriesPerRequest: 2,
    enableReadyCheck: true,
    lazyConnect: true,
  });

  sharedRedisClient.on("error", (err) => {
    console.error(`[reviewCache] Redis error: ${err.message}`);
  });

  return sharedRedisClient;
}

export function buildReviewCacheKey({ diff = "", blastRadius = [], changedFiles = [] }) {
  const normalizedDiff = String(diff)
    .replace(/\r\n/g, "\n")
    .trim();

  const sortedBlast = [...new Set(blastRadius.map((f) => String(f).trim()))].sort();
  const sortedChanged = [...new Set(changedFiles.map((f) => String(f).trim()))].sort();

  const canonicalPayload = JSON.stringify({
    diff: normalizedDiff,
    blastRadius: sortedBlast,
    changedFiles: sortedChanged,
  });

  const digest = crypto.createHash("sha256").update(canonicalPayload).digest("hex");
  return `${KEY_PREFIX}${digest}`;
}

export async function getCachedReview(cacheKey) {
  try {
    const client = getRedisClient();
    if (client.status === "wait") {
      await client.connect();
    }
    const raw = await client.get(cacheKey);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch (err) {
    console.error(`[reviewCache] Cache read skipped: ${err.message}`);
    return null;
  }
}

export async function setCachedReview(cacheKey, payload, ttlSeconds = DEFAULT_TTL_SECONDS) {
  try {
    const client = getRedisClient();
    if (client.status === "wait") {
      await client.connect();
    }
    await client.set(cacheKey, JSON.stringify(payload), "EX", ttlSeconds);
  } catch (err) {
    console.error(`[reviewCache] Cache write skipped: ${err.message}`);
  }
}

export async function closeRedisClient() {
  if (sharedRedisClient) {
    await sharedRedisClient.quit().catch(() => {});
    sharedRedisClient = null;
  }
}