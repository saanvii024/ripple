
# 🌊 Ripple 2.0: Asynchronous AST Blast Radius & AI Code Review Engine

**Install Ripple on your Repository:** [Ripple GitHub App](https://github.com/apps/ripple-ast-engine)

Ripple 2.0 is an event-driven CI/CD pipeline tool and developer engine that statically analyzes incoming GitHub Pull Requests, computes cross-file blast radius via Abstract Syntax Tree (AST) graph traversal, retrieves hybrid codebase context from Qdrant, generates schema-validated JSON risk reviews with model fallback routing and Redis SHA-256 caching, and exposes blast-radius and codebase search over Model Context Protocol (MCP).

---

## 🏗️ Architecture & System Design

Ripple is engineered as a decoupled distributed pipeline separating webhook ingestion and queue scheduling from AST analysis, hybrid vector retrieval, LLM risk review, caching, and IDE tool serving.

### Core Components

| Component | Description |
|---|---|
| **API Gateway (Producer)** | An Express.js server (`server.js`) exposing `/health` and `/webhook`. Verifies inbound GitHub payload authenticity using `X-Hub-Signature-256` HMAC-SHA256 signatures with timing-safe comparison. Enqueues `pull_request` events (`opened`, `synchronize`) onto BullMQ (`pr-blast-radius-queue`) with retry backoff. |
| **Message Broker & Diff Cache** | Redis powering BullMQ job persistence alongside `reviewCache.js`, which hashes normalized `(diff + blastRadius + changedFiles)` using SHA-256 (`ripple:review:<hash>`) and caches review payloads with TTL and token/latency telemetry. |
| **AST Dependency & Blast-Radius Engine** | Static analysis (`ripple.js`) using `@babel/parser` to extract local relative imports, build an inverted dependency graph, and run Breadth-First Search (BFS) from changed files to identify impacted downstream modules. |
| **Hybrid Codebase RAG** | `qdrantIndexer.js` parses repository files with `@babel/parser` to capture imports and symbols over overlapping 35-line chunks. It indexes named dense and sparse vectors into the `ripple_codebase` Qdrant collection and queries via prefetch + Reciprocal Rank Fusion (RRF). |
| **Structured JSON PR Reviewer & Fallback** | `prReviewer.js` combines the PR diff, AST blast radius, and top Qdrant chunks into a strict JSON-schema prompt validated using `zod`. Uses an OpenAI-compatible Groq endpoint with automatic fallback from `PRIMARY_MODEL` (`openai/gpt-oss-20b`) to `FALLBACK_MODEL` (`openai/gpt-oss-120b`) on timeout or error. |
| **MCP Server** | `mcpServer.js` exposes `get_blast_radius` and `search_codebase` over `StdioServerTransport`, writing logs to `stderr` so MCP clients and IDE agents can query downstream impact and hybrid search results. |

### System Architecture Diagram

```text
                  ┌──────────────────────────────────────┐
                  │         GitHub App / Webhook         │
                  └──────────────────┬───────────────────┘
                                     │
                        (HMAC-SHA256 HTTPS POST)
                                     ▼
                  ┌──────────────────────────────────────┐
                  │      API Gateway (server.js)         │
                  └──────────────────┬───────────────────┘
                                     │
                          (Enqueue PR Job)
                                     ▼
                  ┌──────────────────────────────────────┐
                  │         Redis + BullMQ Queue         │
                  └──────────────────┬───────────────────┘
                                     │
                           (Worker Consumes Job)
                                     ▼
       ┌─────────────────────────────┼─────────────────────────────┐
       │                             │                             │
       ▼                             ▼                             ▼
┌──────────────┐           ┌─────────────────┐          ┌──────────────────┐
│  ripple.js   │           │ qdrantIndexer   │          │ reviewCache.js   │
│              │           │                 │          │                  │
│ AST + BFS    │           │ Dense + Sparse  │          │ SHA-256 Redis    │
│              │           │ + RRF RAG       │          │ Diff Cache       │
└──────┬───────┘           └────────┬────────┘          └────────┬─────────┘
       │                            │                            │
       └────────────────────────────┼────────────────────────────┘
                                    │
                                    ▼
                  ┌──────────────────────────────────────┐
                  │       prReviewer.js                  │
                  │                                      │
                  │  JSON Schema + Primary/Fallback LLM  │
                  │  Routing                             │
                  └──────────────────┬───────────────────┘
                                     │
                      (PR Comment + Telemetry Output)
                                     ▼
                  ┌──────────────────────────────────────┐
                  │        GitHub Pull Request UI        │
                  └──────────────────────────────────────┘
```

---

## 🛠️ Tech Stack & Dependencies

| Category | Technologies |
|---|---|
| **Runtime & Web Framework** | Node.js (v22+), Express.js |
| **Queue & Job Processing** | Redis (`ioredis`), BullMQ |
| **Vector Database & Retrieval** | Qdrant (`@qdrant/js-client-rest`), Dense + Sparse Vectors, RRF |
| **AST & Static Analysis** | `@babel/parser`, `@babel/traverse`, BFS |
| **AI & Structured Outputs** | OpenAI SDK, Groq OpenAI-compatible API, `zod` |
| **AI Agent Integration** | Model Context Protocol (`@modelcontextprotocol/sdk`) |
| **Security** | Node.js native `crypto`, HMAC-SHA256, `timingSafeEqual` |
| **Infrastructure & CI/CD** | Docker, Docker Compose, GitHub Actions |

---

## 📊 Cache & Latency Benchmarks

Measured across a 12-request benchmark workload using `scripts/benchmarkCache.js`:

- 4 unique PR diffs (cold cache misses)
- 8 repeated/re-sync webhook runs (cache hits)

### Benchmark Results

| Metric | Measured Result |
|---|---:|
| **Total Requests** | 12 |
| **Cold Cache Misses** | 4 |
| **Cache Hits** | 8 |
| **Uncached Baseline Tokens** | 16,991 |
| **Actual Tokens Used** | 5,630 |
| **Tokens Saved via Redis** | 11,361 |
| **Token Cost Reduction** | **66.9%** |
| **Cold Miss p95 Latency** | 1,512 ms |
| **Cache Hit p95 Latency** | **1 ms** |
| **p95 Latency Reduction on Cache Hits** | **99.9%** |

### Key Performance Highlights

- **66.9% fewer tokens consumed** through SHA-256-based Redis review caching.
- **1 ms p95 cache-hit latency**, compared with 1,512 ms for cold misses.
- Repeated webhook events can reuse previously generated review payloads instead of triggering redundant LLM inference.

---

## 🚀 Local Installation & Execution

### Prerequisites

Make sure you have the following installed:

- Node.js v22+
- Docker and Docker Compose
- Git
- A Groq API key
- A GitHub account with permission to create and install GitHub Apps

### 1. Clone the Repository & Install Dependencies

```bash
git clone https://github.com/saanvii024/ripple.git
cd ripple
npm install
```

### 2. Configure Environment Variables

Copy `.env.example` to `.env` in the repository root:

```bash
cp .env.example .env
```

Configure the following environment variables:

```env
PORT=3000

# Infrastructure
REDIS_URL=redis://127.0.0.1:6379
QDRANT_URL=http://localhost:6333

# Repository Analysis
RIPPLE_ENTRY_POINT=./src/index.js

# GitHub Integration
GITHUB_WEBHOOK_SECRET=your_custom_webhook_secret_phrase
GITHUB_TOKEN=your_github_personal_access_token_or_app_installation_token

# LLM Configuration
GROQ_API_KEY=gsk_your_groq_api_key
LLM_BASE_URL=https://api.groq.com/openai/v1

# Model Routing
PRIMARY_MODEL=openai/gpt-oss-20b
FALLBACK_MODEL=openai/gpt-oss-120b

# LLM Timeout
LLM_TIMEOUT_MS=12000
```

> **Security:** Never commit your `.env` file or expose your API keys, GitHub tokens, or webhook secrets.

### 3. Set Up Your GitHub App

1. Navigate to **GitHub Settings → Developer settings → GitHub Apps → New GitHub App**.
2. Set the **Homepage URL** to a placeholder URL (e.g., `https://example.com`).
3. Set the **Webhook URL** to your publicly accessible endpoint followed by `/webhook`.

   Example:
   `https://your-ngrok-domain.ngrok-free.app/webhook`

4. Set the **Webhook Secret** to match `GITHUB_WEBHOOK_SECRET` in your `.env` file.
5. Configure the required permissions:
   - **Pull Requests:** Read & Write
   - **Issues:** Read & Write if posting review comments through the Issues API.
6. Subscribe to **Pull Request** events.
7. Create the GitHub App and install it on your target repository.

### 4. Start Infrastructure & Run Services

Start Redis and Qdrant using Docker:

```bash
docker run -d \
  --name ripple-redis \
  -p 6379:6379 \
  redis:7-alpine

docker run -d \
  --name ripple-qdrant \
  -p 6333:6333 \
  qdrant/qdrant
```

Start the application:

```bash
npm start
```

To expose your local server to GitHub webhooks, open a separate terminal and run:

```bash
ngrok http 3000
```

Update your GitHub App's **Webhook URL** using the generated public URL followed by `/webhook`.

### 5. Run Verification Scripts & MCP Inspector

Run the following scripts to verify the individual components:

```bash
# Qdrant indexing and retrieval smoke test
node scripts/smokeQdrant.js

# Structured PR reviewer test
node scripts/testReviewer.js

# Redis cache benchmark
node scripts/benchmarkCache.js

# Inspect MCP tools
npx @modelcontextprotocol/inspector node mcpServer.js
```

### 6. Run with Docker Compose & GitHub Actions CI

Build and start the complete Docker Compose environment:

```bash
docker compose up --build -d
```

Verify the API health endpoint:

```bash
curl http://localhost:3000/health
```

Shut down the containers:

```bash
docker compose down
```

### Continuous Integration

Ripple includes automated GitHub Actions CI through `.github/workflows/ci.yml`.

The workflow runs on:

- `push`
- `pull_request`

Automated verification includes:

- Node.js syntax checks using `node --check`.
- Qdrant hybrid retrieval smoke testing.
- Redis cache roundtrip verification.

---

## 🔌 MCP Integration

Ripple exposes its core analysis capabilities through the Model Context Protocol (MCP), allowing compatible IDE agents and MCP clients to interact with the codebase.

| MCP Tool | Functionality |
|---|---|
| `get_blast_radius` | Identifies downstream modules impacted by changes using AST dependency graph traversal. |
| `search_codebase` | Retrieves relevant codebase context using hybrid dense + sparse vector search and Reciprocal Rank Fusion. |

The MCP server uses `StdioServerTransport` and sends logs to `stderr` to preserve clean protocol communication over `stdout`.

---

## 🔐 Security & Reliability

- **Webhook Authentication:** HMAC-SHA256 signature verification with timing-safe comparison.
- **Asynchronous Processing:** BullMQ-based job scheduling with retry backoff.
- **Persistent Queueing:** Redis-backed job persistence.
- **Review Caching:** SHA-256 cache keys with configurable TTL.
- **Structured AI Responses:** Zod-validated JSON output.
- **Model Resilience:** Automatic primary-to-fallback LLM routing on errors or timeouts.
- **Containerized Infrastructure:** Docker and Docker Compose support.

---

<p align="center">
  <b>🌊 Ripple 2.0 — Understand the impact before the code ships.</b>
</p>


