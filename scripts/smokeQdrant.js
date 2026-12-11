import { indexRepository, hybridSearch } from "../qdrantIndexer.js";

async function runSmokeTest() {
  console.log("Starting Qdrant smoke test...");
  const summary = await indexRepository(process.cwd());
  console.log("Indexed summary:", JSON.stringify(summary, null, 2));

  const query = "blast radius AST graph webhook queue";
  const matches = await hybridSearch(query, 3);
  console.log(`\nTop ${matches.length} results for "${query}":`);
  for (const item of matches) {
    console.log(
      `- [${item.score?.toFixed(4)}] ${item.filePath}:${item.startLine}-${item.endLine} | symbols: ${item.symbols.join(", ") || "none"}`
    );
  }
}

runSmokeTest().catch((err) => {
  console.error("Smoke test failed:", err);
  process.exit(1);
});