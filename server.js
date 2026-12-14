import 'dotenv/config';
import express from 'express';
import crypto from 'crypto';
import path from 'path';
import { Queue, Worker } from 'bullmq';
import { analyzeBlastRadius } from './ripple.js';
import { analyzePrRisk } from './prReviewer.js';

const app = express();
const PORT = process.env.PORT || 3000;
const GITHUB_SECRET = process.env.GITHUB_WEBHOOK_SECRET;
const GITHUB_TOKEN = process.env.GITHUB_TOKEN;
const ENTRY_POINT = process.env.RIPPLE_ENTRY_POINT || './src/index.js';

function buildRedisConnection() {
  if (process.env.REDIS_URL) {
    const parsed = new URL(process.env.REDIS_URL);
    return {
      host: parsed.hostname || '127.0.0.1',
      port: Number(parsed.port || 6379),
      password: parsed.password || undefined,
      username: parsed.username || undefined,
      maxRetriesPerRequest: null,
    };
  }
  return {
    host: process.env.REDIS_HOST || '127.0.0.1',
    port: Number(process.env.REDIS_PORT || 6379),
    maxRetriesPerRequest: null,
  };
}

const redisConfig = buildRedisConnection();
const prQueue = new Queue('pr-blast-radius-queue', { connection: redisConfig });

// github api helpers
async function fetchPRDiff(prUrl) {
  const response = await fetch(prUrl, {
    headers: {
      Authorization: `Bearer ${GITHUB_TOKEN}`,
      Accept: 'application/vnd.github.v3.diff',
    },
  });
  if (!response.ok) throw new Error(`api error: ${response.statusText}`);
  return response.text();
}

function extractChangedFiles(diffText) {
  const rootDir = process.cwd();
  return diffText
    .split('\n')
    .filter((line) => line.startsWith('+++ b/'))
    .map((line) => path.join(rootDir, line.replace('+++ b/', '').trim()));
}

async function postPRComment(commentsUrl, body) {
  const response = await fetch(commentsUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${GITHUB_TOKEN}`,
      Accept: 'application/vnd.github.v3+json',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ body }),
  });
  if (!response.ok) throw new Error(`post error: ${response.statusText}`);
}

function formatRiskSection(aiResult) {
  if (!aiResult?.review) {
    return `\n> ⚠️ AI risk review unavailable (${aiResult?.error || 'no details'}).`;
  }

  const { review, modelUsed, fallbackTriggered, latencyMs, tokensUsed } = aiResult;
  const lines = [
    `\n### 🤖 AI Risk Review — \`${review.riskLevel}\` (confidence: ${review.confidence})`,
    `${review.summary}`,
    `_Model: \`${modelUsed}\` | Fallback: \`${fallbackTriggered}\` | Latency: \`${latencyMs}ms\` | Tokens: \`${tokensUsed}\`_`,
  ];

  if (Array.isArray(review.reviewComments) && review.reviewComments.length > 0) {
    lines.push(`\n**Findings:**`);
    for (const item of review.reviewComments.slice(0, 6)) {
      lines.push(
        `- **[${item.severity.toUpperCase()}]** \`${item.file}\` (${item.lineHint}): ${item.issue} — _Fix: ${item.suggestion}_`
      );
    }
  }

  return lines.join('\n');
}

function buildCommentBody(affectedFiles, aiResult = null) {
  const rootDir = process.cwd();
  let body;

  if (affectedFiles.length === 0) {
    body = `### 🌊 ripple report\n\n✅ **zero impact.** no downstream dependencies were broken. safe to merge!`;
  } else {
    body = `### 🌊 ripple report\n\nchanges in this pr might break these dependent files:\n`;
    for (const file of affectedFiles) {
      body += `- \`${file.replace(`${rootDir}/`, '')}\`\n`;
    }
  }

  if (aiResult) {
    body += `\n${formatRiskSection(aiResult)}`;
  }

  return body;
}

// worker setup
const prWorker = new Worker(
  'pr-blast-radius-queue',
  async (job) => {
    const { prNumber, prUrl, commentsUrl } = job.data;
    console.log(`\n[worker] processing pr #${prNumber}...`);

    const diffText = await fetchPRDiff(prUrl);
    const changedFiles = extractChangedFiles(diffText);

    if (changedFiles.length === 0) {
      console.log(`[worker] no files changed. skipping.`);
      return;
    }

    const rootDir = process.cwd();
    const { affectedFiles } = analyzeBlastRadius(ENTRY_POINT, changedFiles);
    const relativeChanged = changedFiles.map((f) => f.replace(`${rootDir}/`, ''));
    const relativeAffected = affectedFiles.map((f) => f.replace(`${rootDir}/`, ''));

    let aiResult = null;
    try {
      aiResult = await analyzePrRisk({
        diff: diffText,
        changedFiles: relativeChanged,
        blastRadius: relativeAffected,
      });
      console.log(
        `[worker] pr #${prNumber} risk=${aiResult.review.riskLevel} model=${aiResult.modelUsed} fallback=${aiResult.fallbackTriggered}`
      );
    } catch (aiErr) {
      console.error(`[worker] pr #${prNumber} AI risk review error: ${aiErr.message}`);
      aiResult = { error: aiErr.message };
    }

    await postPRComment(commentsUrl, buildCommentBody(affectedFiles, aiResult));
    console.log(`[worker] pr #${prNumber} completed.`);
  },
  { connection: redisConfig }
);

prWorker.on('failed', (job, err) => {
  console.log(`[redis] job ${job?.id} failed: ${err.message}`);
});

// health check route
app.get('/health', (_req, res) => {
  res.status(200).json({ status: 'ok', service: 'ripple-2.0' });
});

// webhook route
app.use('/webhook', express.raw({ type: 'application/json' }));

function verifySignature(req, res, next) {
  const signature = req.headers['x-hub-signature-256'];
  if (!signature) return res.status(401).send('unauthorized');
  if (!GITHUB_SECRET) return res.status(500).send('webhook secret not configured');

  const hmac = crypto.createHmac('sha256', GITHUB_SECRET);
  const digest = 'sha256=' + hmac.update(req.body).digest('hex');

  const signatureBuffer = Buffer.from(signature);
  const digestBuffer = Buffer.from(digest);

  if (
    signatureBuffer.length !== digestBuffer.length ||
    !crypto.timingSafeEqual(signatureBuffer, digestBuffer)
  ) {
    return res.status(401).send('unauthorized');
  }
  next();
}

app.post('/webhook', verifySignature, async (req, res) => {
  const payload = JSON.parse(req.body.toString());
  const event = req.headers['x-github-event'];

  res.status(200).send('webhook securely received and queued.');

  if (event === 'pull_request' && ['opened', 'synchronize'].includes(payload.action)) {
    try {
      await prQueue.add(
        'analyze-pr',
        {
          prNumber: payload.pull_request.number,
          prUrl: payload.pull_request.url,
          commentsUrl: payload.pull_request.comments_url,
        },
        {
          attempts: 3,
          backoff: { type: 'exponential', delay: 2000 },
          removeOnComplete: true,
          removeOnFail: false,
        }
      );
    } catch (error) {
      console.error(`[api gateway] critical queue error:`, error);
    }
  }
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 ripple server live on port ${PORT}`);
});