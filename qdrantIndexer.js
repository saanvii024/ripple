import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { parse } from "@babel/parser";
import { QdrantClient } from "@qdrant/js-client-rest";

const DEFAULT_COLLECTION = "ripple_codebase";
const DENSE_SIZE = 128;
const CHUNK_LINES = 35;
const CHUNK_OVERLAP = 10;

export function createQdrantClient(url = process.env.QDRANT_URL || "http://localhost:6333") {
  return new QdrantClient({ url });
}

export function hashToPositiveIntId(input) {
  const digest = crypto.createHash("sha256").update(String(input)).digest();
  return digest.readUInt32BE(0) || 1;
}

export function makeMockDenseVector(text, dim = DENSE_SIZE) {
  const vec = new Array(dim).fill(0);
  const tokens = String(text)
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter(Boolean);

  if (tokens.length === 0) {
    vec[0] = 1;
    return vec;
  }

  for (const token of tokens) {
    const hash = crypto.createHash("sha256").update(token).digest();
    const idx = hash.readUInt32BE(0) % dim;
    const sign = hash[4] % 2 === 0 ? 1 : -1;
    vec[idx] += sign * (1 + Math.min(token.length, 12) / 12);
  }

  const norm = Math.sqrt(vec.reduce((sum, val) => sum + val * val, 0)) || 1;
  return vec.map((val) => Number((val / norm).toFixed(6)));
}

export function makeSparseVector(text) {
  const termCounts = new Map();
  const tokens = String(text)
    .toLowerCase()
    .split(/[^a-z0-9_]+/)
    .filter((t) => t.length > 1);

  for (const token of tokens) {
    const hash = crypto.createHash("sha256").update(token).digest();
    const index = hash.readUInt32BE(0) % 100000;
    termCounts.set(index, (termCounts.get(index) || 0) + 1);
  }

  const entries = [...termCounts.entries()].sort((a, b) => a[0] - b[0]);
  return {
    indices: entries.map(([idx]) => idx),
    values: entries.map(([, count]) => Number((1 + Math.log(count)).toFixed(4))),
  };
}

function extractAstMeta(source, filePath) {
  const imports = [];
  const symbols = [];

  try {
    const ast = parse(source, {
      sourceType: "unambiguous",
      plugins: ["jsx", "typescript", "classProperties", "objectRestSpread"],
      errorRecovery: true,
    });

    for (const node of ast.program?.body || []) {
      if (node.type === "ImportDeclaration" && node.source?.value) {
        imports.push(node.source.value);
      } else if (node.type === "FunctionDeclaration" && node.id?.name) {
        symbols.push(node.id.name);
      } else if (node.type === "ClassDeclaration" && node.id?.name) {
        symbols.push(node.id.name);
      } else if (node.type === "VariableDeclaration") {
        for (const decl of node.declarations || []) {
          if (decl.id?.name) {
            symbols.push(decl.id.name);
          }
        }
      } else if (node.type === "ExportNamedDeclaration") {
        if (node.declaration?.id?.name) {
          symbols.push(node.declaration.id.name);
        }
        for (const spec of node.specifiers || []) {
          if (spec.exported?.name) {
            symbols.push(spec.exported.name);
          }
        }
      } else if (node.type === "ExportDefaultDeclaration" && node.declaration?.id?.name) {
        symbols.push(node.declaration.id.name);
      }
    }
  } catch (err) {
    console.error(`[qdrantIndexer] AST parse fallback for ${filePath}: ${err.message}`);
  }

  return {
    imports: [...new Set(imports)],
    symbols: [...new Set(symbols)],
  };
}

export function extractChunks(filePath, content) {
  const lines = String(content).split(/\r?\n/);
  const { imports, symbols } = extractAstMeta(content, filePath);
  const chunks = [];

  const step = Math.max(1, CHUNK_LINES - CHUNK_OVERLAP);
  let chunkIndex = 0;

  for (let start = 0; start < lines.length; start += step) {
    const end = Math.min(lines.length, start + CHUNK_LINES);
    const slice = lines.slice(start, end);
    const code = slice.join("\n").trim();

    if (code.length > 0) {
      const textForEmbedding = [
        `file: ${filePath}`,
        `symbols: ${symbols.join(", ") || "none"}`,
        `imports: ${imports.join(", ") || "none"}`,
        code,
      ].join("\n");

      chunks.push({
        id: hashToPositiveIntId(`${filePath}:${start + 1}:${end}:${chunkIndex}`),
        filePath,
        startLine: start + 1,
        endLine: end,
        imports,
        symbols,
        content: slice.join("\n"),
        embeddingText: textForEmbedding,
      });
      chunkIndex += 1;
    }

    if (end >= lines.length) break;
  }

  return chunks;
}

export function collectRepoFiles(rootDir = process.cwd(), ignoreDirs = ["node_modules", ".git", "dist", "build"]) {
  const results = [];
  const allowedExts = new Set([".js", ".mjs", ".cjs", ".ts", ".jsx", ".tsx", ".json", ".md"]);

  function walk(currentDir) {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      if (ignoreDirs.includes(entry.name)) continue;
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && allowedExts.has(path.extname(entry.name))) {
        results.push(fullPath);
      }
    }
  }

  walk(rootDir);
  return results;
}

export async function ensureCollection(client, collectionName = DEFAULT_COLLECTION) {
  const existing = await client.getCollections();
  const exists = (existing.collections || []).some((c) => c.name === collectionName);

  if (!exists) {
    await client.createCollection(collectionName, {
      vectors: {
        dense: {
          size: DENSE_SIZE,
          distance: "Cosine",
        },
      },
      sparse_vectors: {
        sparse: {
          modifier: "idf",
        },
      },
    });
  }
}

export async function indexRepository(rootDir = process.cwd(), collectionName = DEFAULT_COLLECTION) {
  const client = createQdrantClient();
  await ensureCollection(client, collectionName);

  const files = collectRepoFiles(rootDir);
  const points = [];

  for (const fullPath of files) {
    const relPath = path.relative(rootDir, fullPath).replaceAll("\\", "/");
    const content = fs.readFileSync(fullPath, "utf8");
    const chunks = extractChunks(relPath, content);

    for (const chunk of chunks) {
      points.push({
        id: chunk.id,
        vector: {
          dense: makeMockDenseVector(chunk.embeddingText),
          sparse: makeSparseVector(chunk.embeddingText),
        },
        payload: {
          filePath: chunk.filePath,
          startLine: chunk.startLine,
          endLine: chunk.endLine,
          imports: chunk.imports,
          symbols: chunk.symbols,
          content: chunk.content,
        },
      });
    }
  }

  const batchSize = 64;
  for (let i = 0; i < points.length; i += batchSize) {
    const batch = points.slice(i, i + batchSize);
    await client.upsert(collectionName, {
      wait: true,
      points: batch,
    });
  }

  return {
    collectionName,
    filesIndexed: files.length,
    chunksIndexed: points.length,
  };
}

export async function hybridSearch(queryText, limit = 3, collectionName = DEFAULT_COLLECTION) {
  const client = createQdrantClient();
  await ensureCollection(client, collectionName);

  const denseVector = makeMockDenseVector(queryText);
  const sparseVector = makeSparseVector(queryText);

  const response = await client.query(collectionName, {
    prefetch: [
      {
        query: denseVector,
        using: "dense",
        limit: Math.max(limit * 3, 10),
      },
      {
        query: sparseVector,
        using: "sparse",
        limit: Math.max(limit * 3, 10),
      },
    ],
    query: {
      fusion: "rrf",
    },
    limit,
    with_payload: true,
  });

  return (response.points || []).map((pt) => ({
    id: pt.id,
    score: pt.score,
    filePath: pt.payload?.filePath,
    startLine: pt.payload?.startLine,
    endLine: pt.payload?.endLine,
    symbols: pt.payload?.symbols || [],
    imports: pt.payload?.imports || [],
    snippet: String(pt.payload?.content || "").slice(0, 240),
  }));
}