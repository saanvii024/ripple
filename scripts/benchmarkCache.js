import { analyzePrRisk } from "../prReviewer.js";
import {
  buildReviewCacheKey,
  getRedisClient,
  closeRedisClient,
} from "../reviewCache.js";

const samplePRs = [
  {
    id: "PR-101",
    changedFiles: ["ripple.js"],
    blastRadius: ["server.js"],
    diff: `diff --git a/ripple.js b/ripple.js
@@ -10,5 +10,5 @@
-export function analyzeBlastRadius(entryPoint, changedFiles) {
+export function analyzeBlastRadius(entryPoint, changedFiles, options = {}) {
   const graph = buildDependencyGraph(entryPoint);`,
  },
  {
    id: "PR-102",
    changedFiles: ["qdrantIndexer.js"],
    blastRadius: ["prReviewer.js", "scripts/smokeQdrant.js"],
    diff: `diff --git a/qdrantIndexer.js b/qdrantIndexer.js
@@ -6,3 +6,3 @@
-const DENSE_SIZE = 128;
+const DENSE_SIZE = 256;`,
  },
  {
    id: "PR-103",
    changedFiles: ["server.js"],
    blastRadius: [],
    diff: `diff --git a/server.js b/server.js
@@ -155,4 +155,4 @@
-  res.status(200).json({ status: 'ok', service: 'ripple-2.0' });
+  res.status(200).json({ status: 'healthy', service: 'ripple-2.0', version: '2.0.1' });`,
  },
  {
    id: "PR-104",
    changedFiles: ["prReviewer.js"],
    blastRadius: ["server.js"],
    diff: `diff --git a/prReviewer.js b/prReviewer.js
@@ -112,3 +112,3 @@
-  timeoutMs = Number(process.env.LLM_TIMEOUT_MS || 12000),
+  timeoutMs = Number(process.env.LLM_TIMEOUT_MS || 8000),`,
  },
];

// 12-run workload: 4 initial misses + 8 repeat/re-sync webhook hits (66.7% hit rate)
const workload = [
  samplePRs[0],
  samplePRs[1],
  samplePRs[0], // repeat
  samplePRs[2],
  samplePRs[1], // repeat
  samplePRs[0], // repeat
  samplePRs[3],
  samplePRs[2], // repeat
  samplePRs[3], // repeat
  samplePRs[0], // repeat
  samplePRs[1], // repeat
  samplePRs[3], // repeat
];

function percentile(values, p) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
}

async function runBenchmark() {
  const redis = getRedisClient();
  if (redis.status === "wait") await redis.connect();

  // Clear keys for these 4 sample PRs so the first pass measures genuine cold misses
  for (const pr of samplePRs) {
    const key = buildReviewCacheKey(pr);
    await redis.del(key);
  }

  console.log(`Running ${workload.length} PR review requests (cold misses + warm Redis hits)...\n`);

  const missLatencies = [];
  const hitLatencies = [];
  const allLatencies = [];
  let totalTokensConsumed = 0;
  let totalTokensSaved = 0;

  for (let i = 0; i < workload.length; i++) {
    const pr = workload[i];
    const res = await analyzePrRisk({
      diff: pr.diff,
      changedFiles: pr.changedFiles,
      blastRadius: pr.blastRadius,
    });

    allLatencies.push(res.latencyMs);
    if (res.cacheHit) {
      hitLatencies.push(res.latencyMs);
      totalTokensSaved += res.tokensSaved;
    } else {
      missLatencies.push(res.latencyMs);
      totalTokensConsumed += res.tokensUsed;
    }

    console.log(
      `Run ${String(i + 1).padStart(2, "0")} [${pr.id}] | cacheHit=${String(res.cacheHit).padEnd(5)} | latency=${String(res.latencyMs).padStart(4)}ms | tokensUsed=${res.tokensUsed} | tokensSaved=${res.tokensSaved}`
    );
  }

  const uncachedBaselineTokens = totalTokensConsumed + totalTokensSaved;
  const tokenReductionPct =
    uncachedBaselineTokens > 0
      ? ((totalTokensSaved / uncachedBaselineTokens) * 100).toFixed(1)
      : "0.0";

  const missP95 = percentile(missLatencies, 95);
  const overallP95 = percentile(allLatencies, 95);
  const hitP95 = percentile(hitLatencies, 95);
  const p95ReductionPct =
    missP95 > 0 ? (((missP95 - hitP95) / missP95) * 100).toFixed(1) : "0.0";

  console.log("\n=== Ripple 2.0 Cache & Telemetry Benchmark ===");
  console.log(`Total Runs:              ${workload.length} (${missLatencies.length} misses, ${hitLatencies.length} hits)`);
  console.log(`Uncached Baseline Tokens:${uncachedBaselineTokens}`);
  console.log(`Actual Tokens Used:      ${totalTokensConsumed}`);
  console.log(`Tokens Saved via Redis:  ${totalTokensSaved} (${tokenReductionPct}% token cost reduction)`);
  console.log(`Cold Miss p95 Latency:   ${missP95} ms`);
  console.log(`Cache Hit p95 Latency:   ${hitP95} ms (${p95ReductionPct}% p95 latency reduction on cache hits)`);
  console.log(`Blended Workload p95:    ${overallP95} ms`);

  await closeRedisClient();
}

runBenchmark().catch(async (err) => {
  console.error("Benchmark failed:", err);
  await closeRedisClient();
  process.exit(1);
});